/**
 * Issue #887(c) S1: payout batch PLANNING. No key, no signing, no transmission (S2/S3).
 *
 * Turns unpaid ALLOCATION entries into a batch of one output per recipient. Rules (CTO + GK-1):
 * - only recipients whose identityKey resolves to a PROVEN destination enter a batch; the rest stay in the
 *   ledger, identified, never redirected (the resolver is injected: Console wallet binding in production);
 * - the network fee is paid by the treasury: each recipient gets floor(sum of entries) in full, the fee is its
 *   own line; if the treasury reserve does not cover it the batch WAITS, it never discounts or pays partially;
 * - the sub-satoshi remainder of a recipient's sum stays OWED: it is recorded as a carry and joins that
 *   recipient's next batch once its creating batch is CONFIRMED (nothing is rounded up or extracted);
 * - below the per-recipient minimum or the batch floor the value carries to the next plan;
 * - double payment is closed in the DB (partial unique index on active batch entries) and plans are serialized
 *   by an advisory lock;
 * - a batch not yet signed is VOIDed when any of its entries was reversed or its destination changed/was revoked.
 */
import { Prisma } from '@prisma/client'
import { prisma } from '../../common/database'

export const PAYOUT_MIN_SATS = 1000n
export const MIN_OUTPUT_COST_MULTIPLE = 10
export const BATCH_FLOOR_MULTIPLE = 20n
export const RESERVE_ALERT_LOTS = 3n
const OUTPUT_VBYTES = 31
const INPUT_VBYTES = 68
const TX_OVERHEAD_VBYTES = 11

export type RetainedReason = 'NO_IDENTITY' | 'NO_PROVEN_ADDRESS' | 'BELOW_MINIMUM' | 'BELOW_BATCH_FLOOR'

export interface PayoutRecipientTotal {
  recipientId: string
  identityKey: string | null
  entryIds: string[]
  carryIds: string[] // earlier sub-satoshi remainders (creating batch CONFIRMED) joining this batch
  total: Prisma.Decimal // entries + carries, native units (sats), may be fractional
  address: string | null
}

export interface PayoutPlanOptions {
  feeRateSatPerVb: number
  treasuryReserveSats: bigint
  /** Inputs assumed for the fee estimate; S2 recomputes with the real inputs. */
  estimatedInputs?: number
}

export interface PayoutPlanLine {
  recipientId: string
  address: string
  amountSats: bigint
  entryIds: string[]
  carryIds: string[]
  carryOut: Prisma.Decimal // total - amountSats, < 1 sat, owed and carried
}

export interface PayoutPlan {
  status: 'PLANNED' | 'WAITING_NETWORK_COST' | null
  lines: PayoutPlanLine[]
  estimatedFeeSats: bigint
  carriedSats: Prisma.Decimal
  reserveLow: boolean
  retained: Array<{ recipientId: string; reason: RetainedReason }>
}

const ceilBig = (n: number): bigint => BigInt(Math.ceil(n))

export function minPerRecipientSats(feeRateSatPerVb: number): bigint {
  const costBound = ceilBig(MIN_OUTPUT_COST_MULTIPLE * OUTPUT_VBYTES * feeRateSatPerVb)
  return costBound > PAYOUT_MIN_SATS ? costBound : PAYOUT_MIN_SATS
}

/** Pure: no I/O. Outputs plus one change output are assumed in the estimate. */
export function computePayoutPlan(groups: PayoutRecipientTotal[], options: PayoutPlanOptions): PayoutPlan {
  const { feeRateSatPerVb, treasuryReserveSats, estimatedInputs = 1 } = options
  const min = minPerRecipientSats(feeRateSatPerVb)
  const retained: PayoutPlan['retained'] = []
  const candidates: PayoutPlanLine[] = []

  for (const g of groups) {
    if (!g.identityKey) retained.push({ recipientId: g.recipientId, reason: 'NO_IDENTITY' })
    else if (!g.address) retained.push({ recipientId: g.recipientId, reason: 'NO_PROVEN_ADDRESS' })
    else {
      const floored = g.total.floor()
      if (BigInt(floored.toFixed(0)) < min) retained.push({ recipientId: g.recipientId, reason: 'BELOW_MINIMUM' })
      else {
        candidates.push({
          recipientId: g.recipientId,
          address: g.address,
          amountSats: BigInt(floored.toFixed(0)),
          entryIds: g.entryIds,
          carryIds: g.carryIds,
          carryOut: g.total.minus(floored),
        })
      }
    }
  }

  const vbytes = TX_OVERHEAD_VBYTES + OUTPUT_VBYTES * (candidates.length + 1) + INPUT_VBYTES * estimatedInputs
  const estimatedFeeSats = ceilBig(vbytes * feeRateSatPerVb)
  const payable = candidates.reduce((sum, c) => sum + c.amountSats, 0n)
  const reserveLow = treasuryReserveSats < RESERVE_ALERT_LOTS * estimatedFeeSats

  if (candidates.length === 0 || payable < BATCH_FLOOR_MULTIPLE * estimatedFeeSats) {
    for (const c of candidates) retained.push({ recipientId: c.recipientId, reason: 'BELOW_BATCH_FLOOR' })
    return { status: null, lines: [], estimatedFeeSats, carriedSats: new Prisma.Decimal(0), reserveLow, retained }
  }

  return {
    status: treasuryReserveSats < estimatedFeeSats ? 'WAITING_NETWORK_COST' : 'PLANNED',
    lines: candidates,
    estimatedFeeSats,
    carriedSats: candidates.reduce((sum, c) => sum.plus(c.carryOut), new Prisma.Decimal(0)),
    reserveLow,
    retained,
  }
}

/** Proven destination for a recipient identity (User.id), or null: no binding, revoked grant, wrong network. */
export type ResolvePayoutDestination = (identityKey: string) => Promise<string | null>

export interface PlanPayoutBatchResult extends Omit<PayoutPlan, 'lines'> {
  batchId: string | null
}

export async function planPayoutBatch(
  resolveDestination: ResolvePayoutDestination,
  options: PayoutPlanOptions,
): Promise<PlanPayoutBatchResult> {
  return prisma.$transaction(async (tx) => {
    // Serializes concurrent plans: the second one sees the first one's active batch entries and finds nothing to pay.
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext('payout-batch-plan')::bigint)`

    const entries = await tx.entitlementLedgerEntry.findMany({
      where: {
        kind: 'ALLOCATION',
        asset: 'BTC',
        reversedBy: { none: {} },
        feeObligation: { collectionStatus: 'COLLECTED' },
        payoutBatchEntries: { none: { active: true } },
      },
      select: { id: true, recipientId: true, amount: true, recipient: { select: { identityKey: true } } },
      orderBy: { createdAt: 'asc' },
    })

    const byRecipient = new Map<string, PayoutRecipientTotal>()
    for (const e of entries) {
      const g = byRecipient.get(e.recipientId) ?? {
        recipientId: e.recipientId,
        identityKey: e.recipient.identityKey,
        entryIds: [],
        carryIds: [],
        total: new Prisma.Decimal(0),
        address: null,
      }
      g.entryIds.push(e.id)
      g.total = g.total.plus(e.amount)
      byRecipient.set(e.recipientId, g)
    }
    const carries = await tx.payoutCarry.findMany({
      where: { consumedByBatchId: null, createdByBatch: { status: 'CONFIRMED' } },
      select: { id: true, recipientId: true, amount: true, recipient: { select: { identityKey: true } } },
    })
    for (const c of carries) {
      const g = byRecipient.get(c.recipientId) ?? {
        recipientId: c.recipientId,
        identityKey: c.recipient.identityKey,
        entryIds: [],
        carryIds: [],
        total: new Prisma.Decimal(0),
        address: null,
      }
      g.carryIds.push(c.id)
      g.total = g.total.plus(c.amount)
      byRecipient.set(c.recipientId, g)
    }
    const groups = [...byRecipient.values()]
    for (const g of groups) g.address = g.identityKey ? await resolveDestination(g.identityKey) : null

    const plan = computePayoutPlan(groups, options)
    const { lines, status, ...summary } = plan
    if (!status) return { ...summary, status, batchId: null }

    const batch = await tx.payoutBatch.create({
      data: {
        asset: 'BTC',
        status,
        estimatedFeeSats: plan.estimatedFeeSats,
        feeRateSatPerVb: options.feeRateSatPerVb,
      },
    })
    for (const line of lines) {
      const item = await tx.payoutBatchItem.create({
        data: { batchId: batch.id, recipientId: line.recipientId, destinationAddress: line.address, amountSats: line.amountSats },
      })
      if (line.entryIds.length) {
        await tx.payoutBatchEntry.createMany({
          data: line.entryIds.map((entryId) => ({ batchId: batch.id, itemId: item.id, entryId })),
        })
      }
      if (line.carryIds.length) {
        const taken = await tx.payoutCarry.updateMany({ where: { id: { in: line.carryIds }, consumedByBatchId: null }, data: { consumedByBatchId: batch.id } })
        if (taken.count !== line.carryIds.length) throw new Error('payout carry already consumed') // never pay a fraction twice
      }
      if (line.carryOut.gt(0)) {
        await tx.payoutCarry.create({ data: { recipientId: line.recipientId, amount: line.carryOut, createdByBatchId: batch.id } })
      }
    }
    return { ...summary, status, batchId: batch.id }
  })
}

/**
 * VOIDs a batch that is still PLANNED/WAITING and frees its entries for the next plan. After SIGNING a batch is
 * never voided here (reversal after BROADCAST is manual review). Returns false when it was not voidable.
 */
export async function voidPayoutBatch(batchId: string, reason: string): Promise<boolean> {
  return prisma.$transaction(async (tx) => {
    const voided = await tx.payoutBatch.updateMany({
      where: { id: batchId, status: { in: ['PLANNED', 'WAITING_NETWORK_COST'] } },
      data: { status: 'VOID', voidReason: reason },
    })
    if (voided.count === 0) return false
    await tx.payoutBatchEntry.updateMany({ where: { batchId }, data: { active: false } })
    // Carries this batch had taken go back to the pool; the ones it created are ignored while it is not CONFIRMED.
    await tx.payoutCarry.updateMany({ where: { consumedByBatchId: batchId }, data: { consumedByBatchId: null } })
    return true
  })
}

/** VOIDs every unsigned batch whose entries were reversed/uncollected or whose destination is no longer proven. */
export async function voidStalePayoutBatches(resolveDestination: ResolvePayoutDestination): Promise<string[]> {
  const batches = await prisma.payoutBatch.findMany({
    where: { status: { in: ['PLANNED', 'WAITING_NETWORK_COST'] } },
    select: {
      id: true,
      items: { select: { destinationAddress: true, recipient: { select: { identityKey: true } } } },
      entries: {
        select: { entry: { select: { reversedBy: { select: { id: true } }, feeObligation: { select: { collectionStatus: true } } } } },
      },
    },
  })
  const voided: string[] = []
  for (const batch of batches) {
    let reason: string | null = null
    if (batch.entries.some((e) => e.entry.reversedBy.length > 0 || e.entry.feeObligation.collectionStatus !== 'COLLECTED')) {
      reason = 'ENTRY_REVERSED_OR_UNCOLLECTED'
    } else {
      for (const item of batch.items) {
        const current = item.recipient.identityKey ? await resolveDestination(item.recipient.identityKey) : null
        if (current !== item.destinationAddress) reason = 'DESTINATION_CHANGED_OR_REVOKED'
      }
    }
    if (reason && (await voidPayoutBatch(batch.id, reason))) voided.push(batch.id)
  }
  return voided
}

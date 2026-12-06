/**
 * Issue #887: keeps the entitlement ledger in step with fee collection.
 *
 * Reconciles from stored state instead of hooking recognizeConfirmation()/
 * recordReorgAndRevert(): a crash between collection and allocation is
 * picked up by the next run. Accounting only, nothing is paid here.
 *
 * Order matters: stale generations are reversed first, because allocate()
 * refuses a new generation while an earlier one is still allocated.
 */
import { prisma } from '../../common/database'
import { childLogger } from '../../common/logger'
import { entitlementAllocationService } from './entitlement-allocation.service'

const log = childLogger('entitlement-allocation-sweep')

export interface EntitlementSweepResult {
  allocated: string[]
  reversed: string[]
  failed: Array<{ feeObligationId: string; error: string }>
}

const latestConfirmation = { where: { kind: 'CONFIRMED' as const }, orderBy: { seq: 'desc' as const }, take: 1 }

export async function sweepEntitlementAllocations(): Promise<EntitlementSweepResult> {
  const result: EntitlementSweepResult = { allocated: [], reversed: [], failed: [] }
  const fail = (feeObligationId: string, err: unknown) =>
    result.failed.push({ feeObligationId, error: err instanceof Error ? err.message : String(err) })

  // shortcut: reads every live allocation and every COLLECTED obligation on each run; page it when volume matters.
  // DISTRIBUTED is never reversed automatically: paid money needs manual review (see recordReorgAndRevert()).
  const live = await prisma.entitlementLedgerEntry.findMany({
    where: { kind: 'ALLOCATION', reversedBy: { none: {} }, feeObligation: { collectionStatus: { not: 'DISTRIBUTED' } } },
    distinct: ['confirmationEvidenceId'],
    select: {
      feeObligationId: true,
      confirmationEvidenceId: true,
      feeObligation: { select: { collectionStatus: true, evidence: latestConfirmation } },
    },
  })
  for (const entry of live) {
    const { collectionStatus, evidence } = entry.feeObligation
    if (collectionStatus === 'COLLECTED' && evidence[0]?.id === entry.confirmationEvidenceId) continue
    try {
      await entitlementAllocationService.reverseGeneration(entry.confirmationEvidenceId)
      result.reversed.push(entry.feeObligationId)
    } catch (err) {
      fail(entry.feeObligationId, err)
    }
  }

  const collected = await prisma.feeObligation.findMany({
    where: { collectionStatus: 'COLLECTED' },
    select: {
      id: true,
      evidence: latestConfirmation,
      entitlementLedgerEntries: { where: { kind: 'ALLOCATION' }, select: { confirmationEvidenceId: true } },
    },
  })
  for (const obligation of collected) {
    const confirmation = obligation.evidence[0]
    // No frozen policy is permanent for that generation (allocate() refuses it), so it is not retried.
    if (!confirmation?.distributionPolicyVersionId) continue
    if (obligation.entitlementLedgerEntries.some((e) => e.confirmationEvidenceId === confirmation.id)) continue
    try {
      await entitlementAllocationService.allocate(obligation.id)
      result.allocated.push(obligation.id)
    } catch (err) {
      fail(obligation.id, err)
    }
  }

  if (result.allocated.length || result.reversed.length || result.failed.length) {
    log.info({ msg: 'entitlement allocation sweep completed', allocated: result.allocated.length, reversed: result.reversed.length, failed: result.failed })
  }
  return result
}

const batchFindMany = jest.fn()
const batchUpdateMany = jest.fn()
const entryUpdateMany = jest.fn()
const carryUpdateMany = jest.fn()

jest.mock('../src/common/database', () => {
  const tx = { payoutBatch: { updateMany: batchUpdateMany }, payoutBatchEntry: { updateMany: entryUpdateMany }, payoutCarry: { updateMany: carryUpdateMany } }
  return { prisma: { payoutBatch: { findMany: batchFindMany }, $transaction: async (fn: (t: unknown) => unknown) => fn(tx) } }
})

import { Prisma } from '@prisma/client'
import {
  computePayoutPlan,
  minPerRecipientSats,
  voidPayoutBatch,
  voidStalePayoutBatches,
  type PayoutRecipientTotal,
} from '../src/modules/open-settlement/payout-batch.service'

const group = (id: string, total: string, address: string | null = `bcrt1q${id}`, identityKey: string | null = `user-${id}`): PayoutRecipientTotal => ({
  recipientId: id,
  identityKey,
  entryIds: [`e-${id}`],
  carryIds: [],
  total: new Prisma.Decimal(total),
  address,
})
const opts = { feeRateSatPerVb: 1, treasuryReserveSats: 100_000n }

describe('computePayoutPlan', () => {
  it('pays each recipient floor(sum) in full and carries the sub-satoshi remainder as still owed', () => {
    const plan = computePayoutPlan([group('a', '40000.75'), group('b', '30000.5')], opts)
    expect(plan.status).toBe('PLANNED')
    expect(plan.lines.map((l) => [l.recipientId, l.amountSats])).toEqual([['a', 40000n], ['b', 30000n]])
    expect(plan.carriedSats.toString()).toBe('1.25')
    expect(plan.lines.map((l) => l.carryOut.toString())).toEqual(['0.75', '0.5'])
  })

  it('RECONCILIATION over 2 consecutive batches: paid + pending = owed per beneficiary and per batch; the carry is paid in batch 2', () => {
    const entries1: Record<string, string[]> = { a: ['20000.75', '15000.5', '5000.125'], b: ['30000.3', '9999.9'], c: ['41000.0625'] }
    const sum = (xs: string[]) => xs.reduce((acc, x) => acc.plus(x), new Prisma.Decimal(0))
    const toGroups = (entries: Record<string, string[]>, carry: Record<string, Prisma.Decimal> = {}) =>
      Object.entries(entries).map(([id, amounts]) => ({
        ...group(id, sum(amounts).plus(carry[id] ?? 0).toString()),
        entryIds: amounts.map((_, n) => `e-${id}-${n}`),
        carryIds: carry[id] ? [`c-${id}`] : [],
      }))
    const reconcile = (entries: Record<string, string[]>, carry: Record<string, Prisma.Decimal>, plan: ReturnType<typeof computePayoutPlan>) => {
      let pending = new Prisma.Decimal(0)
      for (const line of plan.lines) {
        const owed = sum(entries[line.recipientId]).plus(carry[line.recipientId] ?? 0)
        expect(new Prisma.Decimal(line.amountSats.toString()).plus(line.carryOut).toString()).toBe(owed.toString()) // per beneficiary
        expect(line.carryOut.gte(0) && line.carryOut.lt(1)).toBe(true) // nothing rounded up
        pending = pending.plus(line.carryOut)
      }
      const paid = plan.lines.reduce((acc, l) => acc.plus(l.amountSats.toString()), new Prisma.Decimal(0))
      const owedAll = Object.entries(entries).reduce((acc, [id, xs]) => acc.plus(sum(xs)).plus(carry[id] ?? 0), new Prisma.Decimal(0))
      expect(plan.carriedSats.toString()).toBe(pending.toString())
      expect(paid.plus(plan.carriedSats).toString()).toBe(owedAll.toString()) // per batch
    }

    const plan1 = computePayoutPlan(toGroups(entries1), opts)
    expect(plan1.lines).toHaveLength(3)
    reconcile(entries1, {}, plan1)

    // batch 1 confirmed: its remainders join each beneficiary's next batch
    const carry = Object.fromEntries(plan1.lines.map((l) => [l.recipientId, l.carryOut]))
    const entries2: Record<string, string[]> = { a: ['30000.75'], b: ['31000.9'], c: ['40000'] }
    const plan2 = computePayoutPlan(toGroups(entries2, carry), opts)
    reconcile(entries2, carry, plan2)
    const paidB1 = plan1.lines.find((l) => l.recipientId === 'b')!.amountSats // 40000.2 -> 40000, carry 0.2
    const b2 = plan2.lines.find((l) => l.recipientId === 'b')!
    expect(paidB1).toBe(40000n)
    expect(b2.amountSats).toBe(31001n) // 31000.9 + 0.2 carried = 31001.1
    const a2 = plan2.lines.find((l) => l.recipientId === 'a')!
    expect(a2.amountSats).toBe(30001n) // 30000.75 + 0.375 carried = 30001.125: the fraction from batch 1 is paid in batch 2
  })

  it('keeps recipients without identity or proven address out of the batch, identified', () => {
    const plan = computePayoutPlan([group('a', '50000'), group('b', '50000', null), group('c', '50000', 'x', null)], opts)
    expect(plan.lines.map((l) => l.recipientId)).toEqual(['a'])
    expect(plan.retained).toEqual([
      { recipientId: 'b', reason: 'NO_PROVEN_ADDRESS' },
      { recipientId: 'c', reason: 'NO_IDENTITY' },
    ])
  })

  it('carries a recipient below max(1000 sats, 10 outputs of cost) to the next batch', () => {
    expect(minPerRecipientSats(1)).toBe(1000n)
    expect(minPerRecipientSats(5)).toBe(1550n) // 10 x 31 vB x 5 sat/vB
    const low = computePayoutPlan([group('a', '999.9'), group('b', '50000')], opts)
    expect(low.lines.map((l) => l.recipientId)).toEqual(['b'])
    expect(low.retained).toEqual([{ recipientId: 'a', reason: 'BELOW_MINIMUM' }])
    const costly = computePayoutPlan([group('a', '1500'), group('b', '200000')], { ...opts, feeRateSatPerVb: 5 })
    expect(costly.retained).toEqual([{ recipientId: 'a', reason: 'BELOW_MINIMUM' }])
  })

  it('does not build a batch below 20x the estimated fee', () => {
    // 2 outputs + change at 1 sat/vB: 11 + 31*3 + 68 = 172 sat; floor 3440
    const small = computePayoutPlan([group('a', '1500'), group('b', '1500')], opts)
    expect(small.estimatedFeeSats).toBe(172n)
    expect(small.status).toBeNull()
    expect(small.retained.map((r) => r.reason)).toEqual(['BELOW_BATCH_FLOOR', 'BELOW_BATCH_FLOOR'])
    const enough = computePayoutPlan([group('a', '1720'), group('b', '1720')], opts)
    expect(enough.status).toBe('PLANNED')
  })

  it('waits when the treasury cannot cover the fee, never discounting the beneficiary', () => {
    const plan = computePayoutPlan([group('a', '50000')], { ...opts, treasuryReserveSats: 100n })
    expect(plan.status).toBe('WAITING_NETWORK_COST')
    expect(plan.lines[0].amountSats).toBe(50000n)
  })

  it('flags a reserve under three lots of estimated fee', () => {
    const fee = computePayoutPlan([group('a', '50000')], opts).estimatedFeeSats
    expect(computePayoutPlan([group('a', '50000')], { ...opts, treasuryReserveSats: fee * 3n }).reserveLow).toBe(false)
    expect(computePayoutPlan([group('a', '50000')], { ...opts, treasuryReserveSats: fee * 3n - 1n }).reserveLow).toBe(true)
  })
})

describe('voiding', () => {
  beforeEach(() => {
    jest.clearAllMocks()
    batchUpdateMany.mockResolvedValue({ count: 1 })
  })
  const staleBatch = (over: { reversed?: boolean; status?: string; address?: string } = {}) => ({
    id: 'b1',
    items: [{ destinationAddress: over.address ?? 'addr', recipient: { identityKey: 'u1' } }],
    entries: [{ entry: { reversedBy: over.reversed ? [{ id: 'r' }] : [], feeObligation: { collectionStatus: over.status ?? 'COLLECTED' } } }],
  })

  it('only voids PLANNED/WAITING batches and releases their entries in the same transaction', async () => {
    expect(await voidPayoutBatch('b1', 'X')).toBe(true)
    expect(batchUpdateMany.mock.calls[0][0].where).toEqual({ id: 'b1', status: { in: ['PLANNED', 'WAITING_NETWORK_COST'] } })
    expect(entryUpdateMany).toHaveBeenCalledWith({ where: { batchId: 'b1' }, data: { active: false } })
    expect(carryUpdateMany).toHaveBeenCalledWith({ where: { consumedByBatchId: 'b1' }, data: { consumedByBatchId: null } })
    batchUpdateMany.mockResolvedValue({ count: 0 })
    entryUpdateMany.mockClear()
    expect(await voidPayoutBatch('b1', 'X')).toBe(false)
    expect(entryUpdateMany).not.toHaveBeenCalled()
  })

  it('leaves a batch whose entries and destination still hold', async () => {
    batchFindMany.mockResolvedValue([staleBatch()])
    expect(await voidStalePayoutBatches(async () => 'addr')).toEqual([])
  })

  it.each([
    ['a reversed entry', staleBatch({ reversed: true }), 'addr'],
    ['an uncollected obligation', staleBatch({ status: 'IN_PROGRESS' }), 'addr'],
    ['a changed destination', staleBatch(), 'other'],
    ['a revoked grant (no destination)', staleBatch(), null],
  ])('voids a batch with %s', async (_name, batch, current) => {
    batchFindMany.mockResolvedValue([batch])
    expect(await voidStalePayoutBatches(async () => current)).toEqual(['b1'])
  })
})

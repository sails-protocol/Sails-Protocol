const batchFindMany = jest.fn()
const batchUpdateMany = jest.fn()
const entryUpdateMany = jest.fn()

jest.mock('../src/common/database', () => {
  const tx = { payoutBatch: { updateMany: batchUpdateMany }, payoutBatchEntry: { updateMany: entryUpdateMany } }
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
  total: new Prisma.Decimal(total),
  address,
})
const opts = { feeRateSatPerVb: 1, treasuryReserveSats: 100_000n }

describe('computePayoutPlan', () => {
  it('pays each recipient floor(sum) in full and records the sub-satoshi residue', () => {
    const plan = computePayoutPlan([group('a', '40000.75'), group('b', '30000.5')], opts)
    expect(plan.status).toBe('PLANNED')
    expect(plan.lines.map((l) => [l.recipientId, l.amountSats])).toEqual([['a', 40000n], ['b', 30000n]])
    expect(plan.residueSats.toString()).toBe('1.25')
  })

  it('reconciles: sum of items + residue = sum of the consumed ledger amounts, to the sub-satoshi', () => {
    const groups = [group('a', '40000.75'), group('b', '30000.5'), group('c', '70000.125')]
    const plan = computePayoutPlan(groups, opts)
    const paid = plan.lines.reduce((sum, l) => sum.plus(l.amountSats.toString()), new Prisma.Decimal(0))
    const consumed = groups.reduce((sum, g) => sum.plus(g.total), new Prisma.Decimal(0))
    expect(paid.plus(plan.residueSats).toString()).toBe(consumed.toString())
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

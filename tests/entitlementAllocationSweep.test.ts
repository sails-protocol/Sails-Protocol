const findLive = jest.fn()
const findCollected = jest.fn()
const allocate = jest.fn()
const reverseGeneration = jest.fn()

jest.mock('../src/common/database', () => ({
  prisma: { entitlementLedgerEntry: { findMany: findLive }, feeObligation: { findMany: findCollected } },
}))
jest.mock('../src/common/logger', () => ({ childLogger: () => ({ info: jest.fn() }) }))
jest.mock('../src/modules/open-settlement/entitlement-allocation.service', () => ({
  entitlementAllocationService: { allocate, reverseGeneration },
}))

import { sweepEntitlementAllocations } from '../src/modules/open-settlement/entitlement-allocation-sweep'

const liveEntry = (status: string, generation: string, latest = generation) => ({
  feeObligationId: `ob-${generation}`,
  confirmationEvidenceId: generation,
  feeObligation: { collectionStatus: status, evidence: [{ id: latest }] },
})
const collected = (id: string, policy: string | null, allocatedGenerations: string[] = []) => ({
  id,
  evidence: [{ id: `conf-${id}`, distributionPolicyVersionId: policy }],
  entitlementLedgerEntries: allocatedGenerations.map((confirmationEvidenceId) => ({ confirmationEvidenceId })),
})

beforeEach(() => {
  jest.clearAllMocks()
  findLive.mockResolvedValue([])
  findCollected.mockResolvedValue([])
})

it('reverses a reorged or superseded generation and leaves the current one', async () => {
  findLive.mockResolvedValue([
    liveEntry('IN_PROGRESS', 'reorged'),
    liveEntry('COLLECTED', 'old', 'newer'),
    liveEntry('COLLECTED', 'current'),
  ])
  const result = await sweepEntitlementAllocations()
  expect(reverseGeneration.mock.calls).toEqual([['reorged'], ['old']])
  expect(result.reversed).toEqual(['ob-reorged', 'ob-old'])
  expect(findLive.mock.calls[0][0].where.feeObligation).toEqual({ collectionStatus: { not: 'DISTRIBUTED' } })
})

it('allocates only a collected generation with a frozen policy and no allocation yet', async () => {
  findCollected.mockResolvedValue([
    collected('new', 'policy'),
    collected('after-reorg', 'policy', ['conf-before']),
    collected('done', 'policy', ['conf-done']),
    collected('no-policy', null),
  ])
  const result = await sweepEntitlementAllocations()
  expect(allocate.mock.calls).toEqual([['new'], ['after-reorg']])
  expect(result.allocated).toEqual(['new', 'after-reorg'])
})

it('reverses before allocating, and one failure does not stop the others', async () => {
  const order: string[] = []
  findLive.mockResolvedValue([liveEntry('COLLECTED', 'old', 'newer')])
  findCollected.mockResolvedValue([collected('bad', 'policy'), collected('good', 'policy')])
  reverseGeneration.mockImplementation(async () => void order.push('reverse'))
  allocate.mockImplementation(async (id: string) => {
    order.push(id)
    if (id === 'bad') throw new Error('boom')
  })
  const result = await sweepEntitlementAllocations()
  expect(order).toEqual(['reverse', 'bad', 'good'])
  expect(result.allocated).toEqual(['good'])
  expect(result.failed).toEqual([{ feeObligationId: 'bad', error: 'boom' }])
})

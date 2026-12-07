/**
 * Break-even (CTO 38 §14): the obligation records the collected amount, the nominal fee net of its own output's cost at
 * the whole rate the spend's miner fee shows (fee-break-even.ts). The "computedFee disagrees" alarm is silent only for
 * that exact amount; a sat off, a fractional or above-cap rate, or an unknown miner fee still raises it.
 */
const mockError = jest.fn()
jest.mock('../src/common/logger', () => ({ childLogger: () => ({ error: mockError, info: jest.fn(), warn: jest.fn() }) }))

import { FeeObligationService } from '../src/modules/open-settlement/fee-obligation.service'

const breakEven = { fMaxSatPerVb: 25, vBytes: 43, dMaxSats: 330, collectionDustSats: 330, allowedPayoutTypes: ['P2WPKH', 'P2WSH', 'P2TR'] }
// T = 1,000,000 sats at 0.40% => nominal F = 4000 sats; a 2-output spend is 207 vB and the collection output 43 vB.
const escrow = { id: 'escrow-1', lockedAmount: '0.01', asset: 'BTC' as const, feePolicyVersionId: 'policy-1', snapshotProtocolFeeRate: '0.004' }

function service(smallTradeRule: unknown) {
  const repo = {
    createOwed: jest.fn(async (input: any) => ({ id: 'ob-1', collectionStatus: 'PENDING_COLLECTION', ...input })),
    createNotApplicable: jest.fn(), findByEscrowId: jest.fn(async () => null), findById: jest.fn(async () => null),
    claimCollectionStatusTransition: jest.fn(async () => 1),
  }
  const policyRepo = { findById: jest.fn(async () => ({ id: 'policy-1', smallTradeRule })), create: jest.fn(), findPublishedForRail: jest.fn(), publish: jest.fn(), retire: jest.fn() }
  return { svc: new FeeObligationService(repo as any, policyRepo as any), repo }
}
const disagreed = () => mockError.mock.calls.some((c) => /computedFee disagrees/.test(String(c[0]?.msg)))

beforeEach(() => mockError.mockReset())

it.each([
  ['net of its cost at the cap, r = 25', { breakEven }, 2925, 5175, false],
  ['net of its cost at r = 5', { breakEven }, 3785, 1035, false],
  ['one sat more than r = 5 gives', { breakEven }, 3786, 1035, true],
  ['a miner fee that is no whole rate', { breakEven }, 3785, 1036, true],
  ['a rate above the cap, r = 26', { breakEven }, 2882, 5382, true],
  ['an unknown miner fee, even at the nominal fee', { breakEven }, 4000, null, true],
  ['any difference without breakEven', {}, 3800, 1035, true],
  ['the nominal fee without breakEven', {}, 4000, 1035, false],
])("%s: alarm raised = %s", async (_name, rule, builtSats, minerFeeSats, alarm) => {
  const { svc, repo } = service(rule)
  await svc.recordObligationForEscrowSettlement(escrow, 'RELEASE', undefined, { feeSats: builtSats as number, waived: false, minerFeeSats: minerFeeSats as number | null })
  expect(disagreed()).toBe(alarm)
  expect(String(repo.createOwed.mock.calls[0][0].computedFee)).toBe(String((builtSats as number) / 1e8)) // the built amount is recorded
})

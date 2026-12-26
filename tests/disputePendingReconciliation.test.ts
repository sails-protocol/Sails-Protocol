// tests/disputePendingReconciliation.test.ts
//
// reconcileStalePendingDisputeTranslations(): which round of a dispute ruling is removed, which one goes to manual review
// and which one is left. The check itself is proven with real PSBTs in tests/dispatchTranslationGuard.test.ts, and the
// locks and deletes on real PostgreSQL in tests/integration/staleDisputeCleanupSignatureRace.test.ts and pendingRoundLifecycle.test.ts.

jest.mock('../src/config', () => ({ config: { multisig: { network: 'testnet' } } }))
jest.mock('../src/modules/open-settlement/multisig.provider', () => ({ networkFor: () => 'testnet' }))

const mockLoadRecord = jest.fn()
const mockFromRow = jest.fn()
jest.mock('../src/modules/open-settlement/dispute-outcome', () => ({
  loadDisputeRulingRecord: (...args: unknown[]) => mockLoadRecord(...args),
  fromDisputeRulingRow: (...args: unknown[]) => mockFromRow(...args),
}))
const mockCheck = jest.fn()
jest.mock('../src/modules/open-settlement/dispatch-translation-guard', () => ({
  validateTranslatedOutputsAgainstOutcome: (...args: unknown[]) => mockCheck(...args),
}))

const mockFindMany = jest.fn()
const mockDispute = jest.fn()
jest.mock('../src/common/database', () => ({
  prisma: { escrowPendingTransaction: { findMany: (...a: unknown[]) => mockFindMany(...a) }, dispute: { findUnique: (...a: unknown[]) => mockDispute(...a) } },
}))
const mockLive = jest.fn()
const mockLiveDispute = jest.fn()
const mockAuthorizations = jest.fn()
const mockDelete = jest.fn()
const mockLock = jest.fn()
jest.mock('../src/modules/open-settlement/escrow-lifecycle', () => ({
  withEscrowFundingLock: (escrowId: string, fn: (tx: unknown) => unknown) => {
    mockLock('escrow', escrowId)
    return fn({
      $executeRaw: async (_sql: unknown, key: string) => { mockLock('dispute', key) },
      escrowPendingTransaction: { findUnique: (...a: unknown[]) => mockLive(...a), deleteMany: (...a: unknown[]) => mockDelete(...a) },
      dispute: { findUnique: (...a: unknown[]) => mockLiveDispute(...a) },
      economicDispositionAuthorization: { count: (...a: unknown[]) => mockAuthorizations(...a) },
    })
  },
}))

import { reconcileStalePendingDisputeTranslations } from '../src/modules/open-settlement/dispute-pending-reconciliation'

const RULING = { id: 'dispute-1', status: 'RESOLVED', appealRound: 0, arbiterId: 'arbiter-1', ruling: 'RELEASE', authoritySignature: 'sig-1' }
const UNDONE = { ...RULING, status: 'OPENED', ruling: null, authoritySignature: null }
const round = (over: Record<string, unknown> = {}) => ({
  id: 'round-1', escrowId: 'escrow-1', disputeId: 'dispute-1', rulingAppealRound: 0, rulingArbiterId: 'arbiter-1', rulingOutcome: 'RELEASE',
  rulingAuthoritySignature: 'sig-1', unsignedPsbtBase64: 'psbt', minerFeeSats: 500, createdAt: new Date(Date.now() - 6 * 60_000), ...over,
})
const at = { escrowId: 'escrow-1', pendingTransactionId: 'round-1' }
const EMPTY = { reconciled: [], skippedTooYoung: [], requiresManualReview: [], failed: [] }

beforeEach(() => {
  jest.resetAllMocks()
  mockFindMany.mockResolvedValue([round()])
  mockDispute.mockResolvedValue(RULING)
  mockLoadRecord.mockResolvedValue({ outcomeContent: {} })
  mockFromRow.mockReturnValue({ outcome: { content: {} } })
  mockCheck.mockReturnValue({ ok: true, mismatches: [] })
  mockLive.mockResolvedValue({ ...round(), escrow: { status: 'DISPUTED' } })
  mockLiveDispute.mockResolvedValue(UNDONE)
  mockAuthorizations.mockResolvedValue(0)
  mockDelete.mockResolvedValue({ count: 1 })
})

describe('Rounds of a dispute ruling, swept', () => {
  it("reads only the rounds of a ruling, on MULTISIG escrows still in dispute", async () => {
    mockFindMany.mockResolvedValue([])
    expect(await reconcileStalePendingDisputeTranslations()).toEqual(EMPTY)
    expect(mockFindMany).toHaveBeenCalledWith({ where: { disputeId: { not: null }, escrow: { type: 'MULTISIG', status: 'DISPUTED' } } })
  })

  it("leaves a round younger than the safety margin alone", async () => {
    mockFindMany.mockResolvedValue([round({ createdAt: new Date() })])
    mockDispute.mockResolvedValue(UNDONE)
    expect(await reconcileStalePendingDisputeTranslations()).toEqual({ ...EMPTY, skippedTooYoung: ['escrow-1'] })
    expect(mockDelete).not.toHaveBeenCalled()
  })

  it("leaves the round of a ruling in force when it matches, checked with the fee it was built with", async () => {
    expect(await reconcileStalePendingDisputeTranslations()).toEqual({ ...EMPTY, reconciled: [{ ...at, verdict: 'LEFT_GUARD_PASSED' }] })
    expect(mockCheck).toHaveBeenCalledWith('psbt', { content: {} }, 'testnet', 500)
  })

  it.each([
    ["it no longer matches", () => mockCheck.mockReturnValue({ ok: false, mismatches: ['cost'] }), 'DISPUTE_ROUND_MISMATCH'],
    ["there is no recorded outcome", () => mockLoadRecord.mockResolvedValue(null), 'DISPUTE_ROUND_NO_OUTCOME'],
    ["the record has no outcome", () => mockFromRow.mockReturnValue({}), 'DISPUTE_ROUND_NO_OUTCOME'],
  ])("never removes the round of a ruling in force: %s, so it goes to manual review", async (_why, arrange, code) => {
    arrange()
    expect(await reconcileStalePendingDisputeTranslations()).toEqual({ ...EMPTY, requiresManualReview: [{ ...at, code }] })
    expect(mockDelete).not.toHaveBeenCalled()
  })

  it.each([
    ["undone", UNDONE], ["of a later appeal round", { ...RULING, appealRound: 1 }], ["of another arbiter", { ...RULING, arbiterId: 'arbiter-2' }],
    ["another one", { ...RULING, ruling: 'REFUND' }], ["signed again", { ...RULING, authoritySignature: 'sig-2' }], ["gone", null],
  ])("removes an unsigned round whose ruling is %s, by its id and under the escrow lock and then the dispute's", async (_why, dispute) => {
    mockDispute.mockResolvedValue(dispute)
    mockLiveDispute.mockResolvedValue(dispute)
    expect(await reconcileStalePendingDisputeTranslations()).toEqual({ ...EMPTY, reconciled: [{ ...at, verdict: 'DELETED_RULING_NOT_IN_FORCE' }] })
    expect(mockDelete).toHaveBeenCalledWith({ where: { id: 'round-1', signatures: { none: {} } } })
    expect(mockLock.mock.calls.map((c) => c[0])).toEqual(['escrow', 'dispute'])
  })

  it.each([
    ["a signature", () => mockDelete.mockResolvedValue({ count: 0 })], ["an execution authorization", () => mockAuthorizations.mockResolvedValue(1)],
  ])("keeps a round with %s whose ruling is not in force, for manual review", async (_what, arrange) => {
    mockDispute.mockResolvedValue(UNDONE)
    arrange()
    expect(await reconcileStalePendingDisputeTranslations()).toEqual({ ...EMPTY, requiresManualReview: [{ ...at, code: 'DISPUTE_ROUND_RULING_NOT_IN_FORCE' }] })
  })

  it.each([
    ["the round is gone", () => mockLive.mockResolvedValue(null)],
    ["the escrow left the dispute", () => mockLive.mockResolvedValue({ ...round(), escrow: { status: 'REFUNDED' } })],
    ["the ruling is in force", () => mockLiveDispute.mockResolvedValue(RULING)],
  ])("does nothing when, read again under the locks, %s", async (_what, arrange) => {
    mockDispute.mockResolvedValue(UNDONE)
    arrange()
    expect(await reconcileStalePendingDisputeTranslations()).toEqual(EMPTY)
    expect(mockDelete).not.toHaveBeenCalled()
  })

  it("reports a round it could not handle and goes on with the next", async () => {
    mockFindMany.mockResolvedValue([round({ id: 'broken', escrowId: 'escrow-broken' }), round()])
    mockDispute.mockRejectedValueOnce(new Error('connection reset'))
    expect(await reconcileStalePendingDisputeTranslations()).toEqual({ ...EMPTY, failed: [{ escrowId: 'escrow-broken', error: 'connection reset' }], reconciled: [{ ...at, verdict: 'LEFT_GUARD_PASSED' }] })
  })
})

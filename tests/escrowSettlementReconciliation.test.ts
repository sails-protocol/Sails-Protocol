// tests/escrowSettlementReconciliation.test.ts
//
// Missão 11 Fase 9.6 — CONC-03 crash recovery (Kimi K3 R2, CONFIRMED/P1
// during Fase 9.5's independent triage). Orchestrator-level proof of
// reconcilePendingSettlements(): candidate detection, per-type dispatch,
// fail-closed manual-review paths, and the full convergence write
// sequence. multisig.provider.ts's own reconcilePendingSettlement() —
// the actual on-chain-truth decision logic — is proven separately, with
// real signed PSBTs and real fetch mocks, in
// tests/multisigProvider.test.ts; here it's a controlled mock so this
// suite can focus on the orchestration around it.

jest.mock('../src/config', () => ({
  // M9-R (Part 3, C8) — claimEscrowTransition() (real, from
  // escrow-lifecycle.ts) reads config.escrowCircuitBreaker on its own
  // failure path (recordEscrowConflict()); this mock previously omitted
  // it entirely because nothing in this file called claimEscrowTransition()
  // before this pass. Real production defaults, not arbitrary test values.
  config: { multisig: { network: 'testnet' }, escrowCircuitBreaker: { failureThreshold: 5, windowMs: 30_000, cooldownMs: 120_000 } },
}))

const mockFindTerminalWithoutTxReleaseId = jest.fn()
const mockFindTerminalWithTxReleaseId = jest.fn()
// M9-R (Recovery Closure, Part 3, C8) — claimEscrowTransition() (the
// REAL, unmocked function from escrow-lifecycle.ts) calls through to
// escrowRepository.claimTransition(); since this whole module is
// jest.mock()'d, that method needs its own stub here too, even though
// only the new C8-specific tests below actually exercise it.
const mockClaimTransition = jest.fn()
const mockUpdateSignatureCollectionResult = jest.fn()
// Issue #251 - reconcileWdkTerminalTransfer()'s own write-once path.
const mockUpdateReleaseResult = jest.fn()
const mockUpdateRefundResult = jest.fn()
const mockUpdateSplitResult = jest.fn()
jest.mock('../src/modules/open-settlement/escrow-repository', () => ({
  escrowRepository: {
    findTerminalWithoutTxReleaseId: (...args: unknown[]) => mockFindTerminalWithoutTxReleaseId(...args),
    findTerminalWithTxReleaseId: (...args: unknown[]) => mockFindTerminalWithTxReleaseId(...args),
    claimTransition: (...args: unknown[]) => mockClaimTransition(...args),
    updateSignatureCollectionResult: (...args: unknown[]) => mockUpdateSignatureCollectionResult(...args),
    updateReleaseResult: (...args: unknown[]) => mockUpdateReleaseResult(...args),
    updateRefundResult: (...args: unknown[]) => mockUpdateRefundResult(...args),
    updateSplitResult: (...args: unknown[]) => mockUpdateSplitResult(...args),
  },
}))

// Issue #251 - reconcileWdkTerminalTransfer()'s only point of contact with the WDK provider/wallet;
// the real read-only state machine (CONFIRMED/SUBMITTED/SUBMISSION_UNKNOWN/mismatch classification)
// is proven separately against real PostgreSQL in tests/integration/wdkTerminalRestartConvergence.test.ts.
// This suite only proves the ORCHESTRATION around it.
const mockGetAccountAddress = jest.fn()
const mockReconcileTerminalTransfer = jest.fn()
jest.mock('../src/modules/open-settlement/wdk-settlement.provider', () => ({
  wdkSettlementProvider: {
    getAccountAddress: (...args: unknown[]) => mockGetAccountAddress(...args),
    reconcileTerminalTransfer: (...args: unknown[]) => mockReconcileTerminalTransfer(...args),
  },
}))

// Issue #250 - reconcileWdkSplitTransfer()'s own amount-sum verification reads both leg attempts
// directly (reconcileTerminalTransfer()'s result deliberately carries no amount for a SPLIT leg - see
// that method's own comment on why).
const mockWdkFindLatest = jest.fn()
jest.mock('../src/modules/open-settlement/wdk-transfer-attempt-repository', () => ({
  wdkTransferAttemptRepository: { findLatest: (...args: unknown[]) => mockWdkFindLatest(...args) },
}))

// resolvePayoutAddress() (the REAL, unmocked escrow-lifecycle.ts function) reads this for RELEASE's
// expected destination — mocked one hop above the DB, same convention this file already uses for
// payoutAddressService's own sibling services.
const mockGetPayoutAddress = jest.fn()
jest.mock('../src/modules/open-settlement/payout-address.service', () => ({
  payoutAddressService: { getPayoutAddress: (...args: unknown[]) => mockGetPayoutAddress(...args) },
}))

const mockTradeFindById = jest.fn()
jest.mock('../src/modules/open-p2p/trade-repository', () => ({
  tradeRepository: { findById: (...args: unknown[]) => mockTradeFindById(...args) },
}))

const mockReconcilePendingSettlement = jest.fn()
jest.mock('../src/modules/open-settlement/multisig.provider', () => ({
  multisigProvider: { reconcilePendingSettlement: (...args: unknown[]) => mockReconcilePendingSettlement(...args) },
  identifyFeeOutput: jest.fn(() => ({ vout: 0, scriptPubKeyHex: 'deadbeef', amountSats: 1000 })),
  networkFor: jest.fn(() => 'testnet'),
}))

const mockRecordObligation = jest.fn()
const mockFindObligationByEscrowId = jest.fn()
jest.mock('../src/modules/open-settlement/fee-obligation.service', () => ({
  feeObligationService: {
    recordObligationForEscrowSettlement: (...args: unknown[]) => mockRecordObligation(...args),
    findByEscrowId: (...args: unknown[]) => mockFindObligationByEscrowId(...args),
  },
}))

const mockRecordBroadcastAndAdvance = jest.fn()
jest.mock('../src/modules/open-settlement/fee-collection-recognition.service', () => ({
  feeCollectionRecognitionService: { recordBroadcastAndAdvance: (...args: unknown[]) => mockRecordBroadcastAndAdvance(...args) },
}))

jest.mock('../src/common/events/event-bus', () => ({
  eventBus: { emit: jest.fn().mockResolvedValue(undefined) },
}))

// Sails Core Implementation Program M9 (Recovery, Execution Uncertainty &
// Semantic Reconciliation) — mocked the same way multisig.provider's
// reconcilePendingSettlement() already is above: this suite proves the
// ORCHESTRATION (is correspondence recovery attempted, when, with what
// arguments), not the real crypto/DB logic inside
// recordLiveCorrespondenceIfApplicable() itself, which is separately,
// thoroughly proven against real Postgres in
// tests/integration/disputeOutcomeMultisigLive.test.ts.
const mockRecordLiveCorrespondenceIfApplicable = jest.fn().mockResolvedValue(undefined)
jest.mock('../src/modules/open-settlement/dispute-correspondence', () => ({
  recordLiveCorrespondenceIfApplicable: (...args: unknown[]) => mockRecordLiveCorrespondenceIfApplicable(...args),
}))

// Issue #253 - PASS 4 (arbiter ruling finalization recovery) lives in dispute.service.ts and is proven against
// real PostgreSQL in tests/integration/projectionCrashMatrix.test.ts; here only the orchestration is observed.
const mockRecoverMissingRulingFinalization = jest.fn().mockResolvedValue({ recovered: [], deferred: [], failed: [], held: [] })
// Issue #238 - unassigned-dispute recovery, proven against real PostgreSQL in tests/integration/atomicDisputeOpening.test.ts.
const mockRecoverUnassignedDisputes = jest.fn().mockResolvedValue({ recovered: [], failed: [] })
// Gen-2 close pass: its own behavior is proven in tests/gen2AutoClose.test.ts; here only that the tick runs it.
const mockCloseRecordedGen2Spends = jest.fn().mockResolvedValue(undefined)
jest.mock('../src/modules/open-settlement/gen2-spend.service', () => ({ closeRecordedGen2Spends: (...args: unknown[]) => mockCloseRecordedGen2Spends(...args) }))
jest.mock('../src/modules/open-settlement/dispute.service', () => ({
  getDisputeService: () => ({
    recoverMissingRulingFinalization: (...args: unknown[]) => mockRecoverMissingRulingFinalization(...args),
    recoverUnassignedDisputes: (...args: unknown[]) => mockRecoverUnassignedDisputes(...args),
  }),
}))

const mockAuthorizePendingExecution = jest.fn().mockResolvedValue({ id: 'cap-auth-1' })
jest.mock('../src/modules/open-settlement/capability-execution-authorization', () => ({
  authorizePendingExecution: (...args: unknown[]) => mockAuthorizePendingExecution(...args),
}))
const mockAuthorizeDisputedPendingExecution = jest.fn().mockResolvedValue({ id: 'eda-auth-1' })
jest.mock('../src/modules/open-settlement/economic-disposition-authority', () => ({
  authorizeDisputedPendingExecution: (...args: unknown[]) => mockAuthorizeDisputedPendingExecution(...args),
  // Issue #239 - the typed no-provenance refusal PASS 0 classifies as held; real class shape, no behavior.
  CooperativeOriginNotProvable: class CooperativeOriginNotProvable extends Error {},
}))

const mockPendingTxFindUnique = jest.fn()
const mockPendingTxFindMany = jest.fn()
const mockPendingTxDelete = jest.fn()
const mockEscrowFindUnique = jest.fn()
const mockEscrowUpdate = jest.fn()
const mockParticipantKeyFindMany = jest.fn()
const mockEscrowEventFindFirst = jest.fn()
const mockEscrowEventCreate = jest.fn().mockResolvedValue({ id: 'transition-1' })
// Issue #240
const mockFinalizationAttemptFindUnique = jest.fn()
// Same passthrough shape multisigFundingReorgSweep.test.ts's own
// withEscrowFundingLock() mock uses — no real transactional semantics
// needed for a unit-level proof of the orchestration; the real locked
// behavior is proven against real Postgres by
// tests/integration/escrowFundingConcurrency.test.ts.
const mockTransaction = jest.fn(async (callback: (tx: unknown) => Promise<unknown>) =>
  callback({
    // Issue #298 - emitEscrowTransition() records the 'transition.claimed' marker in the same transaction as the claim.
    eventProjectionClaim: { create: jest.fn().mockResolvedValue({}), createMany: jest.fn().mockResolvedValue({ count: 1 }), findMany: jest.fn().mockResolvedValue([]) },
    $executeRaw: jest.fn().mockResolvedValue(0),
    escrow: { findUnique: (...args: unknown[]) => mockEscrowFindUnique(...args), update: (...args: unknown[]) => mockEscrowUpdate(...args) },
    // Missão 11 Fase 9.7 — emitEscrowTransition() now does its own
    // escrowEvent existence-check-then-create INSIDE withEscrowFundingLock()
    // (escrow-lifecycle.ts), so its `tx` needs the same escrowEvent shape
    // the top-level `prisma.escrowEvent` mock below already provides —
    // reusing the SAME mock functions for both, since in a real
    // transaction both are the same underlying table.
    escrowEvent: {
      findFirst: (...args: unknown[]) => mockEscrowEventFindFirst(...args),
      create: (...args: unknown[]) => mockEscrowEventCreate(...args),
    },
  })
)
jest.mock('../src/common/database', () => ({
  prisma: {
    // Issue #298 - PASS 3 scans for claimed-but-unprojected transitions; none by default.
    eventProjectionClaim: { findMany: jest.fn().mockResolvedValue([]) },
    // PASS 3 now pages incomplete claimed transitions with one raw anti-join query; none by default.
    $queryRaw: jest.fn().mockResolvedValue([]),
    $transaction: (...args: unknown[]) => mockTransaction(...(args as [any])),
    // Issue #239 - the external funding-spend watch pages its candidates; none by default (proven against real
    // Postgres in tests/integration/pendingRoundLifecycle.test.ts).
    escrow: { findMany: jest.fn().mockResolvedValue([]) },
    escrowPendingTransaction: {
      findUnique: (...args: unknown[]) => mockPendingTxFindUnique(...args),
      findMany: (...args: unknown[]) => mockPendingTxFindMany(...args),
      delete: (...args: unknown[]) => mockPendingTxDelete(...args),
    },
    escrowParticipantKey: { findMany: (...args: unknown[]) => mockParticipantKeyFindMany(...args) },
    escrowEvent: {
      findFirst: (...args: unknown[]) => mockEscrowEventFindFirst(...args),
      create: (...args: unknown[]) => mockEscrowEventCreate(...args),
    },
    // Issue #240 - reconcileSignatureCollectionTerminalTransfer()'s own durable evidence lookup.
    signatureCollectionFinalizationAttempt: { findUnique: (...args: unknown[]) => mockFinalizationAttemptFindUnique(...args) },
  },
}))

import { reconcilePendingSettlements } from '../src/modules/open-settlement/escrow-settlement-reconciliation.service'
import { resetEscrowCircuitBreaker } from '../src/modules/open-settlement/escrow-circuit-breaker'
import { SettlementResultConflictError } from '../src/common/errors'

function multisigEscrowFixture(overrides: Record<string, any> = {}) {
  return {
    id: 'escrow-1', tradeId: 'trade-1', type: 'MULTISIG', status: 'COMPLETED', txReleaseId: null,
    lockedAmount: { toString: () => '0.001' }, txLockId: 'a'.repeat(64), txLockVout: 0,
    snapshotFeeCollectionAddress: null,
    ...overrides,
  }
}

// Issue #251
function wdkEscrowFixture(overrides: Record<string, any> = {}) {
  return {
    id: 'escrow-1', tradeId: 'trade-1', type: 'WDK_USDT_EVM', status: 'COMPLETED', txReleaseId: null,
    lockedAmount: { toString: () => '0.001' }, asset: 'USDT_ERC20',
    ...overrides,
  }
}

function pendingTxFixture(overrides: Record<string, any> = {}) {
  return {
    id: 'pending-1', escrowId: 'escrow-1', kind: 'release', unsignedPsbtBase64: 'unsigned-psbt-b64',
    requiredSigners: ['buyer-1', 'seller-1'],
    signatures: [
      { participantId: 'buyer-1', signedPsbtBase64: 'buyer-signed' },
      { participantId: 'seller-1', signedPsbtBase64: 'seller-signed' },
    ],
    triggeredBy: 'seller-1', feeCollectionSats: null, feeCollectionWaived: null, buyerBps: null,
    ...overrides,
  }
}

beforeEach(() => {
  jest.clearAllMocks()
  resetEscrowCircuitBreaker()
  mockParticipantKeyFindMany.mockResolvedValue([])
  mockEscrowEventFindFirst.mockResolvedValue(null)
  mockTradeFindById.mockResolvedValue({ id: 'trade-1', buyerId: 'buyer-1', sellerId: 'seller-1' })
  mockEscrowFindUnique.mockResolvedValue({ id: 'escrow-1', txReleaseId: null, status: 'COMPLETED' })
  mockEscrowUpdate.mockResolvedValue({ id: 'escrow-1' })
  mockPendingTxDelete.mockResolvedValue({})
  mockClaimTransition.mockResolvedValue(1)
  mockUpdateSignatureCollectionResult.mockResolvedValue({ id: 'escrow-1' })
  mockUpdateReleaseResult.mockResolvedValue({ id: 'escrow-1' })
  mockUpdateRefundResult.mockResolvedValue({ id: 'escrow-1' })
  mockUpdateSplitResult.mockResolvedValue({ id: 'escrow-1' })
  mockGetAccountAddress.mockResolvedValue('treasury-address')
  mockGetPayoutAddress.mockImplementation(async (participantId: string) =>
    participantId === 'seller-1' ? { address: 'seller-payout-address' } : { address: 'buyer-payout-address' }
  )
  mockWdkFindLatest.mockResolvedValue(null)
  mockReconcileTerminalTransfer.mockResolvedValue({ outcome: 'NO_ATTEMPT', reason: 'no attempt' })
  mockFinalizationAttemptFindUnique.mockResolvedValue(null)
  // PASS 0 (M9-R, C8) candidates default to none — tests that specifically
  // want one set mockPendingTxFindMany explicitly.
  mockPendingTxFindMany.mockResolvedValue([])
  // PASS 2 (Fase 9.7) candidates default to none, so every PASS-1-only
  // (Fase 9.6) test below exercises exactly the scenario it names —
  // tests that specifically want a PASS 2 candidate set it explicitly.
  mockFindTerminalWithTxReleaseId.mockResolvedValue([])
})

// Sails Core Implementation Program M9-R (Recovery Closure, Part 3) —
// PASS 0: crash window C8, a fully-signed pending transaction whose
// escrow never got claimed. mockReconcilePendingSettlement is the SAME
// mock PASS 1's own tests already use — proves CHAIN TRUTH BEFORE
// ECONOMIC ACTION is honored (the claim/downstream-effects code below
// only ever runs after that mock resolves), without re-testing the
// chain-truth decision logic itself (already proven with real signed
// PSBTs in tests/multisigProvider.test.ts).
describe('reconcilePendingSettlements() — Sails M9-R, C8 unclaimed-fully-signed-pending recovery (PASS 0)', () => {
  it('no PASS 0 candidates — a clean report on that side', async () => {
    mockPendingTxFindMany.mockResolvedValue([])
    mockFindTerminalWithoutTxReleaseId.mockResolvedValue([])
    const report = await reconcilePendingSettlements()
    expect(report.resumedUnclaimed).toEqual([])
    expect(report.alreadyClaimedConcurrently).toEqual([])
  })

  it('a pending row still collecting signatures (not fully signed) is silently not a candidate — the ordinary C7 state', async () => {
    mockPendingTxFindMany.mockResolvedValue([{
      ...pendingTxFixture(), signatures: [{ participantId: 'buyer-1', signedPsbtBase64: 'buyer-signed' }],
      escrow: multisigEscrowFixture({ status: 'DISPUTED' }),
    }])
    mockFindTerminalWithoutTxReleaseId.mockResolvedValue([])

    const report = await reconcilePendingSettlements()

    expect(report.resumedUnclaimed).toEqual([])
    expect(mockReconcilePendingSettlement).not.toHaveBeenCalled()
    expect(mockClaimTransition).not.toHaveBeenCalled()
  })

  it('fully signed, escrow non-terminal — asks the chain FIRST, then claims the transition and runs the shared downstream effects', async () => {
    mockPendingTxFindMany.mockResolvedValue([{
      ...pendingTxFixture(), escrow: multisigEscrowFixture({ status: 'DISPUTED' }),
    }])
    mockFindTerminalWithoutTxReleaseId.mockResolvedValue([])
    mockReconcilePendingSettlement.mockImplementation(async (_input, _unsigned, _signed, beforeFirstBroadcast) => {
      await beforeFirstBroadcast()
      return { outcome: 'NEWLY_BROADCAST', txId: 'c8-txid-1', detail: 'broadcast for the first time', rawTxHex: 'c8-raw-hex' }
    })

    const report = await reconcilePendingSettlements()

    expect(mockReconcilePendingSettlement).toHaveBeenCalledTimes(1)
    expect(mockAuthorizeDisputedPendingExecution).toHaveBeenCalledWith(expect.objectContaining({ id: 'pending-1' }))
    expect(mockAuthorizePendingExecution).toHaveBeenCalledWith(expect.objectContaining({ id: 'pending-1' }))
    expect(mockAuthorizeDisputedPendingExecution.mock.invocationCallOrder[0]).toBeLessThan(mockAuthorizePendingExecution.mock.invocationCallOrder[0])
    expect(mockClaimTransition).toHaveBeenCalledWith('escrow-1', 'DISPUTED', 'COMPLETED', undefined) // no caller transaction on this path
    expect(mockUpdateSignatureCollectionResult).toHaveBeenCalledWith('escrow-1', { txReleaseId: 'c8-txid-1', releasedAt: expect.any(Date) }, { operation: { pendingOperationId: 'pending-1' } })
    expect(report.resumedUnclaimed).toEqual([{ escrowId: 'escrow-1', txId: 'c8-txid-1', outcome: 'NEWLY_BROADCAST' }])
    expect(mockRecordObligation).toHaveBeenCalledWith(expect.objectContaining({ id: 'escrow-1' }), 'RELEASE', undefined, undefined)
    expect(mockRecordLiveCorrespondenceIfApplicable).toHaveBeenCalledWith('escrow-1', 'trade-1', 'MULTISIG', 'c8-raw-hex')
  })

  it('ALREADY_BROADCAST recovery converges external truth without asking for fresh execution authority', async () => {
    mockPendingTxFindMany.mockResolvedValue([{
      ...pendingTxFixture(), escrow: multisigEscrowFixture({ status: 'DISPUTED' }),
    }])
    mockFindTerminalWithoutTxReleaseId.mockResolvedValue([])
    mockReconcilePendingSettlement.mockResolvedValue({ outcome: 'ALREADY_BROADCAST', txId: 'c8-known', detail: 'already known', rawTxHex: 'c8-known-raw' })

    const report = await reconcilePendingSettlements()

    expect(mockAuthorizeDisputedPendingExecution).not.toHaveBeenCalled()
    expect(mockAuthorizePendingExecution).not.toHaveBeenCalled()
    expect(report.resumedUnclaimed).toEqual([{ escrowId: 'escrow-1', txId: 'c8-known', outcome: 'ALREADY_BROADCAST' }])
  })

  it('NEWLY_BROADCAST recovery fails closed when ADR-005 commit gate rejects before the provider side effect', async () => {
    mockPendingTxFindMany.mockResolvedValue([{
      ...pendingTxFixture(), escrow: multisigEscrowFixture({ status: 'DISPUTED' }),
    }])
    mockFindTerminalWithoutTxReleaseId.mockResolvedValue([])
    mockAuthorizeDisputedPendingExecution.mockRejectedValueOnce(new Error('ruling generation no longer current'))
    mockReconcilePendingSettlement.mockImplementation(async (_input, _unsigned, _signed, beforeFirstBroadcast) => {
      await beforeFirstBroadcast()
      throw new Error('provider broadcast must never be reached')
    })

    const report = await reconcilePendingSettlements()

    expect(mockAuthorizeDisputedPendingExecution).toHaveBeenCalledTimes(1)
    expect(mockAuthorizePendingExecution).not.toHaveBeenCalled()
    expect(mockClaimTransition).not.toHaveBeenCalled()
    expect(report.failed[0].error).toMatch(/ruling generation no longer current/)
  })

  it('ANOMALY (unexpected outpoint spend) — fails closed, transition never claimed, reported for manual review as C8', async () => {
    mockPendingTxFindMany.mockResolvedValue([{
      ...pendingTxFixture(), escrow: multisigEscrowFixture({ status: 'DISPUTED' }),
    }])
    mockFindTerminalWithoutTxReleaseId.mockResolvedValue([])
    mockReconcilePendingSettlement.mockResolvedValue({ outcome: 'ANOMALY', detail: 'unexpected spend — manual review required' })

    const report = await reconcilePendingSettlements()

    expect(mockClaimTransition).not.toHaveBeenCalled()
    expect(report.resumedUnclaimed).toEqual([])
    expect(report.requiresManualReview).toEqual([{ escrowId: 'escrow-1', reason: 'C8 (fully-signed, unclaimed): unexpected spend — manual review required' }])
  })

  it('duplicate workers: claimEscrowTransition losing the atomic race is reported as a benign concurrent claim, not a failure', async () => {
    mockPendingTxFindMany.mockResolvedValue([{
      ...pendingTxFixture(), escrow: multisigEscrowFixture({ status: 'DISPUTED' }),
    }])
    mockFindTerminalWithoutTxReleaseId.mockResolvedValue([])
    mockReconcilePendingSettlement.mockResolvedValue({ outcome: 'ALREADY_BROADCAST', txId: 'c8-txid-2', detail: 'already known', rawTxHex: 'c8-raw-hex-2' })
    mockClaimTransition.mockResolvedValue(0) // lost the atomic claim — a concurrent caller (or a resubmitting signer) already won it

    const report = await reconcilePendingSettlements()

    expect(report.alreadyClaimedConcurrently).toEqual(['escrow-1'])
    expect(report.resumedUnclaimed).toEqual([])
    expect(report.failed).toEqual([])
    expect(mockUpdateSignatureCollectionResult).not.toHaveBeenCalled()
  })
})

describe('reconcilePendingSettlements() — Missão 11 Fase 9.6, CONC-03 crash recovery orchestration', () => {
  it('no candidates — a clean, empty report', async () => {
    mockFindTerminalWithoutTxReleaseId.mockResolvedValue([])
    const report = await reconcilePendingSettlements()
    expect(report).toEqual({
      recovered: [], completionEffectsRecovered: [], requiresManualReview: [], failed: [], resumedUnclaimed: [], alreadyClaimedConcurrently: [], projectionsRecovered: [], rulingFinalizationsRecovered: [], rulingFinalizationsDeferred: [], disputeArbitersRecovered: [],
      // Issue #239
      heldIncompatibleRounds: [], externallyCompleted: [], externalSpendUnreadable: [], externalSpendPendingConfirmation: [], externalSpendFundingUncertain: [],
      gen2Closed: [],
    })
    expect(mockCloseRecordedGen2Spends).toHaveBeenCalledTimes(1)
  })

  it('Issue #238: re-drives unassigned dispute openings every tick, independently of ruling recovery; failures land in `failed`', async () => {
    mockFindTerminalWithoutTxReleaseId.mockResolvedValue([])
    mockRecoverMissingRulingFinalization.mockRejectedValueOnce(new Error('ruling recovery down'))
    mockRecoverUnassignedDisputes.mockResolvedValueOnce({ recovered: ['dispute-7'], failed: [{ disputeId: 'dispute-8', error: 'no eligible arbiter' }] })
    const report = await reconcilePendingSettlements()
    expect(mockRecoverUnassignedDisputes).toHaveBeenCalledTimes(1)
    expect(report.disputeArbitersRecovered).toEqual(['dispute-7'])
    expect(report.failed).toEqual([
      { escrowId: 'dispute:*', error: 'ruling recovery down' },
      { escrowId: 'dispute:dispute-8', error: 'no eligible arbiter' },
    ])
  })

  it('Issue #253 PASS 4: re-drives ruling finalization every tick; recovered disputes are reported, failures land in `failed` without stopping the tick', async () => {
    mockFindTerminalWithoutTxReleaseId.mockResolvedValue([])
    const deferred = { disputeId: 'dispute-4', escrowId: 'escrow-4', appealRound: 1, ruling: 'REFUND', arbiterId: 'arbiter-4' }
    mockRecoverMissingRulingFinalization.mockResolvedValueOnce({ recovered: ['dispute-1'], deferred: [deferred], failed: [{ disputeId: 'dispute-2', error: 'provider unavailable' }], held: ['dispute-3'] })
    const report = await reconcilePendingSettlements()
    expect(mockRecoverMissingRulingFinalization).toHaveBeenCalledTimes(1)
    expect(report.rulingFinalizationsRecovered).toEqual(['dispute-1'])
    // D11-R: a deferred ruling is reported with its identity, and is neither a failure nor a manual-review entry.
    expect(report.rulingFinalizationsDeferred).toEqual([deferred])
    expect(report.failed).toEqual([{ escrowId: 'dispute:dispute-2', error: 'provider unavailable' }])
    expect(report.requiresManualReview.map((r) => r.escrowId)).toEqual(['dispute:dispute-3'])

    mockRecoverMissingRulingFinalization.mockRejectedValueOnce(new Error('db down'))
    const again = await reconcilePendingSettlements()
    expect(again.failed).toEqual([{ escrowId: 'dispute:*', error: 'db down' }])
  })

  it('a rail with no automated recovery primitive at all (e.g. a legacy/unregistered type) fails closed, flagged for manual review, no chain calls attempted', async () => {
    mockFindTerminalWithoutTxReleaseId.mockResolvedValue([multisigEscrowFixture({ type: 'LIQUID_COVENANT' })])
    const report = await reconcilePendingSettlements()
    expect(report.requiresManualReview).toHaveLength(1)
    expect(report.requiresManualReview[0].escrowId).toBe('escrow-1')
    expect(report.requiresManualReview[0].reason).toMatch(/no automated crash-recovery reconciliation primitive/)
    expect(mockReconcilePendingSettlement).not.toHaveBeenCalled()
    expect(mockReconcileTerminalTransfer).not.toHaveBeenCalled()
  })

  // Issue #251 - WDK_USDT_EVM RELEASE/REFUND restart convergence orchestration. The real,
  // read-only CONFIRMED/SUBMITTED/SUBMISSION_UNKNOWN/mismatch classification is proven against real
  // PostgreSQL + a fake wallet in tests/integration/wdkTerminalRestartConvergence.test.ts; this suite
  // only proves reconcileTxReleaseId() dispatches to it correctly and wires its result end to end.
  describe('WDK_USDT_EVM RELEASE/REFUND terminal recovery (Issue #251)', () => {
    it('CONFIRMED: persists the existing txHash through the write-once path and runs completion effects — never calls the multisig path', async () => {
      mockFindTerminalWithoutTxReleaseId.mockResolvedValue([wdkEscrowFixture()])
      mockReconcileTerminalTransfer.mockResolvedValue({ outcome: 'CONFIRMED', txHash: '0xconfirmed' })

      const report = await reconcilePendingSettlements()

      expect(mockGetPayoutAddress).toHaveBeenCalledWith('buyer-1', 'USDT_ERC20')
      expect(mockReconcileTerminalTransfer).toHaveBeenCalledWith(
        { id: 'escrow-1', tradeId: 'trade-1', lockedAmount: '0.001' }, 'RELEASE', 'buyer-payout-address', '0.001'
      )
      expect(mockUpdateReleaseResult).toHaveBeenCalledWith('escrow-1', { txReleaseId: '0xconfirmed', releasedAt: expect.any(Date), feeCharged: null }, { tx: expect.anything() })
      expect(mockUpdateRefundResult).not.toHaveBeenCalled()
      expect(mockReconcilePendingSettlement).not.toHaveBeenCalled() // MULTISIG path never touched
      expect(report.recovered).toEqual([{ escrowId: 'escrow-1', txId: '0xconfirmed', outcome: 'ALREADY_CONFIRMED' }])
      expect(report.requiresManualReview).toEqual([])
    })

    it('REFUND CONFIRMED: verifies against the treasury address (index 0), never the buyer payout lookup', async () => {
      mockFindTerminalWithoutTxReleaseId.mockResolvedValue([wdkEscrowFixture({ status: 'REFUNDED' })])
      mockReconcileTerminalTransfer.mockResolvedValue({ outcome: 'CONFIRMED', txHash: '0xrefund' })

      const report = await reconcilePendingSettlements()

      expect(mockGetAccountAddress).toHaveBeenCalledWith(0)
      expect(mockGetPayoutAddress).not.toHaveBeenCalled()
      expect(mockReconcileTerminalTransfer).toHaveBeenCalledWith(
        { id: 'escrow-1', tradeId: 'trade-1', lockedAmount: '0.001' }, 'REFUND', 'treasury-address', '0.001'
      )
      expect(mockUpdateRefundResult).toHaveBeenCalledWith('escrow-1', '0xrefund', { tx: expect.anything() })
      expect(mockUpdateReleaseResult).not.toHaveBeenCalled()
      expect(report.recovered).toEqual([{ escrowId: 'escrow-1', txId: '0xrefund', outcome: 'ALREADY_CONFIRMED' }])
    })

    it.each(['PENDING', 'NO_ATTEMPT', 'SUBMISSION_UNKNOWN', 'NOT_STARTED', 'REVERTED', 'MISMATCH'] as const)(
      'a non-CONFIRMED outcome (%s) never writes a result — surfaced as manual review only',
      async (outcome) => {
        mockFindTerminalWithoutTxReleaseId.mockResolvedValue([wdkEscrowFixture()])
        mockReconcileTerminalTransfer.mockResolvedValue({ outcome, reason: `test reason for ${outcome}` })

        const report = await reconcilePendingSettlements()

        expect(mockUpdateReleaseResult).not.toHaveBeenCalled()
        expect(mockUpdateRefundResult).not.toHaveBeenCalled()
        expect(mockEscrowEventCreate).not.toHaveBeenCalled()
        expect(report.recovered).toEqual([])
        expect(report.requiresManualReview).toHaveLength(1)
        expect(report.requiresManualReview[0].reason).toContain(`test reason for ${outcome}`)
        expect(report.requiresManualReview[0].reason).toContain(`outcome=${outcome}`)
      }
    )

    it('no registered buyer payout address for a RELEASE: cannot corroborate destination, fails closed without ever calling the provider', async () => {
      mockFindTerminalWithoutTxReleaseId.mockResolvedValue([wdkEscrowFixture()])
      mockGetPayoutAddress.mockResolvedValue(null) // resolvePayoutAddress() throws on this

      const report = await reconcilePendingSettlements()

      expect(mockReconcileTerminalTransfer).not.toHaveBeenCalled()
      expect(mockUpdateReleaseResult).not.toHaveBeenCalled()
      expect(report.requiresManualReview).toHaveLength(1)
      expect(report.requiresManualReview[0].reason).toMatch(/could not independently derive the expected destination/)
    })

    // Issue #250 - WDK SPLIT restart convergence (two independent legs).
    describe('SPLIT (Issue #250)', () => {
      function mockLegs(buyer: any, seller: any) {
        mockWdkFindLatest.mockImplementation(async (_escrowId: string, operationType: string) =>
          operationType === 'SPLIT_BUYER' ? buyer : seller
        )
      }

      it('both legs CONFIRMED and sum to lockedAmount: persists the joined txHash (buyer,seller order) through the write-once path', async () => {
        mockFindTerminalWithoutTxReleaseId.mockResolvedValue([wdkEscrowFixture({ status: 'SPLIT' })])
        mockReconcileTerminalTransfer.mockImplementation(async (_escrow: any, operationType: string) =>
          operationType === 'SPLIT_BUYER' ? { outcome: 'CONFIRMED', txHash: '0xbuyer' } : { outcome: 'CONFIRMED', txHash: '0xseller' }
        )
        mockLegs({ id: 'a-1', amount: { toString: () => '0.0004' } }, { id: 'a-2', amount: { toString: () => '0.0006' } })

        const report = await reconcilePendingSettlements()

        expect(mockGetPayoutAddress).toHaveBeenCalledWith('buyer-1', 'USDT_ERC20')
        expect(mockGetPayoutAddress).toHaveBeenCalledWith('seller-1', 'USDT_ERC20')
        expect(mockReconcileTerminalTransfer).toHaveBeenCalledWith({ id: 'escrow-1', tradeId: 'trade-1', lockedAmount: '0.001' }, 'SPLIT_BUYER', 'buyer-payout-address')
        expect(mockReconcileTerminalTransfer).toHaveBeenCalledWith({ id: 'escrow-1', tradeId: 'trade-1', lockedAmount: '0.001' }, 'SPLIT_SELLER', 'seller-payout-address')
        expect(mockUpdateReleaseResult).not.toHaveBeenCalled()
        expect(mockUpdateRefundResult).not.toHaveBeenCalled()
        expect(mockUpdateSplitResult).toHaveBeenCalledWith('escrow-1', { txReleaseId: '0xbuyer,0xseller', releasedAt: expect.any(Date) }, { tx: expect.anything() })
        expect(report.recovered).toEqual([{ escrowId: 'escrow-1', txId: '0xbuyer,0xseller', outcome: 'ALREADY_CONFIRMED' }])
        expect(report.requiresManualReview).toEqual([])
      })

      it('buyer CONFIRMED, seller not started: neither resubmitted, no result written, surfaced with both legs\' status', async () => {
        mockFindTerminalWithoutTxReleaseId.mockResolvedValue([wdkEscrowFixture({ status: 'SPLIT' })])
        mockReconcileTerminalTransfer.mockImplementation(async (_escrow: any, operationType: string) =>
          operationType === 'SPLIT_BUYER'
            ? { outcome: 'CONFIRMED', txHash: '0xbuyer' }
            : { outcome: 'NO_ATTEMPT', reason: 'no attempt yet' }
        )

        const report = await reconcilePendingSettlements()

        expect(report.recovered).toEqual([])
        expect(report.requiresManualReview).toHaveLength(1)
        expect(report.requiresManualReview[0].reason).toContain('buyer leg CONFIRMED (0xbuyer)')
        expect(report.requiresManualReview[0].reason).toContain('seller leg NO_ATTEMPT - no attempt yet')
      })

      it('legs CONFIRMED but amounts do not sum to lockedAmount: fails closed, never writes a result', async () => {
        mockFindTerminalWithoutTxReleaseId.mockResolvedValue([wdkEscrowFixture({ status: 'SPLIT' })])
        mockReconcileTerminalTransfer.mockImplementation(async (_escrow: any, operationType: string) =>
          operationType === 'SPLIT_BUYER' ? { outcome: 'CONFIRMED', txHash: '0xbuyer' } : { outcome: 'CONFIRMED', txHash: '0xseller' }
        )
        mockLegs({ id: 'a-1', amount: { toString: () => '0.0004' } }, { id: 'a-2', amount: { toString: () => '0.0004' } }) // sums to 0.0008, not 0.001

        const report = await reconcilePendingSettlements()

        expect(report.recovered).toEqual([])
        expect(mockUpdateReleaseResult).not.toHaveBeenCalled()
        expect(report.requiresManualReview).toHaveLength(1)
        expect(report.requiresManualReview[0].reason).toMatch(/does not equal escrow.lockedAmount/)
      })

      it('Trade not found: fails closed without ever calling the provider', async () => {
        mockFindTerminalWithoutTxReleaseId.mockResolvedValue([wdkEscrowFixture({ status: 'SPLIT' })])
        mockTradeFindById.mockResolvedValue(null)

        const report = await reconcilePendingSettlements()

        expect(mockReconcileTerminalTransfer).not.toHaveBeenCalled()
        expect(report.requiresManualReview).toHaveLength(1)
        expect(report.requiresManualReview[0].reason).toMatch(/Trade trade-1 not found/)
      })

      it('a settlement result conflict from a concurrent writer is surfaced, not swallowed — the persisted evidence is never overwritten', async () => {
        mockFindTerminalWithoutTxReleaseId.mockResolvedValue([wdkEscrowFixture({ status: 'SPLIT' })])
        mockReconcileTerminalTransfer.mockImplementation(async (_escrow: any, operationType: string) =>
          operationType === 'SPLIT_BUYER' ? { outcome: 'CONFIRMED', txHash: '0xbuyer' } : { outcome: 'CONFIRMED', txHash: '0xseller' }
        )
        mockLegs({ id: 'a-1', amount: { toString: () => '0.0004' } }, { id: 'a-2', amount: { toString: () => '0.0006' } })
        mockUpdateSplitResult.mockRejectedValue(new SettlementResultConflictError('conflict: already 0xother,0xother2'))

        const report = await reconcilePendingSettlements()

        expect(report.requiresManualReview).toHaveLength(1)
        expect(report.requiresManualReview[0].reason).toMatch(/conflict: already 0xother,0xother2/)
        expect(mockEscrowEventCreate).not.toHaveBeenCalled()
      })
    })

    it('Trade not found: fails closed without ever calling the provider', async () => {
      mockFindTerminalWithoutTxReleaseId.mockResolvedValue([wdkEscrowFixture()])
      mockTradeFindById.mockResolvedValue(null)

      const report = await reconcilePendingSettlements()

      expect(mockReconcileTerminalTransfer).not.toHaveBeenCalled()
      expect(report.requiresManualReview).toHaveLength(1)
      expect(report.requiresManualReview[0].reason).toMatch(/Trade trade-1 not found/)
    })

    it('a settlement result conflict from a concurrent writer is surfaced, not swallowed — the persisted evidence is never overwritten', async () => {
      mockFindTerminalWithoutTxReleaseId.mockResolvedValue([wdkEscrowFixture()])
      mockReconcileTerminalTransfer.mockResolvedValue({ outcome: 'CONFIRMED', txHash: '0xconfirmed' })
      mockUpdateReleaseResult.mockRejectedValue(new SettlementResultConflictError('conflict: already 0xother'))

      const report = await reconcilePendingSettlements()

      expect(report.requiresManualReview).toHaveLength(1)
      expect(report.requiresManualReview[0].reason).toMatch(/conflict: already 0xother/)
      expect(mockEscrowEventCreate).not.toHaveBeenCalled()
    })
  })

  it('a MULTISIG escrow with no surviving pending-transaction row — nothing to reconstruct from, fails closed', async () => {
    mockFindTerminalWithoutTxReleaseId.mockResolvedValue([multisigEscrowFixture()])
    mockPendingTxFindUnique.mockResolvedValue(null)
    const report = await reconcilePendingSettlements()
    expect(report.requiresManualReview).toHaveLength(1)
    expect(report.requiresManualReview[0].reason).toMatch(/no longer exists/)
  })

  it('a pending-transaction kind that does not match the escrow\'s claimed terminal status — structurally shouldn\'t happen, fails closed rather than guess', async () => {
    mockFindTerminalWithoutTxReleaseId.mockResolvedValue([multisigEscrowFixture({ status: 'REFUNDED' })])
    mockPendingTxFindUnique.mockResolvedValue(pendingTxFixture({ kind: 'release' })) // implies COMPLETED, not REFUNDED
    const report = await reconcilePendingSettlements()
    expect(report.requiresManualReview).toHaveLength(1)
    expect(report.requiresManualReview[0].reason).toMatch(/mismatch/)
  })

  it('a required signer\'s signature is missing — structurally shouldn\'t happen (the escrow could not have reached a terminal status without all of them), fails closed', async () => {
    mockFindTerminalWithoutTxReleaseId.mockResolvedValue([multisigEscrowFixture()])
    mockPendingTxFindUnique.mockResolvedValue(pendingTxFixture({ signatures: [{ participantId: 'buyer-1', signedPsbtBase64: 'buyer-signed' }] }))
    const report = await reconcilePendingSettlements()
    expect(report.requiresManualReview).toHaveLength(1)
    expect(report.requiresManualReview[0].reason).toMatch(/missing one or more required signatures/)
    expect(mockReconcilePendingSettlement).not.toHaveBeenCalled()
  })

  it('an ANOMALY outcome from the on-chain-truth check is never auto-resolved — fails closed, full detail preserved for manual review', async () => {
    mockFindTerminalWithoutTxReleaseId.mockResolvedValue([multisigEscrowFixture()])
    mockPendingTxFindUnique.mockResolvedValue(pendingTxFixture())
    mockReconcilePendingSettlement.mockResolvedValue({ outcome: 'ANOMALY', detail: 'unexpected spend — manual review required' })

    const report = await reconcilePendingSettlements()

    expect(report.requiresManualReview).toEqual([{ escrowId: 'escrow-1', reason: 'unexpected spend — manual review required' }])
    expect(report.recovered).toEqual([])
    expect(mockEscrowUpdate).not.toHaveBeenCalled()
  })

  it('Estado B (ALREADY_BROADCAST) converges local state — persists txReleaseId, records the fee obligation, emits the settlement event, deletes the pending row — without a new broadcast (that already happened before this reconciliation ever ran)', async () => {
    mockFindTerminalWithoutTxReleaseId.mockResolvedValue([multisigEscrowFixture()])
    mockPendingTxFindUnique.mockResolvedValue(pendingTxFixture())
    mockReconcilePendingSettlement.mockResolvedValue({ outcome: 'ALREADY_BROADCAST', txId: 'real-txid-1', detail: 'already known to the network', rawTxHex: 'raw-hex-1' })

    const report = await reconcilePendingSettlements()

    expect(report.recovered).toEqual([{ escrowId: 'escrow-1', txId: 'real-txid-1', outcome: 'ALREADY_BROADCAST' }])
    // Issue #291 - PASS 1 now writes through the shared write-once primitive, bound to the pending operation.
    expect(mockUpdateSignatureCollectionResult).toHaveBeenCalledWith('escrow-1', { txReleaseId: 'real-txid-1', releasedAt: expect.any(Date) }, { tx: expect.anything(), operation: { pendingOperationId: 'pending-1' } })
    expect(mockRecordObligation).toHaveBeenCalledWith(expect.objectContaining({ id: 'escrow-1' }), 'RELEASE', undefined, undefined)
    expect(mockPendingTxDelete).toHaveBeenCalledWith({ where: { id: 'pending-1' } })
    // M9 — PASS 1 threads its own exact-reconstruction rawTxHex straight
    // through to correspondence recovery, never re-deriving it a second time.
    expect(mockRecordLiveCorrespondenceIfApplicable).toHaveBeenCalledWith('escrow-1', 'trade-1', 'MULTISIG', 'raw-hex-1')
  })

  it('Estado A (NEWLY_BROADCAST) converges the same way — the broadcast itself already happened inside reconcilePendingSettlement(), this orchestrator never calls a provider a second time', async () => {
    mockFindTerminalWithoutTxReleaseId.mockResolvedValue([multisigEscrowFixture()])
    mockPendingTxFindUnique.mockResolvedValue(pendingTxFixture())
    mockReconcilePendingSettlement.mockResolvedValue({ outcome: 'NEWLY_BROADCAST', txId: 'real-txid-2', detail: 'broadcast for the first time' })

    const report = await reconcilePendingSettlements()

    expect(report.recovered).toEqual([{ escrowId: 'escrow-1', txId: 'real-txid-2', outcome: 'NEWLY_BROADCAST' }])
    expect(mockReconcilePendingSettlement).toHaveBeenCalledTimes(1) // never called twice — no retry loop, no second attempt
    expect(mockUpdateSignatureCollectionResult).toHaveBeenCalledWith('escrow-1', { txReleaseId: 'real-txid-2', releasedAt: expect.any(Date) }, { tx: expect.anything(), operation: { pendingOperationId: 'pending-1' } })
  })

  it('a refund convergence omits releasedAt — matches submitTransactionSignature()\'s own refund-vs-release/split field shape exactly', async () => {
    mockFindTerminalWithoutTxReleaseId.mockResolvedValue([multisigEscrowFixture({ status: 'REFUNDED' })])
    mockPendingTxFindUnique.mockResolvedValue(pendingTxFixture({ kind: 'refund' }))
    mockReconcilePendingSettlement.mockResolvedValue({ outcome: 'ALREADY_BROADCAST', txId: 'real-txid-3', detail: 'already known' })
    mockEscrowFindUnique.mockResolvedValue({ id: 'escrow-1', txReleaseId: null, status: 'REFUNDED' })

    await reconcilePendingSettlements()

    expect(mockUpdateSignatureCollectionResult).toHaveBeenCalledWith('escrow-1', { txReleaseId: 'real-txid-3' }, { tx: expect.anything(), operation: { pendingOperationId: 'pending-1' } })
    expect(mockRecordObligation).toHaveBeenCalledWith(expect.objectContaining({ id: 'escrow-1' }), 'FULL_REFUND', undefined, undefined)
  })

  it('a concurrent convergence already ran (txReleaseId no longer null when the lock is acquired) — the authoritative re-check inside the lock skips the write, no double-write', async () => {
    mockFindTerminalWithoutTxReleaseId.mockResolvedValue([multisigEscrowFixture()])
    mockPendingTxFindUnique.mockResolvedValue(pendingTxFixture())
    mockReconcilePendingSettlement.mockResolvedValue({ outcome: 'ALREADY_BROADCAST', txId: 'real-txid-4', detail: 'already known' })
    // A concurrent reconciliation run (or, structurally impossible but
    // defended anyway, a live request) already converged this escrow
    // between this test's own chain-truth determination and the lock.
    mockEscrowFindUnique.mockResolvedValue({ id: 'escrow-1', txReleaseId: 'already-set-by-someone-else', status: 'COMPLETED' })

    await reconcilePendingSettlements()

    // Issue #291 - the decision "same result -> idempotent no-op" now lives INSIDE the shared write-once
    // primitive (escrow-repository.ts), so PASS 1 always routes through it; it never writes around it.
    expect(mockEscrowUpdate).not.toHaveBeenCalled()
    expect(mockUpdateSignatureCollectionResult).toHaveBeenCalledTimes(1)
    // Downstream side effects (obligation/event/pending-row cleanup)
    // still run — recordObligationForEscrowSettlement() is independently
    // idempotent (findByEscrowId() check), and emitEscrowTransition()
    // itself (Fase 9.7) is what actually decides whether the event
    // cascade fires — its own (escrowId, toStatus) claim, not this
    // txReleaseId write, is the real double-fire guard (see the
    // dedicated emitEscrowTransition() idempotency tests below).
  })

  it('Issue #299 (GK S1): the escrow left its claimed status before the lock (a live rollback won it) - nothing recorded, no downstream effects, reported as failed', async () => {
    mockFindTerminalWithoutTxReleaseId.mockResolvedValue([multisigEscrowFixture()])
    mockPendingTxFindUnique.mockResolvedValue(pendingTxFixture())
    mockReconcilePendingSettlement.mockResolvedValue({ outcome: 'NEWLY_BROADCAST', txId: 'real-txid-5', detail: 'broadcast' })
    mockEscrowFindUnique.mockResolvedValue({ id: 'escrow-1', txReleaseId: null, status: 'PAYMENT_PENDING' })

    const report = await reconcilePendingSettlements()

    expect(mockUpdateSignatureCollectionResult).not.toHaveBeenCalled()
    expect(mockRecordObligation).not.toHaveBeenCalled()
    expect(mockPendingTxDelete).not.toHaveBeenCalled()
    expect(report.recovered).toEqual([])
    expect(report.failed).toEqual([{ escrowId: 'escrow-1', error: expect.stringMatching(/is PAYMENT_PENDING, no longer COMPLETED; result real-txid-5 not recorded/) }])
  })

  // Issue #291 - PASS 1 and C8 use the same write-once semantics as every live writer: a DIFFERENT
  // persisted result is an integrity conflict (manual review), never silently ignored and never overwritten.
  it('PASS 1: a conflicting persisted settlement result is surfaced for manual review - no overwrite, no downstream effects', async () => {
    const { SettlementResultConflictError } = require('../src/common/errors')
    mockFindTerminalWithoutTxReleaseId.mockResolvedValue([multisigEscrowFixture()])
    mockPendingTxFindUnique.mockResolvedValue(pendingTxFixture())
    mockReconcilePendingSettlement.mockResolvedValue({ outcome: 'ALREADY_BROADCAST', txId: 'chain-txid', detail: 'already known' })
    mockUpdateSignatureCollectionResult.mockRejectedValueOnce(new SettlementResultConflictError('durable txReleaseId A cannot be replaced by chain-txid'))

    const report = await reconcilePendingSettlements()

    expect(report.requiresManualReview).toEqual([{ escrowId: 'escrow-1', reason: expect.stringContaining('cannot be replaced') }])
    expect(report.recovered).toEqual([])
    expect(mockRecordObligation).not.toHaveBeenCalled()
    expect(mockEscrowUpdate).not.toHaveBeenCalled()
  })

  it('an escrow that throws mid-reconciliation lands in `failed`, not `recovered` or silently dropped — and does not stop the rest of the batch', async () => {
    mockFindTerminalWithoutTxReleaseId.mockResolvedValue([
      multisigEscrowFixture({ id: 'escrow-broken' }),
      multisigEscrowFixture({ id: 'escrow-ok' }),
    ])
    mockPendingTxFindUnique.mockImplementation(async ({ where }: any) =>
      where.escrowId === 'escrow-broken' ? Promise.reject(new Error('DB unavailable')) : pendingTxFixture({ escrowId: 'escrow-ok' })
    )
    mockReconcilePendingSettlement.mockResolvedValue({ outcome: 'ALREADY_BROADCAST', txId: 'ok-txid', detail: 'already known' })

    const report = await reconcilePendingSettlements()

    expect(report.failed).toEqual([{ escrowId: 'escrow-broken', error: 'DB unavailable' }])
    expect(report.recovered).toEqual([{ escrowId: 'escrow-ok', txId: 'ok-txid', outcome: 'ALREADY_BROADCAST' }])
  })

  // Issue #240 - LIGHTNING_HODL/SAFE_GUARD_EVM terminal recovery orchestration. The real, read-only
  // ensureFinalizationAttempt()/recordFinalizationOutcome() primitive and the reconciler dispatch are
  // proven against real PostgreSQL (plus the real provider entrypoint for the external-boundary
  // proof) in tests/integration/signatureCollectionRestartConvergence.test.ts; this suite only proves
  // reconcileTxReleaseId() dispatches to reconcileSignatureCollectionTerminalTransfer() correctly.
  describe.each(['LIGHTNING_HODL', 'SAFE_GUARD_EVM'] as const)('%s terminal recovery (Issue #240)', (type) => {
    function wdkishFixture(overrides: Record<string, any> = {}) {
      return { id: 'escrow-1', tradeId: 'trade-1', type, status: 'COMPLETED', txReleaseId: null, lockedAmount: { toString: () => '0.001' }, asset: 'BTC', ...overrides }
    }

    it('no durable attempt: fails closed without ever touching updateSignatureCollectionResult', async () => {
      mockFindTerminalWithoutTxReleaseId.mockResolvedValue([wdkishFixture()])
      mockFinalizationAttemptFindUnique.mockResolvedValue(null)

      const report = await reconcilePendingSettlements()

      expect(mockUpdateSignatureCollectionResult).not.toHaveBeenCalled()
      expect(report.recovered).toEqual([])
      expect(report.requiresManualReview).toHaveLength(1)
      expect(report.requiresManualReview[0].reason).toMatch(/no durable finalization attempt exists/)
    })

    it('SUBMISSION_UNKNOWN: never inferred as FAILED, never converges', async () => {
      mockFindTerminalWithoutTxReleaseId.mockResolvedValue([wdkishFixture()])
      mockPendingTxFindUnique.mockResolvedValue({ id: 'ptx-1', escrowId: 'escrow-1', kind: 'release', triggeredBy: 'seller-1' })
      mockFinalizationAttemptFindUnique.mockResolvedValue({ id: 'att-1', pendingTxId: 'ptx-1', kind: 'release', status: 'SUBMISSION_UNKNOWN', txHash: null })

      const report = await reconcilePendingSettlements()

      expect(mockUpdateSignatureCollectionResult).not.toHaveBeenCalled()
      expect(report.recovered).toEqual([])
      expect(report.requiresManualReview[0].reason).toContain('is SUBMISSION_UNKNOWN')
    })

    it('pendingTxId mismatch (stale attempt): fails closed', async () => {
      mockFindTerminalWithoutTxReleaseId.mockResolvedValue([wdkishFixture()])
      mockPendingTxFindUnique.mockResolvedValue({ id: 'ptx-current', escrowId: 'escrow-1', kind: 'release', triggeredBy: 'seller-1' })
      mockFinalizationAttemptFindUnique.mockResolvedValue({ id: 'att-1', pendingTxId: 'ptx-stale', kind: 'release', status: 'CONFIRMED', txHash: '0xabc' })

      const report = await reconcilePendingSettlements()

      expect(mockUpdateSignatureCollectionResult).not.toHaveBeenCalled()
      expect(report.requiresManualReview[0].reason).toMatch(/is bound to pending operation ptx-stale/)
    })

    it('CONFIRMED RELEASE converges through the same write-once path every other rail uses', async () => {
      mockFindTerminalWithoutTxReleaseId.mockResolvedValue([wdkishFixture()])
      mockPendingTxFindUnique.mockResolvedValue({ id: 'ptx-1', escrowId: 'escrow-1', kind: 'release', triggeredBy: 'seller-1' })
      mockFinalizationAttemptFindUnique.mockResolvedValue({ id: 'att-1', pendingTxId: 'ptx-1', kind: 'release', status: 'CONFIRMED', txHash: '0xconfirmed' })

      const report = await reconcilePendingSettlements()

      expect(mockUpdateSignatureCollectionResult).toHaveBeenCalledWith(
        'escrow-1', { txReleaseId: '0xconfirmed', releasedAt: expect.any(Date) }, { tx: expect.anything(), operation: { pendingOperationId: 'ptx-1' } }
      )
      expect(report.recovered).toEqual([{ escrowId: 'escrow-1', txId: '0xconfirmed', outcome: 'ALREADY_CONFIRMED' }])
      expect(report.requiresManualReview).toEqual([])
    })

    it('CONFIRMED REFUND converges without releasedAt', async () => {
      mockFindTerminalWithoutTxReleaseId.mockResolvedValue([wdkishFixture({ status: 'REFUNDED' })])
      mockPendingTxFindUnique.mockResolvedValue({ id: 'ptx-2', escrowId: 'escrow-1', kind: 'refund', triggeredBy: 'seller-1' })
      mockFinalizationAttemptFindUnique.mockResolvedValue({ id: 'att-2', pendingTxId: 'ptx-2', kind: 'refund', status: 'CONFIRMED', txHash: '0xrefund' })

      const report = await reconcilePendingSettlements()

      expect(mockUpdateSignatureCollectionResult).toHaveBeenCalledWith(
        'escrow-1', { txReleaseId: '0xrefund' }, { tx: expect.anything(), operation: { pendingOperationId: 'ptx-2' } }
      )
      expect(report.recovered).toEqual([{ escrowId: 'escrow-1', txId: '0xrefund', outcome: 'ALREADY_CONFIRMED' }])
    })

    it('a settlement result conflict from a concurrent writer is surfaced, not swallowed', async () => {
      mockFindTerminalWithoutTxReleaseId.mockResolvedValue([wdkishFixture()])
      mockPendingTxFindUnique.mockResolvedValue({ id: 'ptx-1', escrowId: 'escrow-1', kind: 'release', triggeredBy: 'seller-1' })
      mockFinalizationAttemptFindUnique.mockResolvedValue({ id: 'att-1', pendingTxId: 'ptx-1', kind: 'release', status: 'CONFIRMED', txHash: '0xconfirmed' })
      mockUpdateSignatureCollectionResult.mockRejectedValue(new SettlementResultConflictError('conflict: already 0xother'))

      const report = await reconcilePendingSettlements()

      expect(report.requiresManualReview[0].reason).toMatch(/conflict: already 0xother/)
      expect(mockEscrowEventCreate).not.toHaveBeenCalled()
    })
  })
})

// Missão 11 Fase 9.7 — PASS 2: CONC-03's "C5" gap. txReleaseId is
// already confirmed set (no chain-truth-seeking needed, unlike PASS 1
// above) — the only open question is whether the downstream completion
// chain (fee obligation, settlement.escrow.* event -> Trade/reputation/
// volume) ever ran.
describe('reconcilePendingSettlements() — Missão 11 Fase 9.7, C5 missing-completion-effects recovery (PASS 2)', () => {
  it('no PASS 2 candidates — a clean report on that side', async () => {
    mockFindTerminalWithoutTxReleaseId.mockResolvedValue([])
    mockFindTerminalWithTxReleaseId.mockResolvedValue([])
    const report = await reconcilePendingSettlements()
    expect(report.completionEffectsRecovered).toEqual([])
  })

  it('an escrow whose downstream effects already ran (a matching EscrowEvent exists) is left alone — the overwhelmingly common case, zero writes attempted', async () => {
    mockFindTerminalWithoutTxReleaseId.mockResolvedValue([])
    mockFindTerminalWithTxReleaseId.mockResolvedValue([multisigEscrowFixture({ txReleaseId: 'already-set' })])
    mockEscrowEventFindFirst.mockResolvedValue({ id: 'evt-1', escrowId: 'escrow-1', toStatus: 'COMPLETED' }) // the peek query itself
    mockPendingTxFindUnique.mockResolvedValue(null) // no surviving pending row — nothing to reconstruct from

    const report = await reconcilePendingSettlements()

    expect(report.completionEffectsRecovered).toEqual([])
    expect(report.requiresManualReview).toEqual([])
    expect(mockRecordObligation).not.toHaveBeenCalled()
    expect(mockPendingTxDelete).not.toHaveBeenCalled()
    // M9 — even though completion effects are already done (nothing
    // missing on that side), correspondence recovery is STILL attempted:
    // the two concerns are gated independently. rawTxHex is undefined
    // here because no pending row survived to reconstruct from — still
    // a correct, honest attempt, never a guess.
    expect(mockRecordLiveCorrespondenceIfApplicable).toHaveBeenCalledWith('escrow-1', 'trade-1', 'MULTISIG', undefined)
  })

  // Issue #245 (Phase 2) — the two former CHARACTERIZATION tests of the recovery gap, now closed: when the live path emitted its
  // completion event but its fee recording failed, it KEEPS the pending row (escrow-pending-tx.ts) and PASS 2 retries the
  // recording through recordBroadcastAndAdvance() INDEPENDENTLY of the `alreadyEmitted` gate — never re-emitting the event.
  describe('Issue #245 Phase 2 — fee recovery independent of alreadyEmitted', () => {
    const feeEscrow = () => multisigEscrowFixture({ txReleaseId: 'confirmed-txid-245', status: 'COMPLETED', snapshotFeeCollectionAddress: 'tb1qfee' })
    const feePending = (o: Record<string, any> = {}) => pendingTxFixture({ feeCollectionSats: 4000, feeCollectionWaived: false, ...o })
    beforeEach(() => {
      mockFindTerminalWithoutTxReleaseId.mockResolvedValue([])
      mockFindTerminalWithTxReleaseId.mockResolvedValue([feeEscrow()])
      mockEscrowEventFindFirst.mockResolvedValue({ id: 'evt-1', escrowId: 'escrow-1', toStatus: 'COMPLETED' }) // alreadyEmitted
      mockFindObligationByEscrowId.mockResolvedValue({ id: 'obl-1' })
      mockReconcilePendingSettlement.mockResolvedValue({ outcome: 'ALREADY_BROADCAST', txId: 'confirmed-txid-245', detail: 'known', rawTxHex: 'raw' })
    })

    it('alreadyEmitted + the pending row survives => the fee BROADCAST is retried once with the txReleaseId and the decoded fee output; the event is NOT re-emitted; the row is deleted after the durable recording', async () => {
      mockPendingTxFindUnique.mockResolvedValue(feePending())
      mockRecordBroadcastAndAdvance.mockResolvedValue('RECORDED')
      const report = await reconcilePendingSettlements()
      expect(mockRecordBroadcastAndAdvance).toHaveBeenCalledTimes(1)
      expect(mockRecordBroadcastAndAdvance).toHaveBeenCalledWith('obl-1', { txid: 'confirmed-txid-245', vout: 0, scriptPubKey: 'deadbeef', amountSats: 1000 })
      expect(mockEscrowEventCreate).not.toHaveBeenCalled()
      expect(mockRecordObligation).not.toHaveBeenCalled()
      expect(report.completionEffectsRecovered).toEqual([])
      expect(mockPendingTxDelete).toHaveBeenCalledWith({ where: { id: 'pending-1' } })
    })

    it('the recovery attempt fails again => the pending row is KEPT (nothing lost), the pass reports no failure; the next pass then succeeds and deletes it', async () => {
      mockPendingTxFindUnique.mockResolvedValue(feePending())
      mockRecordBroadcastAndAdvance.mockRejectedValueOnce(new Error('INJECTED again')).mockResolvedValueOnce('RECORDED')
      const first = await reconcilePendingSettlements()
      expect(first.failed).toEqual([])
      expect(mockPendingTxDelete).not.toHaveBeenCalled()
      await reconcilePendingSettlements()
      expect(mockRecordBroadcastAndAdvance).toHaveBeenCalledTimes(2)
      expect(mockPendingTxDelete).toHaveBeenCalledTimes(1)
    })

    it('an already-recorded broadcast (ALREADY_RECORDED) is a durable outcome too: the row is cleaned up and nothing else is written', async () => {
      mockPendingTxFindUnique.mockResolvedValue(feePending())
      mockRecordBroadcastAndAdvance.mockResolvedValue('ALREADY_RECORDED')
      await reconcilePendingSettlements()
      expect(mockPendingTxDelete).toHaveBeenCalledTimes(1)
      expect(mockEscrowEventCreate).not.toHaveBeenCalled()
    })

    it('the exact reconstruction used by the correspondence catch-up failed in this pass => the row is kept even though the fee is recorded (it may still be needed)', async () => {
      mockPendingTxFindUnique.mockResolvedValue(feePending())
      mockRecordBroadcastAndAdvance.mockResolvedValue('RECORDED')
      mockReconcilePendingSettlement.mockRejectedValue(new Error('chain backend down'))
      await reconcilePendingSettlements()
      expect(mockRecordBroadcastAndAdvance).toHaveBeenCalledTimes(1)
      expect(mockPendingTxDelete).not.toHaveBeenCalled()
    })

    it('no pending row (nothing durable to retry from) => no recording is attempted (unchanged, no fabrication)', async () => {
      mockPendingTxFindUnique.mockResolvedValue(null)
      await reconcilePendingSettlements()
      expect(mockRecordBroadcastAndAdvance).not.toHaveBeenCalled()
    })

    it('a waived or refund pending row is never fee-recorded by the independent step', async () => {
      mockPendingTxFindUnique.mockResolvedValue(feePending({ feeCollectionWaived: true }))
      await reconcilePendingSettlements()
      mockPendingTxFindUnique.mockResolvedValue(feePending({ kind: 'refund' }))
      await reconcilePendingSettlements()
      expect(mockRecordBroadcastAndAdvance).not.toHaveBeenCalled()
    })

    it('NOT yet emitted + the fee recording fails inside the completion-effects recovery => the event is emitted, the row is KEPT for the next pass', async () => {
      mockEscrowEventFindFirst.mockResolvedValue(null)
      mockFindTerminalWithTxReleaseId.mockResolvedValue([feeEscrow()])
      mockPendingTxFindUnique.mockResolvedValue(feePending())
      mockRecordBroadcastAndAdvance.mockRejectedValue(new Error('INJECTED'))
      const report = await reconcilePendingSettlements()
      expect(report.completionEffectsRecovered).toHaveLength(1)
      expect(mockPendingTxDelete).not.toHaveBeenCalled()
    })

    // Gatekeeper finding on 3a55ee2e: a DUE fee whose preconditions are missing is a broken invariant, not "nothing to record".
    it.each([
      ['FeeObligation is missing', () => mockFindObligationByEscrowId.mockResolvedValue(null), () => mockFindTerminalWithTxReleaseId.mockResolvedValue([feeEscrow()])],
      ['snapshotFeeCollectionAddress is missing', () => undefined, () => mockFindTerminalWithTxReleaseId.mockResolvedValue([multisigEscrowFixture({ txReleaseId: 'confirmed-txid-245', status: 'COMPLETED', snapshotFeeCollectionAddress: null })])],
    ])('FAIL-CLOSED when a due fee precondition is absent (%s): alreadyEmitted => nothing recorded, the pending row is KEPT, a diagnostic is logged, the pass does not throw', async (_name, arrange, escrows) => {
      arrange(); escrows()
      mockPendingTxFindUnique.mockResolvedValue(feePending())
      const report = await reconcilePendingSettlements()
      expect(mockRecordBroadcastAndAdvance).not.toHaveBeenCalled()
      expect(mockPendingTxDelete).not.toHaveBeenCalled()
      expect(report.failed).toEqual([])
    })

    it('FAIL-CLOSED also when NOT yet emitted: the completion event is emitted but the pending row is KEPT while the precondition is missing', async () => {
      mockEscrowEventFindFirst.mockResolvedValue(null)
      mockFindObligationByEscrowId.mockResolvedValue(null)
      mockPendingTxFindUnique.mockResolvedValue(feePending())
      const report = await reconcilePendingSettlements()
      expect(report.completionEffectsRecovered).toHaveLength(1)
      expect(mockRecordBroadcastAndAdvance).not.toHaveBeenCalled()
      expect(mockPendingTxDelete).not.toHaveBeenCalled()
    })

    it('the missing precondition appears later => the next pass records the fee and only then deletes the row (safe retry)', async () => {
      mockPendingTxFindUnique.mockResolvedValue(feePending())
      mockRecordBroadcastAndAdvance.mockResolvedValue('RECORDED')
      mockFindObligationByEscrowId.mockResolvedValueOnce(null).mockResolvedValue({ id: 'obl-1' })
      await reconcilePendingSettlements()
      expect(mockPendingTxDelete).not.toHaveBeenCalled()
      await reconcilePendingSettlements()
      expect(mockRecordBroadcastAndAdvance).toHaveBeenCalledTimes(1)
      expect(mockPendingTxDelete).toHaveBeenCalledTimes(1)
    })

    it('NOT yet emitted + the fee recording succeeds => the row is deleted by the existing cleanup', async () => {
      mockEscrowEventFindFirst.mockResolvedValue(null)
      mockPendingTxFindUnique.mockResolvedValue(feePending())
      mockRecordBroadcastAndAdvance.mockResolvedValue('RECORDED')
      await reconcilePendingSettlements()
      expect(mockPendingTxDelete).toHaveBeenCalledTimes(1)
    })
  })

  // Sails Core Implementation Program M9 (Recovery, Execution Uncertainty
  // & Semantic Reconciliation) — closes the crash window PASS 2 did NOT
  // cover before this mission: the completion event (settlement.escrow.*)
  // already fired successfully, but the process crashed before
  // recordLiveCorrespondenceIfApplicable() ever ran (or that call itself
  // crashed). Before this fix, PASS 2's `if (alreadyEmitted) return`
  // early-returned before reaching any correspondence logic, so this
  // exact scenario was silently never repaired. These tests prove the
  // fix: the two concerns (completion-effects catch-up vs. correspondence
  // catch-up) are now checked and repaired independently.
  describe('reconcilePendingSettlements() — Sails M9, correspondence catch-up decoupled from the completion-effects gate', () => {
    it('completion effects ALREADY ran (alreadyEmitted=true) AND the pending row + all signatures still survive — correspondence recovery reconstructs the exact transaction and is attempted with the real rawTxHex, while completion effects are correctly NOT re-run', async () => {
      mockFindTerminalWithoutTxReleaseId.mockResolvedValue([])
      mockFindTerminalWithTxReleaseId.mockResolvedValue([multisigEscrowFixture({ txReleaseId: 'confirmed-txid-m9', status: 'COMPLETED' })])
      mockEscrowEventFindFirst.mockResolvedValue({ id: 'evt-1', escrowId: 'escrow-1', toStatus: 'COMPLETED' }) // completion effects already ran
      mockPendingTxFindUnique.mockResolvedValue(pendingTxFixture()) // pending row survives with all signatures
      mockReconcilePendingSettlement.mockResolvedValue({ outcome: 'ALREADY_BROADCAST', txId: 'confirmed-txid-m9', detail: 'already known', rawTxHex: 'recovered-raw-hex' })

      const report = await reconcilePendingSettlements()

      expect(report.completionEffectsRecovered).toEqual([]) // correctly NOT re-run — nothing was missing on that side
      expect(mockRecordObligation).not.toHaveBeenCalled()
      expect(mockPendingTxDelete).not.toHaveBeenCalled() // this pending row belongs to the completion-effects path, untouched by correspondence-only recovery
      expect(mockRecordLiveCorrespondenceIfApplicable).toHaveBeenCalledWith('escrow-1', 'trade-1', 'MULTISIG', 'recovered-raw-hex')
    })

    it('completion effects already ran AND a required signature is missing from the surviving pending row — reconstruction is skipped (never attempted with a partial/guessed signature set), correspondence is still attempted with rawTxHex undefined, never fatal', async () => {
      mockFindTerminalWithoutTxReleaseId.mockResolvedValue([])
      mockFindTerminalWithTxReleaseId.mockResolvedValue([multisigEscrowFixture({ txReleaseId: 'confirmed-txid-partial', status: 'COMPLETED' })])
      mockEscrowEventFindFirst.mockResolvedValue({ id: 'evt-1', escrowId: 'escrow-1', toStatus: 'COMPLETED' })
      mockPendingTxFindUnique.mockResolvedValue(pendingTxFixture({ signatures: [{ participantId: 'buyer-1', signedPsbtBase64: 'buyer-signed' }] }))

      const report = await reconcilePendingSettlements()

      expect(report.completionEffectsRecovered).toEqual([])
      expect(mockReconcilePendingSettlement).not.toHaveBeenCalled() // never reconstructs from an incomplete signature set
      expect(mockRecordLiveCorrespondenceIfApplicable).toHaveBeenCalledWith('escrow-1', 'trade-1', 'MULTISIG', undefined)
    })

    it('reconstruction itself throws (e.g. transient chain-lookup failure inside reconcilePendingSettlement) — non-fatal, correspondence is still attempted with rawTxHex undefined, and the rest of the pass is unaffected', async () => {
      mockFindTerminalWithoutTxReleaseId.mockResolvedValue([])
      mockFindTerminalWithTxReleaseId.mockResolvedValue([multisigEscrowFixture({ txReleaseId: 'confirmed-txid-throws', status: 'COMPLETED' })])
      mockEscrowEventFindFirst.mockResolvedValue({ id: 'evt-1', escrowId: 'escrow-1', toStatus: 'COMPLETED' })
      mockPendingTxFindUnique.mockResolvedValue(pendingTxFixture())
      // *Once* — this mock has no per-test isolation for its
      // implementation (jest.config.js's clearMocks only clears call
      // history, not implementations/mockResolvedValue), so a persistent
      // .mockRejectedValue() here would silently leak this rejection
      // into every later test in this file that also reaches the
      // correspondence-reconstruction call.
      mockReconcilePendingSettlement.mockRejectedValueOnce(new Error('transient explorer failure'))

      const report = await reconcilePendingSettlements()

      expect(report.failed).toEqual([]) // this is inside reconcileMissingCompletionEffects's own try/catch scope at the top level of the reconciliation loop — never crashes the whole pass
      expect(mockRecordLiveCorrespondenceIfApplicable).toHaveBeenCalledWith('escrow-1', 'trade-1', 'MULTISIG', undefined)
    })

    it('a non-MULTISIG escrow never attempts correspondence recovery in PASS 2 (no authoritative reconstruction primitive exists for that rail)', async () => {
      mockFindTerminalWithoutTxReleaseId.mockResolvedValue([])
      mockFindTerminalWithTxReleaseId.mockResolvedValue([multisigEscrowFixture({ id: 'escrow-mock-2', type: 'MOCK', txReleaseId: 'mock-txid-2', status: 'COMPLETED' })])
      mockEscrowEventFindFirst.mockResolvedValue({ id: 'evt-1', escrowId: 'escrow-mock-2', toStatus: 'COMPLETED' })

      await reconcilePendingSettlements()

      expect(mockRecordLiveCorrespondenceIfApplicable).not.toHaveBeenCalled()
    })

    it('a MULTISIG escrow with no txReleaseId is not a PASS-2 candidate at all — correspondence recovery is never reached for it here (PASS 1\'s own job)', async () => {
      mockFindTerminalWithoutTxReleaseId.mockResolvedValue([])
      mockFindTerminalWithTxReleaseId.mockResolvedValue([]) // findTerminalWithTxReleaseId() itself only returns rows with txReleaseId set — nothing to feed PASS 2 here

      await reconcilePendingSettlements()

      expect(mockRecordLiveCorrespondenceIfApplicable).not.toHaveBeenCalled()
    })
  })

  it('C5 recovery for a MULTISIG (signature-collection-rail) escrow with a surviving pending row — records the obligation, emits the transition, cleans up the pending row', async () => {
    mockFindTerminalWithoutTxReleaseId.mockResolvedValue([])
    mockFindTerminalWithTxReleaseId.mockResolvedValue([multisigEscrowFixture({ txReleaseId: 'confirmed-txid-1', status: 'COMPLETED' })])
    // Peek (outside the write path) finds nothing; the escrowEvent.create
    // mock inside the transaction (same mock function) will now actually
    // record the creation for this escrow's completion.
    mockEscrowEventFindFirst.mockResolvedValue(null)
    mockPendingTxFindUnique.mockResolvedValue(pendingTxFixture({ kind: 'release' }))

    const report = await reconcilePendingSettlements()

    expect(report.completionEffectsRecovered).toEqual([{ escrowId: 'escrow-1', obligationSkipped: false }])
    expect(mockRecordObligation).toHaveBeenCalledWith(expect.objectContaining({ id: 'escrow-1' }), 'RELEASE', undefined, undefined)
    expect(mockEscrowEventCreate).toHaveBeenCalledTimes(1)
    expect(mockPendingTxDelete).toHaveBeenCalledWith({ where: { id: 'pending-1' } })
  })

  it('C5 recovery for a direct-call-rail escrow (MOCK/WDK_USDT_EVM — no pending-transaction concept) still catches up RELEASE/REFUND obligations and the completion event', async () => {
    mockFindTerminalWithoutTxReleaseId.mockResolvedValue([])
    mockFindTerminalWithTxReleaseId.mockResolvedValue([multisigEscrowFixture({ id: 'escrow-mock-1', type: 'MOCK', txReleaseId: 'mock-txid-1', status: 'COMPLETED' })])
    mockEscrowEventFindFirst.mockResolvedValue(null)
    mockPendingTxFindUnique.mockResolvedValue(null) // no such concept for this rail

    const report = await reconcilePendingSettlements()

    expect(report.completionEffectsRecovered).toEqual([{ escrowId: 'escrow-mock-1', obligationSkipped: false }])
    expect(mockRecordObligation).toHaveBeenCalledWith(expect.objectContaining({ id: 'escrow-mock-1' }), 'RELEASE', undefined, undefined)
    // No pending row existed — nothing to delete, no crash from a null-id delete attempt.
    expect(mockPendingTxDelete).not.toHaveBeenCalled()
  })

  it('C5 recovery for a direct-call-rail SPLIT with no surviving pending row — buyerBps is genuinely unrecoverable, obligation recording is SKIPPED (not guessed), but the completion event still fires', async () => {
    mockFindTerminalWithoutTxReleaseId.mockResolvedValue([])
    mockFindTerminalWithTxReleaseId.mockResolvedValue([multisigEscrowFixture({ id: 'escrow-split-1', type: 'MOCK', txReleaseId: 'split-txid-1', status: 'SPLIT' })])
    mockEscrowEventFindFirst.mockResolvedValue(null)
    mockPendingTxFindUnique.mockResolvedValue(null)

    const report = await reconcilePendingSettlements()

    expect(report.completionEffectsRecovered).toEqual([{ escrowId: 'escrow-split-1', obligationSkipped: true }])
    expect(mockRecordObligation).not.toHaveBeenCalled()
    expect(mockEscrowEventCreate).toHaveBeenCalledTimes(1) // the event itself still recovers — only the fee obligation is unrecoverable
  })

  it('a Trade lookup failure during C5 catch-up is reported for manual review, not silently swallowed or crashed on', async () => {
    mockFindTerminalWithoutTxReleaseId.mockResolvedValue([])
    mockFindTerminalWithTxReleaseId.mockResolvedValue([multisigEscrowFixture({ txReleaseId: 'confirmed-txid-2' })])
    mockEscrowEventFindFirst.mockResolvedValue(null)
    mockTradeFindById.mockResolvedValue(null)

    const report = await reconcilePendingSettlements()

    expect(report.requiresManualReview).toEqual([{ escrowId: 'escrow-1', reason: 'Trade trade-1 not found (completion-effects catch-up).' }])
    expect(mockRecordObligation).not.toHaveBeenCalled()
  })
})

// Issue #474 - in production a persisted escrow of a deployment-ineligible rail (e.g. a promoted staging database)
// is never converged: no result written, no completion effects, held for an operator. PASS 1's WDK path and PASS 2
// never go through getSettlementProvider(), where that policy is otherwise enforced.
describe('reconcilePendingSettlements() - Issue #474, deployment eligibility in production', () => {
  const mockedConfig = require('../src/config').config as { isProduction?: boolean }
  beforeEach(() => { mockedConfig.isProduction = true })
  afterEach(() => { delete mockedConfig.isProduction })
  const ineligible = /is not economically eligible in production/

  it('PASS 1: a WDK_USDT_EVM terminal escrow with CONFIRMED provider evidence (no wallet needed) is held - nothing written, provider never asked', async () => {
    mockFindTerminalWithoutTxReleaseId.mockResolvedValue([wdkEscrowFixture()])
    mockReconcileTerminalTransfer.mockResolvedValue({ outcome: 'CONFIRMED', txHash: '0xconfirmed' })

    const report = await reconcilePendingSettlements()

    expect(mockReconcileTerminalTransfer).not.toHaveBeenCalled()
    expect(mockUpdateReleaseResult).not.toHaveBeenCalled()
    expect(mockEscrowEventCreate).not.toHaveBeenCalled()
    expect(report.recovered).toEqual([])
    expect(report.requiresManualReview).toEqual([{ escrowId: 'escrow-1', reason: expect.stringMatching(ineligible) }])
  })

  it.each(['MOCK', 'WDK_USDT_EVM', 'LIGHTNING_HODL', 'SAFE_GUARD_EVM'])('PASS 2: a terminal %s escrow with missing completion effects is held - no obligation, no event', async (type) => {
    mockFindTerminalWithoutTxReleaseId.mockResolvedValue([])
    mockFindTerminalWithTxReleaseId.mockResolvedValue([multisigEscrowFixture({ id: 'escrow-x', type, txReleaseId: 'txid-x', status: 'COMPLETED' })])
    mockEscrowEventFindFirst.mockResolvedValue(null)
    mockPendingTxFindUnique.mockResolvedValue(null)

    const report = await reconcilePendingSettlements()

    expect(report.completionEffectsRecovered).toEqual([])
    expect(mockRecordObligation).not.toHaveBeenCalled()
    expect(mockEscrowEventCreate).not.toHaveBeenCalled()
    expect(report.requiresManualReview).toEqual([{ escrowId: 'escrow-x', reason: expect.stringMatching(ineligible) }])
  })

  it('MULTISIG, the one production-eligible rail, still converges in production (PASS 2 catch-up runs as before)', async () => {
    mockFindTerminalWithoutTxReleaseId.mockResolvedValue([])
    mockFindTerminalWithTxReleaseId.mockResolvedValue([multisigEscrowFixture({ txReleaseId: 'confirmed-txid' })])
    mockEscrowEventFindFirst.mockResolvedValue(null)
    mockPendingTxFindUnique.mockResolvedValue(null)

    const report = await reconcilePendingSettlements()

    expect(report.requiresManualReview).toEqual([])
    expect(report.completionEffectsRecovered).toEqual([{ escrowId: 'escrow-1', obligationSkipped: false }])
  })
})

// Missão 11 Fase 9.7 — the actual double-fire guard: emitEscrowTransition()
// itself (escrow-lifecycle.ts), exercised directly here rather than
// only indirectly through the reconciliation orchestration above, since
// it now protects EVERY caller in the codebase (releaseFunds()/
// refundFunds()/splitFunds()/submitTransactionSignature()/
// markPaymentSent()/openDispute() included), not just this module.
describe('emitEscrowTransition() — Missão 11 Fase 9.7, atomic per-(escrowId, toStatus) idempotency', () => {
  it('the first call for a given (escrowId, toStatus) creates the EscrowEvent row and fires eventBus.emit', async () => {
    const { emitEscrowTransition } = require('../src/modules/open-settlement/escrow-lifecycle')
    mockEscrowEventFindFirst.mockResolvedValue(null)

    const emitted = await emitEscrowTransition('escrow-x', 'trade-x', 'PAYMENT_PENDING', 'COMPLETED', 'seller-x', 'settlement.escrow.released', { txId: 'tx-x' })

    expect(emitted).toBe(true)
    expect(mockEscrowEventCreate).toHaveBeenCalledTimes(1)
    const { eventBus } = require('../src/common/events/event-bus')
    expect(eventBus.emit).toHaveBeenCalledTimes(1)
  })

  it('a second call for the IDENTICAL (escrowId, toStatus) — simulating a race between a live completion and a reconciliation catch-up — is a safe no-op: no second EscrowEvent row, no second eventBus.emit, the non-idempotent downstream cascade never double-fires', async () => {
    const { emitEscrowTransition } = require('../src/modules/open-settlement/escrow-lifecycle')
    // This time the existence check finds a row already there — the
    // exact signal a second, racing caller would see.
    mockEscrowEventFindFirst.mockResolvedValue({ id: 'evt-existing', escrowId: 'escrow-x', toStatus: 'COMPLETED' })

    const emitted = await emitEscrowTransition('escrow-x', 'trade-x', 'PAYMENT_PENDING', 'COMPLETED', 'seller-x', 'settlement.escrow.released', { txId: 'tx-x' })

    expect(emitted).toBe(false)
    expect(mockEscrowEventCreate).not.toHaveBeenCalled()
    const { eventBus } = require('../src/common/events/event-bus')
    expect(eventBus.emit).not.toHaveBeenCalled()
  })
})

// Gen-2 close by the node (closeRecordedGen2Spends, tests/gen2AutoClose.test.ts): what the rest of the tick does with the escrow it closed.
describe("Gen-2 escrow closed by the node", () => {
  const GEN2_ACTOR = 'system:gen2-close-reconciler' // GEN2_CLOSE_ACTOR (gen2-spend.service.ts, mocked in this file)
  const closedGen2 = () => multisigEscrowFixture({ type: 'MULTISIG_TAPROOT', status: 'COMPLETED', txReleaseId: 'c'.repeat(64) })

  it("on the next tick the completion-effects pass leaves it alone: no V1 effect, no new event, no correspondence", async () => {
    mockFindTerminalWithoutTxReleaseId.mockResolvedValue([])
    mockFindTerminalWithTxReleaseId.mockResolvedValue([closedGen2()])
    // The close wrote its COMPLETED transition in the same transaction as the move.
    mockEscrowEventFindFirst.mockResolvedValue({ id: 'evt-gen2', escrowId: 'escrow-1', toStatus: 'COMPLETED', triggeredBy: GEN2_ACTOR })

    const report = await reconcilePendingSettlements()

    expect(report.completionEffectsRecovered).toEqual([])
    expect(report.requiresManualReview).toEqual([])
    expect(report.failed).toEqual([])
    expect(mockRecordObligation).not.toHaveBeenCalled()
    expect(mockPendingTxFindUnique).not.toHaveBeenCalled() // the V1 round reconstruction is MULTISIG only
    expect(mockEscrowEventCreate).not.toHaveBeenCalled()
    const { eventBus } = require('../src/common/events/event-bus')
    expect(eventBus.emit).not.toHaveBeenCalled()
    // The correspondence catch-up sits inside the MULTISIG-only block: it is not even attempted for this type.
    expect(mockRecordLiveCorrespondenceIfApplicable).not.toHaveBeenCalled()
  })

  it("the node's own actor goes through the real transition record and publication, with no participant check", async () => {
    const { recordEscrowTransition, publishEscrowTransition } = require('../src/modules/open-settlement/escrow-lifecycle')
    mockEscrowEventFindFirst.mockResolvedValue(null)
    const tx = { escrowEvent: { findFirst: mockEscrowEventFindFirst, create: mockEscrowEventCreate }, eventProjectionClaim: { create: jest.fn().mockResolvedValue({}) } }

    const transitionId = await recordEscrowTransition(tx, 'escrow-g', 'PAYMENT_PENDING', 'COMPLETED', GEN2_ACTOR, 'settlement.escrow.released', { txId: 'tx-g' })
    await publishEscrowTransition('escrow-g', 'trade-g', 'PAYMENT_PENDING', 'COMPLETED', GEN2_ACTOR, 'settlement.escrow.released', { txId: 'tx-g' }, transitionId)

    expect(transitionId).toBe('transition-1')
    expect(mockEscrowEventCreate).toHaveBeenCalledWith(expect.objectContaining({ data: expect.objectContaining({ triggeredBy: GEN2_ACTOR, toStatus: 'COMPLETED' }) }))
    const { eventBus } = require('../src/common/events/event-bus')
    expect(eventBus.emit).toHaveBeenCalledWith('settlement.escrow.released', expect.objectContaining({ triggeredBy: GEN2_ACTOR, transitionId: 'transition-1' }), 'trade-g')
  })

  it("the transition's actor is a plain column: no foreign key to a participant", () => {
    const schema = require('fs').readFileSync(require('path').join(__dirname, '../prisma/schema.prisma'), 'utf8') as string
    const model = /model EscrowEvent \{([\s\S]*?)\n\}/.exec(schema)![1]
    expect(model).toMatch(/^\s*triggeredBy\s+String\s*$/m)
    expect(model).not.toMatch(/@relation\(fields: \[triggeredBy\]/)
  })
})

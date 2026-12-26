import { prisma } from '../../common/database'
import { NotFoundError, EscrowError, ForbiddenError, ValidationError, SettlementExecutedError, AppError } from '../../common/errors'
import { assertGen1CreationOpen } from './gen1-creation'
import { assertRailOpen } from '../../common/day0-closed-rails'
import { assertGen2CreationOpen, GEN2_RAIL } from './gen2-gate'
import { assertPairRolesClear } from './role-conflict'
import { assertFundingOpen } from '../../common/funding-gate'
import { assertTradeNotCancelled, hideCancelledAddress } from './unilateral-revocation'
import { EscrowType } from '../../common/types/trade'
import type { AssetType } from '../../common/types'
import type { CreateEscrowInput } from '@satsails/p2p-schemas'
import { config } from '../../config'
import { eventBus } from '../../common/events/event-bus'
import { translateLegacyAssetType } from '../../common/settlement-scope-legacy'
import { resolveSingleStructurallyCompatibleImplementation } from '../../common/execution-candidates'
import { assertValidCompressedPubkey } from './participant-pubkey'
import {
  EscrowRecord,
  SettlementProvider,
  NON_CUSTODIAL_PROVIDERS,
  SIGNATURE_COLLECTION_PROVIDERS,
  PUBKEY_HEX_PATTERN,
  recommendedEscrowType,
  getSettlementProvider,
  getCustodyModelForType,
} from './escrow-providers'
import {
  isPartyOrAgent,
  asTrustedActor,
  isSellerOrAssignedArbiter,
  loadEscrowWithAuthorization,
  loadParticipantPubkeys,
  claimEscrowTransition,
  revertEscrowStatus,
  settlementSucceededButLocalStepFailed,
  assertEscrowTransition,
  emitEscrowTransition,
  recordEscrowTransition,
  recordObservedDeposit,
  publishEscrowTransition,
  resolvePayoutAddress,
  checkFundMovementCapability,
  assertFundingNotUncertain,
  withEscrowFundingLock,
  VALID_TRANSITIONS,
} from './escrow-lifecycle'
import { wdkTransferAttemptRepository } from './wdk-transfer-attempt-repository'
import { Prisma } from '@prisma/client'
import type { WdkTransferOperationType } from '@prisma/client'
import { assertCircuitClosed, recordEscrowConflict } from './escrow-circuit-breaker'
import { DEPOSIT_RECORDING_TYPES, escrowFundingEvidenceService } from './escrow-funding-evidence.service'
import * as dualApproval from './escrow-dual-approval'
import * as pendingTx from './escrow-pending-tx'
import { childLogger } from '../../common/logger'

const log = childLogger('escrow-service')
// Sails Core Implementation Program M3 — structurally non-authoritative
// shadow observation only; see expiry-shadow.ts's own header. Retained
// ONLY on the disjoint, still-unmigrated refund branch below as pure
// diagnostic evidence — removed from the target slice now that Core is
// authoritative there (mission's own "M3 Shadow Migration, Option A":
// retaining a shadow comparison alongside a now-authoritative decision
// would read as a hidden second opinion, never actually gating anything
// but confusing to a future reader).
import { observeExpiryShadow } from './expiry-shadow'
// Sails Core Implementation Program M4 — the SOLE semantic authority for
// FUNDS_LOCKED -> EXPIRED eligibility; see expiry-authority.ts's own header.
import { evaluateExpiryAuthority } from './expiry-authority'
// M3.5's validated atomic commit path (State claim + durable
// SemanticTransitionRecord, one Postgres transaction) — see
// semantic-transition-record.ts's own header.
import { commitAuthoritativeEscrowTimelockExpiry } from './semantic-transition-record'
import { escrowRepository, type EscrowRepository } from './escrow-repository'
import { tradeRepository } from '../open-p2p/trade-repository'
import { lockPairForEffect } from '../open-p2p/commitment-pair.service'
import { PAYMENT_WINDOW_RAILS } from '../open-p2p/trade-commitment'
import { feeObligationService } from './fee-obligation.service'
import { escrowFeeSnapshotService } from './escrow-fee-snapshot.service'
import { parseBreakEven, assertPayoutTypeAllowed } from './fee-break-even'
import { networkFor, multisigProvider, type DepositsView } from './multisig.provider'
import { assertKnownCapabilityProfile, findCapabilityCommitBlocker } from './capability-profile'
import { payoutRecordsApply, payoutRecordsFor, payoutRecordsOptional, recordPayoutDestination, type SubmittedPayoutDestination } from './payout-destination-records'

/**
 * Sails OpenSettlement — Reference Implementation
 *
 * Owns: escrow state machine, SettlementProvider abstraction.
 * Does NOT own: Trade, User. This service must never write to those
 * tables directly — it only emits settlement.escrow.* events. The
 * modules that own Trade (OpenP2P) and User/reputation (OpenReputation)
 * subscribe to those events and update their own domain.
 *
 * This boundary was violated in the previous version of this file
 * (direct prisma.trade.update / prisma.user.update calls). Fixed here —
 * see /common/events/handlers.ts for the listeners that now do that work.
 *
 * ARCHITECTURE_AUDIT_REPORT.md §2's "escrow.service.ts — 1,257 linhas
 * (CRITICAL)" finding, closed 2026-08-08: this file used to also contain
 * the SettlementProvider registry, RFC-015 dual-approval, and the
 * client-signature-collection pending-transaction flow inline — 6 mixed
 * responsibilities in one 1,264-line file per that audit's own count.
 * Extracted into 4 focused modules (the audit's own recommendation #1,
 * "extrair em pelo menos 4 módulos focados: ciclo de vida, registry de
 * providers, dual-approval, transações pendentes"):
 *   - escrow-providers.ts    — SettlementProvider registry/dispatch
 *   - escrow-lifecycle.ts    — shared atomic-claim + authorization helpers
 *   - escrow-dual-approval.ts — RFC-015 two-person control
 *   - escrow-pending-tx.ts   — client-signature-collection flow
 * This file keeps the escrow lifecycle state machine itself (create/
 * lock/mark-paid/release/dispute/refund/split) plus the `EscrowService`
 * class and `escrowService` singleton every other module imports —
 * pure internal reorganization, zero behavior change, zero public-API
 * change. Every method on `EscrowService` below has the exact same
 * name/signature/behavior it always did; only the internal `this.x()`
 * calls that used to reach a private class method now call an imported
 * function instead (none of those methods ever touched instance state —
 * this class was always a stateless orchestrator, so the two are
 * behaviorally identical).
 */

export type { EscrowRecord, SettlementProvider }
export { recommendedEscrowType }
// Issue #229 R3 — exported alongside recommendedEscrowType above, same
// reason: a pure decision function (asset/explicitType in, EscrowType
// out or throws) with no side effects, worth letting tests exercise and
// structurally inspect directly rather than only through the much larger
// createEscrow() surface.
export { resolveEscrowType }

// Missão 10, Fase 6.10/6.11 — the wire shape getEscrow()/getEscrowByTrade()
// expose for `EscrowParticipantKey` rows: trimmed to exactly what a
// recovering wallet needs to compare its own re-derived key against the
// server's registration (SDK's verifyRecoveredKeyRegistration(), "Level
// 2"). Deliberately narrower than the raw Prisma row — drops `id`,
// `escrowId` (redundant, caller already has it), `createdAt` (not needed
// for this purpose) — and renames `pubkey` -> `publicKeyHex` to match the
// naming convention the SDK's derivation types already use throughout.
// Gated by the SAME authorization the whole GET route already enforces
// (isParty || isAssignedArbiter, settlement.routes.ts) — no new
// authorization logic, no new route, no reverse pubkey->escrow lookup
// (that capability remains explicitly out of scope, deferred to a future
// "Seed-only Recovery Discovery" mission).
// Missão 11 Fase 9.1 §10 — attaches this escrow type's own disclosed
// custodyModel (getCustodyModelForType()'s own header comment has the
// full reasoning). Same gating as mapParticipantKeysShape() above: no new
// authorization, no new route, just one more curated field on the
// existing authenticated GET response.
function mapCustodyModelShape(escrow: any): any {
  return { ...escrow, custodyModel: getCustodyModelForType(escrow.type) }
}

function mapParticipantKeysShape(escrow: any): any {
  if (!escrow.participantKeys) return escrow
  return {
    ...escrow,
    participantKeys: escrow.participantKeys.map((k: { participantId: string; role: string; pubkey: string }) => ({
      participantId: k.participantId,
      role: k.role,
      publicKeyHex: k.pubkey,
    })),
  }
}

// Missão 11 Fase 7.2 §L — narrow, curated projection of this escrow's
// frozen distribution-policy history. Replaces the raw `feeObligation`
// relation (which carries internal accounting fields this route must not
// expose — distributedInBatchId, recipientAddress, createdBy, a
// recipient's identityKey) with exactly the historical-verification
// surface required: one entry per CONFIRMED collection generation this
// escrow's FeeObligation has ever had (normally one; more than one only
// after a reorg + reconfirmation), each carrying the policy that was
// independently frozen for THAT generation — never "the current live
// policy," which cannot prove what governed a specific past generation
// after a policy rotation (the exact gap this phase's CTO correction
// identified). No general EntitlementLedgerEntry data (Decision D).
function mapDistributionPolicyFreezesShape(escrow: any): any {
  const { feeObligation, ...rest } = escrow
  if (!feeObligation) return rest
  const distributionPolicyFreezes = (feeObligation.evidence ?? []).map((ev: any) => ({
    confirmationEvidenceId: ev.id,
    confirmedAt: ev.recordedAt,
    distributionPolicyVersionId: ev.distributionPolicyVersionId,
    distributionPolicy: ev.distributionPolicyVersion
      ? {
          id: ev.distributionPolicyVersion.id,
          label: ev.distributionPolicyVersion.label,
          publishedAt: ev.distributionPolicyVersion.publishedAt,
          recipients: ev.distributionPolicyVersion.recipients.map((r: any) => ({
            recipientId: r.recipientId,
            class: r.recipient.class,
            label: r.recipient.label,
            weightPct: r.weightPct,
          })),
        }
      : null, // a real, permanent outcome (Fase 7.2 §C) — no DistributionPolicyVersion was PUBLISHED when this generation was confirmed
  }))
  return { ...rest, distributionPolicyFreezes }
}

// F5 (docs/TECHNICAL_DEBT_AUDIT.md #52) — the canonical escrow-creation
// structural contract, shared with the SDK
// (packages/sails-sdk/src/modules/settlement.ts) and the route's own
// zod validator (settlement.routes.ts's createEscrowSchema), both of
// which now import the SAME type/enum-value source instead of each
// redeclaring their own copy. See packages/sails-p2p-schemas/src/escrow.ts
// for the full rationale and scope.
export type { CreateEscrowInput }
/** What a create request may carry: the public input, plus the policy escrow type, asked for by name only (see resolveEscrowTypeCandidate). */
export type CreateEscrowRequest = Omit<CreateEscrowInput, 'type'> & { type?: CreateEscrowInput['type'] | 'MULTISIG_TAPROOT' }

// VERTICAL-SLICE-1 (2026-09-12), generalized by Mission 4 (2026-09-14,
// docs/ADAPTIVE_EXECUTION_CAPABILITY_ROUTING.md) — the point where
// ADR-002's canonical SettlementScope/Provider registries become
// authoritative in a real, running journey, not merely
// available-but-unused.
//
// Runs for every legacy asset `translateLegacyAssetType()` can map to a
// canonical scope (ADR-002 §11's 5 high-confidence mappings: BTC,
// USDT_ERC20, USDT_TRC20, USDT_LIQUID, LIQUID_BTC) — widened from
// VERTICAL-SLICE-1's original BTC-only gate now that
// `execution-candidates.ts` makes the same resolution scope-agnostic.
// Outcome-preserving for both previously-covered cases: BTC still
// resolves to MULTISIG, USDT_ERC20 still resolves to WDK_USDT_EVM —
// same result, single mechanism instead of two independent hardcoded
// maps (this file's own `RECOMMENDED_ESCROW_TYPE` and the SDK's
// separately-maintained copy in `packages/sails-sdk/src/modules/settlement.ts`
// stay as-is for now; only the SERVER's authoritative resolution is
// unified here — see the design doc's Backlog Delta for the SDK-side
// follow-up this does not itself close).
// `LN_BTC` and every other legacy asset (deliberately ambiguous or
// unmapped per ADR-002 §11) still fall through to the untouched
// `recommendedEscrowType()` below, exactly as before this change.
//
// Why this must run even when `type` is already supplied, not only when
// omitted: `packages/sails-sdk/src/modules/settlement.ts`'s own
// `SailsSettlementModule.create()` resolves `type` CLIENT-SIDE, via its
// own separately-hardcoded `RECOMMENDED_ESCROW_TYPE` map, before ever
// calling this server — the real Reference UI (`Trade.tsx` -> SDK
// `create()`) therefore always sends an explicit `type` for a mapped
// asset, and a resolution gated on `input.type` being *absent* would
// never actually execute for that traffic (a real architectural bypass,
// found during VERTICAL-SLICE-1's own discovery pass). Making the
// canonical registry authoritative here — validating whatever `type`
// arrives (client-supplied or defaulted) against the scope's own
// registered implementation — is what makes it genuinely part of the
// real journey instead of a parallel, never-exercised code path.
//
// The pre-existing, intentional `type: 'MOCK'` override escape hatch
// (tests/escrowProviderWiring.test.ts's "an explicitly passed type is
// never overridden" — used for fake/test escrows regardless of asset)
// is preserved unconditionally, checked first, before any canonical
// lookup — EXCEPT in production. Issue #229: RT-001 (config/index.ts)
// already refuses to boot in production unless MOCK_ESCROW=false, which
// only ever governed the *implicit default* used when a caller omits
// `type` entirely (the branch just below this one). It never touched
// this branch — an authenticated participant could always reach
// MockSettlementProvider in production simply by passing `type: 'MOCK'`
// explicitly, regardless of NODE_ENV or any feature flag, because this
// check runs unconditionally before config is even consulted. Gated
// here too, at the one place an escrow's type is decided before the row
// is ever persisted, via the SAME canonical policy function
// (assertDeploymentEligible(), escrow-providers.ts) getSettlementProvider()
// itself now also calls — not a second, independently-maintained check.
//
// Corrected/Implemented 2026-09-19 (Issue #229 R2, CTO corrective
// mission) — this comment previously claimed provider dispatch was
// deliberately left ungated to avoid undoing Fase 7.3.1's fix for
// legacy/pre-existing MOCK rows. That reasoning was incomplete: Fase
// 7.3.1's actual property ("provider resolution trusts an already-
// persisted type unconditionally") only needs to hold for REAL types
// (MULTISIG/LIGHTNING_HODL/SAFE_GUARD_EVM/WDK_USDT_EVM), which still do,
// completely unaffected. It was never required to hold for MOCK, whose
// provider fabricates settlement success rather than doing real
// economic work — a persisted MOCK row surviving into a production
// database out-of-band (a promoted staging DB, or one created before
// this gate existed) must not be able to reactivate fake economic
// execution merely by existing. getSettlementProvider() now enforces
// this at dispatch time too — see its own header comment.
//
// Corrected/Implemented 2026-09-19 (Issue #229 R3, CTO corrective
// mission) — R2 called assertDeploymentEligible() only from inside the
// `explicitType === 'MOCK'` branch, which meant this function's own
// generic-policy claim was only true for that one path: the implicit
// mockEscrow-default branch, the canonical-registry branch, and the
// legacy-fallback branch each returned their resolved type without ever
// passing through the eligibility check. Refactored so resolution and
// eligibility are two separate steps — resolveEscrowTypeCandidate()
// below returns WHATEVER type any branch resolves to, and this function
// asserts eligibility on that single result once, unconditionally,
// before returning it to createEscrow() for persistence. No branch
// needs its own check; a future #220 addition to
// PRODUCTION_INELIGIBLE_TYPES is covered automatically, from whichever
// branch produces that type.
//
// Corrected/Implemented 2026-09-19 (Issue #243, Beta correctness
// remediation) — the #220 audit found this function verified deployment
// ELIGIBILITY but never verified a SettlementProvider is actually
// REGISTERED for the resolved type. A schema-valid, deployment-eligible
// type with zero runtime implementation (LIQUID_COVENANT — representable
// in ESCROW_TYPE_VALUES, never blocked by assertDeploymentEligible since
// it isn't in PRODUCTION_INELIGIBLE_TYPES either) could reach
// createEscrow()'s persistence step, permanently binding a trade to an
// escrow no provider could ever execute — the failure only surfaced
// later, at first lockFunds()/releaseFunds() call. Three genuinely
// different questions were being conflated: protocol-representable
// (ESCROW_TYPE_VALUES) ≠ runtime-registered (PROVIDERS) ≠ deployment-
// eligible (PRODUCTION_INELIGIBLE_TYPES). The standalone
// assertDeploymentEligible() call is replaced by getSettlementProvider(),
// which already runs that exact check FIRST, unconditionally, before its
// own registration check — same ordering the mission's own required
// property describes (eligibility, then registration), now one call
// instead of two. Discarding the return value is deliberate: this call
// exists purely for its two structural checks, never for the instance
// itself (every PROVIDERS entry is an already-constructed singleton —
// no network access, no provider initialization, no economic method
// invoked). Reusing this exact function rather than a second `type in
// PROVIDERS` check means creation can never drift from the real
// dispatch-time truth — they are now literally the same lookup.
function resolveEscrowType(asset: AssetType, explicitType: EscrowType | undefined): EscrowType {
  assertRailOpen({ asset }) // Despacho 064
  const resolved = resolveEscrowTypeCandidate(asset, explicitType)
  assertGen1CreationOpen(resolved) // closed by code; no fallback to another type
  assertRailOpen({ escrowType: resolved }) // Despacho 064: also an explicit LIGHTNING_HODL for a scope-less asset
  getSettlementProvider(resolved)
  return resolved
}

function resolveEscrowTypeCandidate(asset: AssetType, explicitType: EscrowType | undefined): EscrowType {
  if (explicitType === 'MOCK') return 'MOCK'
  // Gen-2 only when asked for by name and creation is open; otherwise refused, never swapped for the legacy type.
  if (explicitType === 'MULTISIG_TAPROOT') {
    assertGen2CreationOpen()
    if (translateLegacyAssetType(asset)?.asset !== 'BTC') throw new EscrowError(`A MULTISIG_TAPROOT escrow holds BTC, not ${asset}.`)
    return explicitType
  }
  if (!explicitType && config.features.mockEscrow) return 'MOCK'

  const scope = translateLegacyAssetType(asset)
  if (scope) {
    const resolution = resolveSingleStructurallyCompatibleImplementation(scope.asset, scope.rail)
    if ('error' in resolution) {
      throw new EscrowError(`Cannot create a ${asset} escrow: ${resolution.error}`)
    }
    if (explicitType && explicitType !== resolution.implementation) {
      throw new EscrowError(
        `type '${explicitType}' does not match '${resolution.implementation}', the canonical settlement implementation registered for {${scope.asset}, ${scope.rail}} — refusing to create a semantically inconsistent ${asset} escrow.`
      )
    }
    return resolution.implementation
  }

  return explicitType ?? recommendedEscrowType(asset)
}

/**
 * D7 (#341, Gatekeeper 6675288389) - the provider failed, but an error is never proof that nothing was sent. The
 * claim is undone only when no outbound WDK transfer of this escrow may have reached the network: read under the
 * escrow funding lock, in the same transaction that reverts. Otherwise, or when that cannot be established, the
 * claim stays and SettlementExecutedError keeps the ruling that authorized it (dispute.service.ts applyRuling()),
 * so the escrow is never reopened for another disposition; reconciliation converges it from the attempt ledger.
 *
 * D8 (Gatekeeper 6685390103) - only an attempt of THIS disposition (`ownOperations`) keeps the claim. A potentially-sent
 * attempt of another disposition predates this call (an escrow reopened by the old rollback): ensureAttempt() refused
 * to start this one, so it sent nothing, and its claim and ruling are undone instead of being recorded as a settlement
 * that never happened. Attempts are only created by the owner of the escrow's terminal claim (a single-owner CAS), so
 * no other attempt can appear between ensureAttempt()'s check and this read.
 *
 * D9 (Gatekeeper 6687229129) - `rollback` is the caller's own undo of what authorized this claim (applyRuling()'s
 * ruling). It commits in the SAME transaction as the claim's revert, so a crash can never leave the escrow reopened
 * under a still-RESOLVED ruling. Its lock is taken first, the order applyRuling() itself uses (economic-disposition,
 * then escrow).
 */
export interface ClaimRollback { lockKey: string; revert: (tx: Prisma.TransactionClient) => Promise<unknown> }

async function revertClaimUnlessPotentiallySent(escrowId: string, claimedStatus: string, fromStatus: string, ownOperations: WdkTransferOperationType[], err: unknown, rollback?: ClaimRollback): Promise<never> {
  const reason = err instanceof Error ? err.message : String(err)
  let sent: Awaited<ReturnType<typeof wdkTransferAttemptRepository.findPotentiallySent>>
  try {
    sent = await prisma.$transaction(async (tx) => {
      if (rollback) await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${rollback.lockKey})::bigint)`
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${escrowId})::bigint)` // withEscrowFundingLock()'s lock
      const attempt = await wdkTransferAttemptRepository.findPotentiallySent(escrowId, ownOperations, tx)
      if (!attempt) {
        await tx.escrow.updateMany({ where: { id: escrowId, status: claimedStatus as any }, data: { status: fromStatus as any } })
        await rollback?.revert(tx)
      }
      return attempt
    })
  } catch (guardErr) {
    throw new SettlementExecutedError(`Escrow ${escrowId}: the provider failed (${reason}) and non-submission could not be established (${guardErr instanceof Error ? guardErr.message : String(guardErr)}) - the ${claimedStatus} claim is kept`)
  }
  if (sent) {
    throw new SettlementExecutedError(`Escrow ${escrowId}: the provider failed (${reason}), but WDK ${sent.operationType} attempt ${sent.id} is ${sent.status} - funds may have moved, so the ${claimedStatus} claim and its authorization are kept for reconciliation`)
  }
  throw err
}

// Hex case does not make two keys different.
const samePubkey = (a: string, b: string) => a.toLowerCase() === b.toLowerCase()

// The keys of a deposit script (buyer, seller, arbiter) must be pairwise different.
function assertDistinctKey(others: Array<{ pubkey: string }>, pubkey: string): void {
  if (others.some((k) => samePubkey(k.pubkey, pubkey))) {
    throw new EscrowError('each participant of an escrow must use a different public key')
  }
}

export class EscrowService {
  constructor(private readonly repo: EscrowRepository = escrowRepository) {}

  // RFC-021 D9 — exposed so dispute.service.ts's applyRuling() can route a
  // ruling to the right fund-movement mechanism. Bug found while building
  // SPLIT (2026-08-02): applyRuling() previously called releaseFunds()/
  // refundFunds() unconditionally for every escrow type, but those throw
  // "not directly callable" for MULTISIG/LIGHTNING_HODL/SAFE_GUARD_EVM
  // (client-held keys — see each provider's own releaseFunds() stub) —
  // meaning a disputed RELEASE/REFUND on those three escrow types could
  // never actually resolve through resolveDispute() at all; the dispute
  // row's RESOLVED status got written then immediately reverted by
  // applyRuling()'s own catch block. Never caught before because no test
  // exercised resolveDispute() against a non-MOCK/WDK escrow. Fixed here,
  // for all three rulings uniformly, not just SPLIT: a signature-collection
  // type now routes through initiateRelease()/initiateRefund()/
  // initiateSplit() instead, which is consistent with how the *cooperative*
  // (non-disputed) path already works for these types — funds finish
  // moving once the winning party submits their own signature, not
  // synchronously inside resolveDispute() itself.
  isSignatureCollectionType(type: string): boolean {
    return type in SIGNATURE_COLLECTION_PROVIDERS
  }

  // Shared by releaseFunds()/refundFunds() below — both are legitimately
  // triggered by either the seller (the normal path) or the arbiter
  // assigned to an open dispute on this trade (dispute.service.ts's
  // resolveDispute(), which validates the arbiter match itself *before*
  // calling into this class — this is a second, defense-in-depth check,
  // not the only one). Thin delegate to escrow-lifecycle.ts's free
  // function — kept as a public method here since it's the documented
  // call surface other modules already reach for.
  async isSellerOrAssignedArbiter(tradeId: string, sellerId: string, triggeredBy: string): Promise<boolean> {
    return isSellerOrAssignedArbiter(tradeId, sellerId, triggeredBy)
  }

  // SECURITY_AUDIT_REPORT.md §9 ("Escrow Bypass"), closed 2026-08-08 — this
  // method had NO membership check at all: any authenticated participant
  // could create an escrow against ANY trade, not just their own. Beyond
  // exposing the trade to attacker-chosen `type`/`lockedAmount`/`asset`
  // values, it was a real griefing vector — `trade.escrowId` being set
  // permanently blocks the real parties' own createEscrow() call below
  // (`EscrowError('Trade already has an escrow')`), so a stranger could
  // brick any trade they could merely guess the id of. `participantId`
  // required now — same "buyer or seller of the trade" bar every other
  // trade-mutating method in this file already enforces (see e.g.
  // submitParticipantKey()'s identical check a few lines below).
  async createEscrow(input: CreateEscrowRequest, participantId: string) {
    assertFundingOpen('create escrow')
    // Reads Trade only to validate existence — this is a read, not a write,
    // so it does not violate the module boundary (OpenSettlement may read
    // cross-module state; it must never WRITE to another module's tables).
    const trade = await tradeRepository.findById(input.tradeId)
    if (!trade) throw new NotFoundError('Trade', input.tradeId)
    if (participantId !== trade.buyerId && participantId !== trade.sellerId) {
      throw new ForbiddenError(`${participantId} is not a counterparty (buyer or seller) of trade ${trade.id}`)
    }
    if (trade.escrowId) throw new EscrowError('Trade already has an escrow')

    // Without a type, a BTC escrow takes the rail of the trade's own committed (signed) pair, verbatim: a Gen-1 rail
    // stays Gen-1 (and is refused while Gen-1 creation is closed), never converted to another type. Other assets, and a
    // pair on MOCK, keep the resolution they had before. The pair's readiness and the rail match are checked again under
    // the pair lock below.
    const requestedType = input.type ?? (config.features.mockEscrow ? undefined : await committedRailOf(trade.tradeIntentId, input.asset))
    const type = resolveEscrowType(input.asset, requestedType)

    // Missão 11 Fase 4.1 §4 — computed BEFORE the escrow row exists and
    // folded into the SAME insert below, not a separate best-effort update
    // afterward (Fase 4's earlier, now-superseded design). This is what
    // makes the whole operation fail-closed by construction: if a
    // PUBLISHED policy exists for this rail, Fmax/R already depend on it,
    // so a failure computing or persisting the snapshot must fail escrow
    // creation itself — there is no separate persistence step left to
    // fail independently, and therefore no way for a fee-aware escrow to
    // silently end up downgraded to a legacy (feePolicyVersionId=NULL)
    // one because of a DB hiccup. Deliberately UNGUARDED (no try/catch):
    // a no-op (null) only when no PUBLISHED FeePolicyVersion exists for
    // this rail — which is every rail today (Fase 4's own scope boundary)
    // — so this has zero effect on any real deployment right now; any
    // OTHER failure here (a real active policy, but the lookup itself
    // errors) must propagate and fail this call, per CTO decision.
    // The fee snapshot is computed below, inside the transaction and under the pair lock, from the committed fee policy.

    // MULTISIG/LIGHTNING_HODL's buyer/seller keys are now client-held
    // (each provider's own header comment) — the deposit address
    // genuinely cannot be derived yet at creation time, only once both
    // parties have submitted their pubkey via submitParticipantKey()
    // below. Escrow.multisigAddr stays null until then.
    // F4 / invariant 3b, A1 (CTO Despacho 021): the new escrow is bound to the COMMITTED commitment pair of the trade's OWN Intent
    // (trades.tradeIntentId is the anchor), created in the same transaction that takes the pair lock FIRST (lock order: pair before
    // anything else, F4_AUDITORIA_ORDEM_DE_LOCKS). Every type but MOCK refuses without a ready pair; MOCK (exempt only where the database
    // has its deployment_mode row) takes the pair when there is one and otherwise leaves the decision to the database trigger.
    assertEscrowMatchesTrade(input, trade)
    if (type === GEN2_RAIL) {
      // The trade enters the Gen-2 rail here: its amount must clear the node's floor at the current fee estimate
      // (gen2-floor.ts, loaded only for this rail). Checked again before the deposit address is issued.
      const { assertGen2AmountViable } = require('./gen2-floor') // eslint-disable-line @typescript-eslint/no-var-requires
      const { btcDecimalToSats } = require('./btc-amount') // eslint-disable-line @typescript-eslint/no-var-requires
      await assertGen2AmountViable(btcDecimalToSats(input.lockedAmount), 'GEN2_FEE_TOO_HIGH_FOR_AMOUNT')
    }

    const escrow = await prisma.$transaction(async (tx) => {
      let commitmentPairId: string | undefined
      let pairFeePolicyId: string | null = null
      if (trade.tradeIntentId) {
        const { row, readiness } = await lockPairForEffect(tx, { anchorRef: trade.tradeIntentId })
        if (row) assertEscrowMatchesCommitment(input, type, row) // under the pair's FOR UPDATE lock
        if (readiness.ok && row) { commitmentPairId = row.id; pairFeePolicyId = row.feePolicyVersionId }
        else if (type !== 'MOCK') throw new EscrowError(`escrow refused: the trade has no executable commitment pair (${readiness.ok ? 'E25_COMMITMENT_MISSING' : readiness.code})`)
      } else if (type !== 'MOCK') {
        throw new EscrowError('escrow refused: the trade has no commitment anchor (E25_COMMITMENT_MISSING)')
      }
      if (type === GEN2_RAIL) await assertPairRolesClear(commitmentPairId, trade, tx) // the pair may be older than this rule
      const feeSnapshot = await escrowFeeSnapshotService.computeCommittedSnapshotFields(type, input.lockedAmount, commitmentPairId ? pairFeePolicyId : null, tx)
      await assertCommittedPayoutTypes(tx, feeSnapshot?.feePolicyVersionId ?? null, [trade.buyerId, trade.sellerId], input.asset)
      return this.repo.create({
        tradeId: input.tradeId,
        type,
        lockedAmount: input.lockedAmount,
        asset: input.asset,
        network: input.network,
        // The node's configured period, never the caller's: a client-supplied value is accepted by the schema but ignored.
        timelockHours: config.trade.defaultTimelockHours,
        ...(commitmentPairId ? { commitmentPairId } : {}),
        ...(type === 'MULTISIG' && payoutRecordsOptional() ? { payoutRecordsRequired: false } : {}),
        ...(feeSnapshot ? { feeSnapshot } : {}),
      }, tx)
    })

    await eventBus.emit('settlement.escrow.created', {
      escrowId: escrow.id,
      tradeId: escrow.tradeId,
      type: escrow.type,
      lockedAmount: escrow.lockedAmount.toString(),   // RFC-009 — Decimal -> decimal string at the event boundary
      asset: escrow.asset,
    }, escrow.tradeId)   // correlationId = tradeId (RFC-010)

    return escrow
  }

  // The client-held-keys write path (2026-07-27) — buyer/seller each call
  // this once, from their own client, submitting only their public key
  // (their private key never leaves the browser; see multisig.provider.ts's
  // and lightning-hodl.provider.ts's own header comments for the full
  // custody-model disclosure). Idempotent per role: a party resubmitting
  // overwrites their own row (upsert), same shape as approveRelease()
  // above. Once both buyer and seller rows exist, derives and persists
  // the real deposit address — this is the only place that now happens,
  // replacing createEscrow()'s old immediate-population branch.
  async submitParticipantKey(escrowId: string, participantId: string, pubkey: string, capabilityProfile?: string, payoutDestination?: SubmittedPayoutDestination) {
    assertFundingOpen('deposit address')
    const escrow = await this.repo.findById(escrowId)
    if (!escrow) throw new NotFoundError('Escrow', escrowId)

    const provider = NON_CUSTODIAL_PROVIDERS[escrow.type]
    if (!provider) {
      throw new EscrowError(`Escrow type '${escrow.type}' does not use client-submitted keys — nothing to submit`)
    }

    const trade = await tradeRepository.findById(escrow.tradeId)
    if (!trade) throw new NotFoundError('Trade', escrow.tradeId)

    let role: 'buyer' | 'seller'
    if (participantId === trade.buyerId) role = 'buyer'
    else if (participantId === trade.sellerId) role = 'seller'
    else throw new ForbiddenError(`${participantId} is not a counterparty (buyer or seller) of trade ${trade.id}`)

    if (!PUBKEY_HEX_PATTERN.test(pubkey)) {
      throw new EscrowError('pubkey must be a 33-byte compressed secp256k1 public key, hex-encoded (66 hex characters, starting with 02 or 03)')
    }
    assertValidCompressedPubkey(pubkey, role)

    // Missão 11 Fase 9.1 §4/§5 — a garbage/unrecognized declaration is
    // rejected immediately, independent of escrow type (see
    // capability-profile.ts's own header comment for the full design and
    // the backward-compatibility decision an omitted declaration gets).
    assertKnownCapabilityProfile(capabilityProfile)

    // The key set that derives the deposit address and the address itself are one commitment. Everything that reads or
    // writes them runs under the escrow lock; the derivation runs outside it, because a provider may need the network.
    const submitted = { participantId, pubkey, capabilityProfile: capabilityProfile ?? null }
    const first = await withEscrowFundingLock(escrowId, async (tx) => {
      await assertTradeNotCancelled(tx, escrow.tradeId)
      const { multisigAddr } = await tx.escrow.findUniqueOrThrow({ where: { id: escrowId }, select: { multisigAddr: true } })
      const keys = await tx.escrowParticipantKey.findMany({ where: { escrowId } })
      const own = keys.find((k) => k.role === role)
      if (multisigAddr) {
        // Once the address exists nothing in the key set changes: an identical resubmission writes nothing.
        if (!own || own.participantId !== participantId || !samePubkey(own.pubkey, pubkey) || (own.capabilityProfile ?? null) !== submitted.capabilityProfile) {
          throw new EscrowError(`Escrow ${escrowId} already has a deposit address: its participant keys can no longer change`)
        }
        return { multisigAddr, keys }
      }
      assertDistinctKey(keys.filter((k) => k.role !== role), pubkey)
      // Refused before it is stored. The check on the derived address stays: the arbitrator configuration can change in between.
      const arbiterKey = config.features.mockEscrow ? undefined : provider.defaultArbiterPubkeyHex?.()
      if (arbiterKey) assertDistinctKey([{ pubkey: arbiterKey }], pubkey)
      // A new MULTISIG escrow takes the party's signed payout destination with its key, in this transaction.
      if (payoutRecordsApply(escrow)) await recordPayoutDestination(tx, escrow, role, pubkey, payoutDestination)
      const row = await tx.escrowParticipantKey.upsert({
        where: { escrowId_role: { escrowId, role } },
        update: submitted,
        create: { escrowId, role, ...submitted },
      })
      return { multisigAddr, keys: [...keys.filter((k) => k.role !== role), row] }
    })

    const buyerKey = first.keys.find((k) => k.role === 'buyer')
    const sellerKey = first.keys.find((k) => k.role === 'seller')

    let updatedEscrow = first.multisigAddr ? { ...escrow, multisigAddr: first.multisigAddr } : escrow
    if (buyerKey && sellerKey && !first.multisigAddr && !config.features.mockEscrow) {
      // Missão 11 Fase 9.1 §4, fail-closed per Fase 9.1.1 CTO decision —
      // "a trade must not commit to [this escrow type] unless every
      // required participant has a compatible profile," checked right
      // here, immediately before the deposit address (the actual commit
      // point) is derived and persisted. An OMITTED declaration now
      // blocks exactly like an incompatible one — "unknown capability =
      // unsupported" applies to silence too, no exception for either
      // role or for who `participantId` happens to be.
      const blocker = findCapabilityCommitBlocker(
        escrow.type as EscrowType, buyerKey.capabilityProfile, sellerKey.capabilityProfile
      )
      if (blocker) {
        const detail = blocker.reason === 'missing'
          ? 'declared no capability profile at all'
          : `declared an incompatible capability profile ('${blocker.declared}')`
        throw new EscrowError(
          `Cannot commit escrow ${escrowId} to type '${escrow.type}': the ${blocker.role} ${detail} — ` +
          `every participant must declare a compatible capability profile before this escrow type can commit.`,
          'INELIGIBLE' // CROSS-LAYER-SEMANTIC-CORRECTIVE-1 (item 39) — a real maturity/capability-profile mismatch, not a technical, policy, or config gap
        )
      }

      const { address, arbiterPubkeyHex, arbiterId } = await provider.getDepositAddress(trade.id, buyerKey.pubkey, sellerKey.pubkey)

      const committed = await withEscrowFundingLock(escrowId, async (tx) => {
        const { multisigAddr } = await tx.escrow.findUniqueOrThrow({ where: { id: escrowId }, select: { multisigAddr: true } })
        if (multisigAddr) return null
        await assertTradeNotCancelled(tx, escrow.tradeId) // a cancel takes this same lock: the address is never created after it
        const current = await tx.escrowParticipantKey.findMany({ where: { escrowId } })
        // A key replaced while the address was being derived: this address is stale. The call that replaced it derives its own.
        const unchanged = [buyerKey, sellerKey].every((used) => current.some((k) =>
          k.role === used.role && samePubkey(k.pubkey, used.pubkey) && k.capabilityProfile === used.capabilityProfile))
        if (!unchanged) return null
        // No deposit address before both current keys have their signed payout destination, neither paying the address.
        if (payoutRecordsApply(escrow)) await payoutRecordsFor(tx, escrowId, { buyer: buyerKey.pubkey, seller: sellerKey.pubkey }, address)

        // Missão 11 Fase 5.2 §2/§3 — persist the escrow-specific, immutable
        // arbiter public-key commitment, using the EXACT bytes
        // getDepositAddress() just used to build the script (never a second,
        // independent derivation). Only MULTISIG populates arbiterPubkeyHex/
        // arbiterId today (LIGHTNING_HODL/SAFE_GUARD_EVM leave them
        // undefined — a disclosed, out-of-scope analogous gap, not fixed
        // this phase). create() (not upsert) — this row is write-once; the DB
        // trigger (escrow_participant_keys_arbiter_immutability_guard) is the
        // defense-in-depth backstop. Written BEFORE the address, in the same
        // transaction.
        if (arbiterPubkeyHex && arbiterId) {
          assertDistinctKey([buyerKey, sellerKey], arbiterPubkeyHex)
          // The arbiter comes from today's configuration, which can change after the terms were signed.
          await assertPairRolesClear(escrow.commitmentPairId, trade, tx, arbiterId)
          await tx.escrowParticipantKey.create({
            data: { escrowId, role: 'arbiter', participantId: arbiterId, pubkey: arbiterPubkeyHex },
          })
        }
        // One MULTISIG address per escrow: two escrows with the same participant keys (and arbiter) would share one
        // P2WSH address, and no UTXO there could be attributed to either of them. First commit wins; the partial unique
        // index escrows_client_key_addr_key settles a race. Throwing here rolls back the arbiter row too; the submitted
        // keys stay recorded and a fresh key retries the commit.
        try {
          return await this.repo.updateMultisigAddr(escrowId, address, tx)
        } catch (err: any) {
          if (err?.code === 'P2002') {
            throw new AppError(
              `MULTISIG address ${address} is already committed to another escrow: these participant keys were used before. ` +
              'Submit a fresh key for this escrow (one key per escrow).',
              409, 'MULTISIG_ADDRESS_ALREADY_COMMITTED'
            )
          }
          throw err
        }
      })
      if (committed) updatedEscrow = committed
    }

    return { escrow: updatedEscrow, buyerKeySubmitted: !!buyerKey, sellerKeySubmitted: !!sellerKey }
  }

  /** `outpoint`: the output the seller chooses. Of the exact amount, it funds the escrow; of another amount, only once the trade is cancelled, to be refunded. */
  async lockFunds(escrowId: string, triggeredBy: string, outpoint?: { txid: string; vout: number }) {
    const escrow = await this.repo.findById(escrowId)
    if (!escrow) throw new NotFoundError('Escrow', escrowId)
    // A custodial lock moves the funds itself; a non-custodial or deposit-recording lock only records a deposit already sent.
    if (!NON_CUSTODIAL_PROVIDERS[escrow.type] && !DEPOSIT_RECORDING_TYPES.has(escrow.type)) assertFundingOpen('custodial lock')
    assertEscrowTransition(escrow.status, 'FUNDS_LOCKED')

    // Locking collateral is the seller's own action — see isPartyOrAgent()'s
    // doc comment (escrow-lifecycle.ts) for why an IDOR check was missing here.
    const trade = await tradeRepository.findById(escrow.tradeId)
    if (!trade) throw new NotFoundError('Trade', escrow.tradeId)
    if (!isPartyOrAgent(asTrustedActor(triggeredBy), trade.sellerId)) {
      throw new ForbiddenError(`${triggeredBy} is not the seller of trade ${trade.id} — only the seller may lock escrow funds`)
    }

    if (outpoint && !DEPOSIT_RECORDING_TYPES.has(escrow.type)) throw new ValidationError(`Escrow type '${escrow.type}' takes no deposit output (txid:vout)`)

    // MULTISIG/LIGHTNING_HODL need the client-submitted pubkeys
    // (EscrowParticipantKey) to re-derive the same script lockFunds()
    // verifies against — every other provider ignores these extra
    // fields, same "optional, only two providers care" shape as
    // buyerId/sellerId below.
    const lockAtProvider = async () => {
      const { buyerPubkey, sellerPubkey, arbiterPubkey } = NON_CUSTODIAL_PROVIDERS[escrow.type]
        ? await loadParticipantPubkeys(escrowId)
        : { buyerPubkey: undefined, sellerPubkey: undefined, arbiterPubkey: undefined }
      const record = { ...escrow, buyerId: trade.buyerId, sellerId: trade.sellerId, buyerPubkey, sellerPubkey, arbiterPubkey } as unknown as EscrowRecord
      const provider = getSettlementProvider(escrow.type)
      return outpoint ? provider.lockFunds(record, outpoint, trade.status === 'CANCELLED') : provider.lockFunds(record)
    }

    // Reading the chain moves nothing, so nothing is claimed before it: an interrupted read leaves the escrow as it was.
    if (DEPOSIT_RECORDING_TYPES.has(escrow.type)) return recordObservedDeposit(escrowId, await lockAtProvider(), triggeredBy)

    // ─── Robustness-audit fix (2026-07-20): claim the transition
    // atomically BEFORE calling the external provider, not after. The
    // old code read `escrow.status`, checked it in memory
    // (assertEscrowTransition above), then called the real, side-effecting
    // provider — two concurrent lockFunds() calls for the same escrow
    // (double-click, a retried request after a timeout) would both pass
    // that in-memory check before either write landed, so both would go
    // on to call provider.lockFunds(). For WDK_USDT_EVM that means two
    // real on-chain calls for one escrow. The shared claimEscrowTransition
    // helper makes Postgres itself the arbiter: only the request whose
    // WHERE still matches the row's *current* status affects a row —
    // the loser gets `count: 0` and is rejected before ever touching the
    // provider, not after. ────────────────────────────────────────────
    // The cancelled-trade check and the claim share the lock a cancel takes: one of the two happens, never both.
    await withEscrowFundingLock(escrowId, async (tx) => {
      await assertTradeNotCancelled(tx, escrow.tradeId)
      await claimEscrowTransition(escrowId, escrow.status, 'FUNDS_LOCKED', tx)
    })

    try {
      const result = await lockAtProvider()

      // A client-key escrow's address is written once: a lock that reports another address records nothing (the claim
      // is reverted below). A MULTISIG lock with no recorded address is already refused by the provider; for the other
      // non-custodial rails the database rule on the address is the guard.
      if (NON_CUSTODIAL_PROVIDERS[escrow.type] && escrow.multisigAddr && result.address !== escrow.multisigAddr) {
        log.error({ msg: 'lock reported a deposit address different from the recorded one - claim reverted, nothing recorded', escrowId, type: escrow.type })
        throw new AppError(`Escrow ${escrowId}: the lock reported a deposit address different from the recorded one - nothing recorded`, 409, 'ESCROW_ADDRESS_MISMATCH')
      }

      const now = new Date()
      const expiresAt = new Date(now.getTime() + escrow.timelockHours * 3600 * 1000)

      // Missão 10 — result.vout is only populated by providers with a
      // real Bitcoin-style outpoint (MULTISIG today); every other
      // provider's lockFunds() return has no `vout`, so this stays null
      // for them — exactly the "no outpoint concept" case
      // txLockVout's own schema comment documents.
      //
      // Missão 11 Fase 4 §C — result.fundedAmount is only populated by a
      // provider that observed a real external funding value for a
      // policy-aware escrow (MULTISIG). Purely observational, per
      // Escrow.fundedAmount's own schema comment — never persisted for a
      // legacy escrow or a provider that doesn't report it.
      const updated = await this.repo.updateLockResult(escrowId, {
        txLockId: result.txId, txLockVout: result.vout ?? null, multisigAddr: result.address, lockedAt: now, expiresAt,
        // The provider reports sats; the column (and the SDK/UI reading it) is BTC.
        ...(result.fundedAmount !== undefined ? { fundedAmount: new Prisma.Decimal(result.fundedAmount).div(1e8) } : {}),
      })

      // NOTE: previously this method also called prisma.trade.update(...) to set
      // Trade.status = 'ACTIVE'. That write belonged to OpenP2P, not here. The
      // OpenP2P trade handler now does this in reaction to the event below.
      await emitEscrowTransition(escrowId, escrow.tradeId, 'CREATED', 'FUNDS_LOCKED', triggeredBy, 'settlement.escrow.locked', {
        txId: result.txId,
      })

      return updated
    } catch (err) {
      // Revert the claim — an escrow left claiming FUNDS_LOCKED with no
      // real lock behind it (the provider call failed) would otherwise
      // block every future lockFunds() attempt via assertEscrowTransition,
      // with no way to retry. Same revert-on-failure idiom
      // dispute.service.ts's resolveDispute() already established.
      await revertEscrowStatus(escrowId, 'FUNDS_LOCKED', escrow.status)
      throw err
    }
  }

  async markPaymentSent(escrowId: string, triggeredBy: string) {
    const escrow = await this.repo.findById(escrowId)
    if (!escrow) throw new NotFoundError('Escrow', escrowId)
    assertEscrowTransition(escrow.status, 'PAYMENT_PENDING')

    // Missão 11 Fase 9.1 §2 — the single most direct case this closure
    // exists for: a buyer claiming they've sent real-world fiat based on
    // funding evidence a background reorg sweep has already invalidated.
    await assertFundingNotUncertain(escrowId, escrow.type)

    // Claiming fiat was sent is the buyer's own claim — see isPartyOrAgent()'s doc comment.
    const trade = await tradeRepository.findById(escrow.tradeId)
    if (!trade) throw new NotFoundError('Trade', escrow.tradeId)
    if (!isPartyOrAgent(asTrustedActor(triggeredBy), trade.buyerId)) {
      throw new ForbiddenError(`${triggeredBy} is not the buyer of trade ${trade.id} — only the buyer may confirm payment sent`)
    }

    // No external provider call here, but still atomic (robustness audit,
    // 2026-07-20) — a double-click could otherwise write the same
    // transition twice, emitting settlement.escrow.payment_pending
    // twice for one real event. NOTE: this is a pre-existing,
    // undeduplicated duplicate of escrow-lifecycle.ts's
    // claimEscrowTransition() — it deliberately does NOT go through that
    // helper because that one also gates on VALID_TRANSITIONS, a check
    // this call site has never had; preserved as-is, not merged, to avoid
    // a silent behavior change in fund-adjacent code.
    //
    // Missão 11 Fase 9.3 — the AUTHORITATIVE funding-uncertainty re-check
    // (the early assertFundingNotUncertain() above is only a cheap
    // fail-fast) and the transition claim now run inside the same
    // withEscrowFundingLock() transaction, closing the window where a
    // concurrent reorg-sweep tick could invalidate the evidence between
    // the earlier check and this write. See escrow-lifecycle.ts's own
    // header comment on withEscrowFundingLock() for why this specific
    // mechanism closes the race.
    const claimedCount = await withEscrowFundingLock(escrowId, async (tx) => {
      const now = await tx.trade.findUnique({ where: { id: escrow.tradeId }, select: { status: true } })
      if (now?.status === 'CANCELLED') {
        throw new AppError(`Trade ${escrow.tradeId} is cancelled: do not pay outside the escrow, and the payment cannot be marked as sent. Open a dispute if you already paid.`, 409, 'TRADE_CANCELLED')
      }
      const uncertain = await escrowFundingEvidenceService.isFundingUnproven(escrow, tx)
      if (uncertain) {
        throw new EscrowError(
          `Escrow ${escrowId}'s funding evidence became uncertain (reorg or replacement detected) while this request was in flight — refusing to record payment confirmation. Refunding, raising a dispute, or waiting for reconfirmation remain available.`
        )
      }
      // A Gen-2 escrow whose complete spend is already recorded cannot change course: PAYMENT_PENDING could not take its refund.
      if (escrow.type === 'MULTISIG_TAPROOT' && (await tx.gen2SpendBroadcast.findUnique({ where: { escrowId }, select: { id: true } }))) {
        // Its own code: the screen maps it by code to "being sent", never to "sent" (prazos v6 §2.4 item 4).
        throw new AppError(`Escrow ${escrowId} already has a complete spend recorded: payment can no longer be confirmed.`, 409, 'GEN2_SPEND_RECORDED')
      }
      // A Gen-2 payment is marked only once both parties authorized a payout address for THIS funded outpoint, so both
      // spend paths can be signed before the payment outside the escrow. Only this transition; disputes stay open.
      if (escrow.type === 'MULTISIG_TAPROOT') {
        const authorized = escrow.txLockId && escrow.txLockVout !== null && escrow.txLockVout !== undefined
          ? await tx.gen2DestinationAuthorization.findMany({ where: { escrowId, role: { in: ['BUYER', 'SELLER'] }, fundingTxid: escrow.txLockId, fundingVout: escrow.txLockVout }, select: { role: true } })
          : []
        if (!['BUYER', 'SELLER'].every((role) => authorized.some((a) => a.role === role))) {
          throw new AppError('Both parties must authorize a payout address for the funded deposit before the payment is marked as sent.', 409, 'GEN2_PAYOUT_ADDRESSES_REQUIRED')
        }
        // A buyer who signed the cooperative refund of THIS funded outpoint cannot then mark the payment: that signature stays
        // valid on the network while the deposit is unspent. Refund signatures are recorded under this same lock (gen2-spend).
        const refund = await tx.gen2SpendPlan.findUnique({ where: { escrowId_path_kind: { escrowId, path: 'BILATERAL', kind: 'REFUND' } }, select: { txid: true, psbt: true } })
        const spends = refund ? (require('bitcoinjs-lib') as typeof import('bitcoinjs-lib')).Psbt.fromBase64(refund.psbt).txInputs[0] : undefined // eslint-disable-line @typescript-eslint/no-var-requires
        const ofThisDeposit = !!spends && Buffer.from(spends.hash).reverse().toString('hex') === escrow.txLockId && spends.index === escrow.txLockVout
        if (refund && ofThisDeposit && (await tx.gen2SpendSignature.findUnique({ where: { escrowId_txid_path_role: { escrowId, txid: refund.txid, path: 'BILATERAL', role: 'BUYER' } }, select: { id: true } }))) {
          throw new AppError('The buyer already signed the refund of this deposit: the payment can no longer be marked as sent. Open a dispute if you already paid.', 409, 'GEN2_REFUND_SIGNED_BY_BUYER')
        }
      }
      return this.repo.claimTransition(escrowId, escrow.status, 'PAYMENT_PENDING', tx)
    })
    if (claimedCount === 0) {
      throw new EscrowError(`Escrow ${escrowId} was already transitioned by a concurrent request`)
    }
    const updated = await this.repo.findById(escrowId)

    await emitEscrowTransition(
      escrowId,
      escrow.tradeId,
      'FUNDS_LOCKED',
      'PAYMENT_PENDING',
      triggeredBy,
      'settlement.escrow.payment_pending'
    )

    return updated
  }

  // `toAddress` is a TRUSTED-INTERNAL-CALLER value, never a raw HTTP
  // request field — see escrow-lifecycle.ts's resolvePayoutAddress() own
  // "AUTHORITY BOUNDARY" comment (M8-R2, docs/DESTINATION_AUTHORITY_ARCHITECTURE.md).
  // settlement.routes.ts's `/release` always passes undefined here, so a
  // cooperative release resolves the buyer's own registered PayoutAddress.
  // dispute.service.ts's applyRuling() (LIGHTNING_HODL/SAFE_GUARD_EVM/
  // WDK_USDT_EVM/MOCK disputes) passes undefined here too: since M8-R2
  // (2026-09-11) releaseToAddress/refundToAddress were removed from it,
  // and resolveDispute() treats them as inert for every escrow type, so a
  // disputed release also resolves the buyer's registered PayoutAddress.
  // MULTISIG disputes snapshot that address into the durable Outcome
  // (applyRulingCoreAuthoritative()). Only a trusted internal caller that
  // has already verified the address may pass an explicit value.
  // Issue #254 - disputeId (additive, optional) is set ONLY by dispute.service.ts's applyRuling() for a
  // real RELEASE ruling - captured into the settlement.escrow.released event's own payload (below) so
  // common/events/handlers.ts's reputation-outcome derivation never needs to re-query CURRENT (mutable,
  // appeal()-reinterpretable) Dispute state. Absent for every cooperative, non-disputed release.
  async releaseFunds(escrowId: string, toAddress: string | undefined, triggeredBy: string, disputeId?: string, rollback?: ClaimRollback) {
    const { escrow, trade } = await loadEscrowWithAuthorization(escrowId, triggeredBy)
    assertEscrowTransition(escrow.status, 'COMPLETED')
    const resolvedToAddress = await resolvePayoutAddress(toAddress, trade.buyerId, escrow.asset)

    // RFC-014: the real capability check. Lives here, not in
    // settlement-orchestrator.ts (where it originally shipped) — found
    // while implementing RFC-015 that this is the actual single choke
    // point every real release goes through (settlement-orchestrator.ts's
    // executeSettlement(), settlement.routes.ts's direct
    // POST /v1/settlement/escrow/:id/release, and dispute.service.ts's
    // arbitrated resolveDispute()); a check placed only in the
    // orchestrator silently missed the other two. Off by default
    // (config.features.enforceCapabilities) — see that flag's own doc
    // comment in config/index.ts. Missão 06.9 — moved into the shared
    // checkFundMovementCapability() helper (escrow-lifecycle.ts) so
    // refundFunds()/splitFunds() below get the identical check instead
    // of silently missing it, same class of gap this comment already
    // describes for the pre-RFC-015 orchestrator-only version.
    await checkFundMovementCapability(triggeredBy, 'settlement.escrow.released')

    // RFC-015: two-person control. Only on the normal (non-disputed)
    // path — escrow.status is still the pre-transition value here
    // (PAYMENT_PENDING for a normal release, DISPUTED for an arbitrated
    // one, both allowed by assertEscrowTransition above). An arbitrated release
    // already went through dispute.service.ts's own authorization
    // (only the assigned, TRUSTED_ARBITRATORS-configured arbiter may
    // call resolveDispute()) — requiring the original two counterparties
    // to *also* agree would defeat the point of arbitration existing at
    // all (if they could still agree, there'd be no dispute). Off by
    // default (config.features.requireDualApprovalForRelease) — see that
    // flag's own doc comment in config/index.ts.
    if (config.features.requireDualApprovalForRelease && escrow.status === 'PAYMENT_PENDING') {
      const dual = await dualApproval.hasDualApproval(escrowId)
      if (!dual) {
        throw new EscrowError(
          `Release blocked: both counterparties must call POST /v1/settlement/escrow/${escrowId}/approve-release ` +
          'before funds can be released (RFC-015 two-person control).'
        )
      }
    }

    // ─── Robustness-audit fix (2026-07-20), the highest-severity finding
    // of this pass: this is the one call in the entire codebase that can
    // move real money (WDK_USDT_EVM signs and broadcasts a real on-chain
    // USDT transfer). The old code called `provider.releaseFunds()`
    // straight after the in-memory `assertEscrowTransition` check above, with
    // no DB-level guard before it — two concurrent releaseFunds() calls
    // for the same escrow (a double-click, a client retrying after a
    // timeout that actually succeeded server-side, or a race between
    // executeSettlement()'s auto-settle path and a manual API call)
    // would both pass assertEscrowTransition before either write landed, and
    // both would go on to sign and broadcast a real transfer — an actual
    // double-payment, not a theoretical one. Fixed the same way
    // lockFunds() above now is: atomically claim COMPLETED via a
    // conditional `updateMany` *before* ever calling the provider, so a
    // concurrent loser is rejected before touching real funds, not after.
    await claimEscrowTransition(escrowId, escrow.status, 'COMPLETED')

    // Issue #291 - two distinct error boundaries. Only a failing PROVIDER call
    // reverts the claim; once it has returned, external execution may already
    // have happened and a later local failure must never pretend it did not.
    let result: { txId: string }
    try {
      const provider = getSettlementProvider(escrow.type)
      result = await provider.releaseFunds(
        { ...escrow, buyerId: trade.buyerId, sellerId: trade.sellerId, triggeredBy } as unknown as EscrowRecord,
        resolvedToAddress
      )
    } catch (err) {
      return revertClaimUnlessPotentiallySent(escrowId, 'COMPLETED', escrow.status, ['RELEASE'], err, rollback)
    }

    try {

      // RFC-021 Phase 0's chargeProtocolFee() lived here until Missão 11
      // Fase 6.5.2's single-economic-authority cutover removed it —
      // FeeCollectionEvidence(CONFIRMED) -> FeeObligation -> a frozen
      // DistributionPolicyVersion -> EntitlementLedgerEntry (below) is now
      // the only normative source of a future economic entitlement.
      // Escrow.feeCharged is retained as a schema column (historical rows
      // remain readable) but is never set again by this path — always
      // null going forward, exactly as it already was in every real
      // environment (the since-removed PROTOCOL_FEE_RATE was never set above 0).
      const feeCharged = null

      const updated = await this.repo.updateReleaseResult(escrowId, {
        txReleaseId: result.txId, releasedAt: new Date(), feeCharged,
      })

      // Missão 11 Fase 3 — the policy-versioned FeeObligation accounting,
      // the real upstream of the sole future economic authority (Fase
      // 6.5.2). A no-op today for every real escrow (feePolicyVersionId
      // is null until a future phase wires escrow-fee-snapshot.service.ts
      // into createEscrow()).
      await feeObligationService.recordObligationForEscrowSettlement(escrow, 'RELEASE')

      // NOTE: previously this method also updated Trade.status/completedAt AND
      // incremented User.totalTrades/totalVolumeBtc directly (reaching into
      // OpenP2P's and OpenReputation's domains). Both writes are now owned by
      // their respective modules, triggered by the event emitted below.
      await emitEscrowTransition(escrowId, escrow.tradeId, escrow.status, 'COMPLETED', triggeredBy, 'settlement.escrow.released', {
        txId: result.txId,
        ...(disputeId ? { disputeId } : {}),
      })

      return updated
    } catch (err) {
      // Issue #291 - the provider already succeeded (see above): never revert
      // here. Reconciliation converges the escrow from durable facts.
      throw settlementSucceededButLocalStepFailed(escrowId, 'release', result.txId, err)
    }
  }

  /**
   * Issue #238 - Escrow -> DISPUTED iff the canonical Dispute row exists. The status claim, the hash-chained
   * transition with its pending-publication marker, and `recordDispute(tx)` (raiseDispute()'s Dispute insert)
   * commit in ONE transaction under this escrow's funding lock, or none of them does. Publishing
   * 'settlement.escrow.disputed' stays outside it; PASS 3 re-drives it from the marker after a crash.
   */
  async openDispute<T>(escrowId: string, triggeredBy: string, reason: string, recordDispute: (tx: Prisma.TransactionClient) => Promise<T>): Promise<T> {
    const escrow = await this.repo.findById(escrowId)
    if (!escrow) throw new NotFoundError('Escrow', escrowId)
    assertEscrowTransition(escrow.status, 'DISPUTED')

    // Defense in depth: dispute.service.ts's raiseDispute() already makes
    // this exact check before ever calling here (its only real caller
    // today) — kept here too so this method is safe to call directly if
    // a second caller is ever added, consistent with the "the real check
    // belongs at the actual choke point" lesson from RFC-014/015.
    const trade = await tradeRepository.findById(escrow.tradeId)
    if (!trade) throw new NotFoundError('Trade', escrow.tradeId)
    if (!isPartyOrAgent(asTrustedActor(triggeredBy), trade.buyerId) && !isPartyOrAgent(asTrustedActor(triggeredBy), trade.sellerId)) {
      throw new ForbiddenError(`${triggeredBy} is not a party to trade ${trade.id}`)
    }

    // A Gen-2 spend already SEEN on the network cannot be undone by a dispute: refuse a new one (a report through the
    // support channel stays possible; it never touches the escrow). The explorer is read before the lock (never inside
    // it); inside, the recorded spend is read again and must be the same txid. Recorded but not seen, or the explorer
    // unreadable, proves nothing: the dispute is accepted.
    const seen = escrow.type === 'MULTISIG_TAPROOT'
      ? await (require('./gen2-spend.service') as typeof import('./gen2-spend.service')).gen2SpendSeen(escrowId) // eslint-disable-line @typescript-eslint/no-var-requires
      : null

    // Atomic conditional update — see lockFunds()'s comment: a concurrent opener claims 0 rows and its whole
    // transaction rolls back. Dispute's @@unique([tradeId]) (2026-07-19 security round) still rejects a second row.
    const { transitionId, record } = await withEscrowFundingLock(escrowId, async (tx) => {
      if (seen?.seen) {
        const recorded = await tx.gen2SpendBroadcast.findUnique({ where: { escrowId }, select: { txid: true } })
        if (recorded?.txid === seen.txid) {
          throw new AppError(`Escrow ${escrowId}'s spend ${seen.txid} is already on the network: a dispute cannot undo it.`, 409, 'GEN2_SPEND_ALREADY_SENT')
        }
      }
      await claimEscrowTransition(escrowId, escrow.status, 'DISPUTED', tx)
      const transitionId = await recordEscrowTransition(tx, escrowId, escrow.status, 'DISPUTED', triggeredBy, 'settlement.escrow.disputed', {}, reason)
      return { transitionId, record: await recordDispute(tx) }
    })

    if (transitionId) {
      await publishEscrowTransition(escrowId, escrow.tradeId, escrow.status, 'DISPUTED', triggeredBy, 'settlement.escrow.disputed', {}, transitionId)
    }
    return record
  }

  // Issue #254 - disputeId, same additive/optional shape and reason as releaseFunds()'s own comment above.
  async refundFunds(escrowId: string, triggeredBy: string, disputeId?: string, rollback?: ClaimRollback) {
    const { escrow, trade } = await loadEscrowWithAuthorization(escrowId, triggeredBy)
    assertEscrowTransition(escrow.status, 'REFUNDED')

    // Missão 06.9 (RFC-014 wiring completion) — same check releaseFunds()
    // above already had; refund moves the exact same class of real,
    // signed funds and was found (Missão 06.7's audit) to have no
    // capability check at all, a real gap, not a deliberate exemption.
    await checkFundMovementCapability(triggeredBy, 'settlement.escrow.refunded')

    // Same fix as releaseFunds() above, same reason: claim REFUNDED
    // atomically before ever calling the real, side-effecting provider.
    await claimEscrowTransition(escrowId, escrow.status, 'REFUNDED')

    let result: { txId: string }
    try {
      const provider = getSettlementProvider(escrow.type)
      result = await provider.refundFunds(
        { ...escrow, buyerId: trade.buyerId, sellerId: trade.sellerId, triggeredBy } as unknown as EscrowRecord
      )
    } catch (err) {
      return revertClaimUnlessPotentiallySent(escrowId, 'REFUNDED', escrow.status, ['REFUND'], err, rollback)
    }

    try {

      const updated = await this.repo.updateRefundResult(escrowId, result.txId)

      // Missão 11 Fase 3 — FULL_REFUND is always NOT_APPLICABLE (Fase 1.2
      // §1, unchanged) — recorded explicitly here rather than left as an
      // absent row (Fase 2.1 §3's own auditability finding).
      await feeObligationService.recordObligationForEscrowSettlement(escrow, 'FULL_REFUND')

      await emitEscrowTransition(escrowId, escrow.tradeId, escrow.status, 'REFUNDED', triggeredBy, 'settlement.escrow.refunded', {
        txId: result.txId,
        ...(disputeId ? { disputeId } : {}),
      })

      return updated
    } catch (err) {
      throw settlementSucceededButLocalStepFailed(escrowId, 'refund', result.txId, err)
    }
  }

  // RFC-021 D9 (2026-08-02) — the direct-call half of SPLIT's real
  // settlement action, for providers in PROVIDERS that move funds
  // synchronously in one call (MOCK, WDK_USDT_EVM this pass). Mirrors
  // releaseFunds()/refundFunds() above — same atomic-claim-before-
  // provider-call race protection, and (Missão 06.9, corrected — this
  // comment previously claimed "same authorization check" too, which
  // was false until this pass actually wired it) now the same capability
  // check as well — only reachable from DISPUTED (VALID_TRANSITIONS),
  // since SPLIT has no non-disputed happy path. See initiateSplit()
  // (escrow-pending-tx.ts) for the client-signature-collection
  // equivalent (MULTISIG).
  async splitFunds(escrowId: string, buyerAddress: string | undefined, sellerAddress: string | undefined, buyerBps: number, triggeredBy: string, rollback?: ClaimRollback) {
    if (!(buyerBps > 0 && buyerBps < 10000)) {
      throw new ValidationError('buyerBps must be strictly between 0 and 10000 for a real split — use release/refund for an all-or-nothing outcome')
    }
    const { escrow, trade } = await loadEscrowWithAuthorization(escrowId, triggeredBy)
    assertEscrowTransition(escrow.status, 'SPLIT')
    await checkFundMovementCapability(triggeredBy, 'settlement.escrow.split')
    const resolvedBuyerAddress = await resolvePayoutAddress(buyerAddress, trade.buyerId, escrow.asset)
    const resolvedSellerAddress = await resolvePayoutAddress(sellerAddress, trade.sellerId, escrow.asset)

    const provider = getSettlementProvider(escrow.type)
    if (!provider.splitFunds) {
      throw new EscrowError(
        `Escrow type '${escrow.type}' does not support a SPLIT settlement action — see that provider's own splitFunds()/buildUnsignedSplit() comment for the specific reason (contract/protocol limitation, not a missing wire-up).`
      )
    }

    await claimEscrowTransition(escrowId, escrow.status, 'SPLIT')

    let result: { txIds: string[] }
    try {
      result = await provider.splitFunds(
        { ...escrow, buyerId: trade.buyerId, sellerId: trade.sellerId, triggeredBy } as unknown as EscrowRecord,
        resolvedBuyerAddress,
        resolvedSellerAddress,
        buyerBps
      )
    } catch (err) {
      return revertClaimUnlessPotentiallySent(escrowId, 'SPLIT', escrow.status, ['SPLIT_BUYER', 'SPLIT_SELLER'], err, rollback)
    }

    try {

      const updated = await this.repo.updateSplitResult(escrowId, {
        txReleaseId: result.txIds.join(','), releasedAt: new Date(),
      })

      // Missão 11 Fase 3 — SPLIT is OWED, basis = seller's bps-derived
      // portion only (buyerBps out of 10000; seller gets the remainder —
      // escrow-providers.ts's own SettlementProvider.splitFunds() comment).
      await feeObligationService.recordObligationForEscrowSettlement(escrow, 'SPLIT', buyerBps)

      // Joined into the shared txId?: string field (SettlementEscrowStatusChangedEvent)
      // rather than widening that event's payload for the one settlement
      // action that can produce two transaction hashes instead of one.
      await emitEscrowTransition(escrowId, escrow.tradeId, escrow.status, 'SPLIT', triggeredBy, 'settlement.escrow.split', {
        txId: result.txIds.join(','),
      })

      return updated
    } catch (err) {
      throw settlementSucceededButLocalStepFailed(escrowId, 'split', result.txIds.join(','), err)
    }
  }

  // ─── RFC-015 two-person control — thin delegates to escrow-dual-approval.ts ──
  async approveRelease(escrowId: string, approverId: string) {
    return dualApproval.approveRelease(escrowId, approverId)
  }

  async getReleaseApprovals(escrowId: string) {
    return dualApproval.getReleaseApprovals(escrowId)
  }

  async hasDualApproval(escrowId: string): Promise<boolean> {
    return dualApproval.hasDualApproval(escrowId)
  }

  // ─── Client-signature-collection flow — thin delegates to escrow-pending-tx.ts ──
  // Issue #239 - rest-forwarded so the optional trailing ruling-supersession grant (passed only by the ruling
  // dispatch path, never by a route) reaches escrow-pending-tx.ts unchanged.
  async initiateRelease(...args: Parameters<typeof pendingTx.initiateRelease>) {
    return pendingTx.initiateRelease(...args)
  }

  async initiateRefund(...args: Parameters<typeof pendingTx.initiateRefund>) {
    return pendingTx.initiateRefund(...args)
  }

  async initiateSplit(...args: Parameters<typeof pendingTx.initiateSplit>) {
    return pendingTx.initiateSplit(...args)
  }

  async submitTransactionSignature(...args: Parameters<typeof pendingTx.submitTransactionSignature>) {
    return pendingTx.submitTransactionSignature(...args)
  }

  async cancelPendingSignatureRound(...args: Parameters<typeof pendingTx.cancelPendingSignatureRound>) {
    return pendingTx.cancelPendingSignatureRound(...args)
  }

  async getPendingTransaction(escrowId: string) {
    return pendingTx.getPendingTransaction(escrowId)
  }

  // `disputes` — real gap found while closing the arbiter's own dispute-
  // discovery gap (settlement.routes.ts's new GET /v1/settlement/disputes):
  // whoever CALLS raiseDispute() gets the created Dispute row directly in
  // that response, but the OTHER trade party — who didn't open it — had no
  // way to ever learn the disputeId at all. No listener reacts to
  // `dispute.opened` to push it over the trade's WebSocket room either.
  // `Escrow.disputes` (schema.prisma) already existed as a relation; this
  // just includes it, so the same public GET a trade party already polls
  // for escrow status now also answers "is there a dispute, and what's its
  // id" — no schema change, no new route needed.
  private async withoutCancelledAddress<E extends { tradeId: string; status: string; multisigAddr: string | null; txLockId: string | null }>(escrow: E): Promise<E> {
    if (escrow.status !== 'CREATED' || !escrow.multisigAddr) return escrow
    return hideCancelledAddress((await tradeRepository.findById(escrow.tradeId))?.status, escrow)
  }

  async getEscrow(escrowId: string) {
    const escrow = await this.repo.findByIdWithDetails(escrowId)
    if (!escrow) throw new NotFoundError('Escrow', escrowId)
    return mapCustodyModelShape(mapParticipantKeysShape(mapDistributionPolicyFreezesShape(await this.withoutCancelledAddress(escrow))))
  }

  /** Read-only deposits view of a MULTISIG escrow (changes nothing). The caller authorizes the read first. */
  async getDeposits(escrowId: string): Promise<DepositsView> {
    const escrow = await this.repo.findByIdWithDetails(escrowId)
    if (!escrow) throw new NotFoundError('Escrow', escrowId)
    if (escrow.type !== 'MULTISIG') {
      throw new AppError(`Deposits are only observed for MULTISIG escrows (escrow ${escrowId} is ${escrow.type})`, 409, 'DEPOSITS_NOT_SUPPORTED')
    }
    // Same row spread lockFunds() passes: the provider reads only escrow columns (amount, fee snapshot, address, outpoint).
    return multisigProvider.observeDeposits({ ...escrow } as unknown as Parameters<typeof multisigProvider.observeDeposits>[0])
  }

  async getEscrowByTrade(tradeId: string) {
    const escrow = await this.repo.findByTradeIdWithDetails(tradeId)
    if (!escrow) throw new NotFoundError('Escrow for this trade', tradeId)
    return mapCustodyModelShape(mapParticipantKeysShape(mapDistributionPolicyFreezesShape(await this.withoutCancelledAddress(escrow))))
  }

  // Real gap found (BACKLOG.md P0, "Escrow timelock proactive sweeper"):
  // lockFunds() computes and stores a real Escrow.expiresAt, but nothing
  // ever read it back — a FUNDS_LOCKED escrow whose counterparty never
  // returns stayed locked forever, with no automatic path back to
  // REFUNDED. This is the "notice time has passed" trigger that row
  // said was the only missing piece; refundFunds() itself already
  // existed and is reused unchanged below.
  //
  // triggeredBy is always the trade's own sellerId, never a fabricated
  // "system" actor — isSellerOrAssignedArbiter() only accepts the real
  // seller or an assigned arbiter (INV-OP-1), and a timelock refund
  // returns the seller their own locked collateral, the same effect the
  // seller could trigger themselves by calling this route directly once
  // expiresAt has passed. This mirrors settlement-orchestrator.ts's own
  // `sellerTriggeredBy` precedent for automated, non-human-initiated
  // calls into this same method.
  //
  // Per-escrow try/catch, same "one failure must not stop the rest"
  // shape as getAggregatedOffers() (liquidity.service.ts) — a single
  // stuck/already-transitioning escrow must not block every other
  // legitimately expired one in the same sweep.
  // Missão 11 Fase 7.3.1 §C — real P0 closed (Fase 7.3 audit): for a
  // signature-collection escrow type (MULTISIG/LIGHTNING_HODL/
  // SAFE_GUARD_EVM — buyer/seller keys are client-held), this.refundFunds()
  // unconditionally throws ("not directly callable — buyer/seller keys
  // are client-held") — the sweep used to attempt it anyway, every cycle,
  // forever, landing in `failed` alongside genuine errors with no way for
  // an operator to distinguish "this will never succeed by design" from
  // "something is actually broken." Worse, it silently gave no signal
  // that this escrow needs any attention at all beyond a generic error.
  //
  // Root-cause protocol semantics (derived from what already exists, not
  // invented here): a non-disputed cooperative refund still needs BOTH
  // buyer and seller signatures (buildUnsignedRefund()'s own comment) —
  // exactly the case the buyer being unresponsive rules out. The ONLY
  // cryptographically possible unilateral path is the arbiter's
  // co-signature, which requires the escrow to actually be DISPUTED
  // first (buildUnsignedRefund()'s disputed branch pre-signs with the
  // arbiter key, needing only the seller's signature). Raising a dispute
  // is ALREADY something the seller can do unilaterally today —
  // dispute.service.ts's raiseDispute() only requires the caller be a
  // real trade party, not both parties' cooperation — so no new
  // authority, no new caller category, and no server custody of any key
  // is introduced here. What was actually missing is real signal: this
  // sweep now recognizes "expired, but this rail can never be
  // auto-refunded" as its own real outcome, with a real emitted event
  // (for an operator/UI to act on: raise a dispute on the seller's
  // behalf, through the seller's own authenticated session) instead of a
  // silent, indistinguishable failure.
  //
  // Missão 11 Fase 7.3.3 §B (CTO-selected: Model C + Model A) — the
  // event-only signal above is now backed by a real, durable, queryable
  // state transition: FUNDS_LOCKED -> EXPIRED (schema.prisma's own
  // EscrowStatus.EXPIRED comment has the full design rationale). This is
  // purely an OBSERVATION of a real fact — the timelock genuinely
  // expired with no cooperative resolution — never a fund-moving action,
  // never a signature, never a party-authorized transition. `triggeredBy`
  // is the honest, structurally-non-participant string 'system:expiry-sweeper'
  // (same "clearly-labeled non-human identity" convention as the
  // existing `agent:{label}:{participantId}` shape — deliberately never
  // matching isPartyOrAgent()'s own regex, since no participant
  // authorization check applies to observing a real timestamp having
  // passed). Idempotent by construction: findExpiredFundsLocked() only
  // ever queries status='FUNDS_LOCKED', so an escrow already transitioned
  // to EXPIRED is structurally excluded from every later sweep tick —
  // the same idempotency mechanism (query-scoped, not a separate flag)
  // already used everywhere else in this codebase for this exact class
  // of problem. The actual, authorized recovery action (raising a
  // dispute) is the seller's own — see dispute.service.ts's
  // initiateExpiryRecovery() and this phase's own authority-matrix
  // report for why seller-only is correct here, not assumed.
  async sweepExpiredEscrows(): Promise<{
    refunded: string[]
    requiresManualRecovery: string[]
    failed: Array<{ escrowId: string; error: string }>
  }> {
    // Captured once and reused for BOTH the M4 authoritative evaluation
    // and the M3 shadow observation below, so Core evaluates the exact
    // same (deadline, now) pair the query already used to select each
    // escrow — never a second, independently captured clock read, which
    // would introduce spurious clock-skew "divergence" unrelated to any
    // real semantic difference.
    const now = new Date()

    const refunded: string[] = []
    const requiresManualRecovery: string[] = []
    const failed: Array<{ escrowId: string; error: string }> = []
    const SYSTEM_SWEEPER_ID = 'system:expiry-sweeper'
    const SIGNATURE_COLLECTION_TYPES = Object.keys(SIGNATURE_COLLECTION_PROVIDERS)

    // ---- Target slice (Sails Core Implementation Program M4): --------
    // FUNDS_LOCKED -> EXPIRED, now exclusively Core-authoritative. This
    // is the ONLY escrow class VALID_TRANSITIONS (escrow-lifecycle.ts)
    // ever lets reach EXPIRED — the disjoint refund branch below can
    // never overlap with it. evaluateExpiryAuthority() (expiry-authority.ts)
    // is the sole decision-maker for whether each candidate is eligible;
    // findFundsLockedExpiryCandidates()'s `<=` filter only ever WIDENS
    // the candidate set relative to Core's own `>=` rule, so it can never
    // silently decide a case Core doesn't get to rule on.
    const expiryCandidates = await this.repo.findFundsLockedExpiryCandidates(now, SIGNATURE_COLLECTION_TYPES)
    for (const escrow of expiryCandidates) {
      // Defense in depth — the query already filters by type, but
      // re-checking here (same discipline claimEscrowTransition() below
      // already applies to its own caller-validated transition) means a
      // typo or future refactor of SIGNATURE_COLLECTION_TYPES surfaces as
      // a silent, harmless skip here, never as accidentally granting
      // Core authority over the disjoint refund branch's escrow types.
      if (!this.isSignatureCollectionType(escrow.type)) continue
      if (!escrow.expiresAt) {
        failed.push({ escrowId: escrow.id, error: 'FUNDS_LOCKED escrow has no expiresAt — cannot evaluate expiry eligibility' })
        continue
      }
      try {
        // evaluateExpiryAuthority() is documented to never throw past its
        // own boundary — but it lives inside this per-escrow try anyway,
        // on the same "do not crash unrelated system functionality"
        // principle as everything else in this loop: if it ever did
        // throw despite its own contract, that must cost this ONE
        // candidate a `failed` entry, never take down the rest of this
        // loop or the disjoint refund loop after it.
        const verdict = evaluateExpiryAuthority(escrow.id, escrow.expiresAt.getTime(), now.getTime())
        if (verdict.kind !== 'AUTHORIZED') {
          // NOT_ELIGIBLE is the ordinary case candidate discovery's
          // deliberately wide `<=` net is expected to occasionally
          // produce — not an anomaly, no action. BINDING_MISMATCH/
          // EVALUATION_FAILED fail closed — no legacy fallback — and are
          // surfaced loudly so they aren't mistaken for an ordinary
          // non-candidate next sweep.
          if (verdict.kind === 'BINDING_MISMATCH' || verdict.kind === 'EVALUATION_FAILED') {
            failed.push({ escrowId: escrow.id, error: `Core expiry authority did not authorize a transition (${verdict.kind}) — no legacy fallback` })
          }
          continue
        }

        // Same pre-transaction safety checks claimEscrowTransition()
        // (escrow-lifecycle.ts) already applies for every other
        // transition in this codebase — reproduced explicitly here
        // because commitAuthoritativeEscrowTimelockExpiry()'s atomic
        // transaction calls the repository's own claimTransition()
        // directly (it needs the shared `tx` handle to keep the State
        // claim and the SemanticTransitionRecord insert in one Postgres
        // transaction, per M3.5/M3.5-V), not the claimEscrowTransition()
        // wrapper, which has no such `tx` parameter to thread through.
        // Core's AUTHORIZED verdict is necessary, not sufficient, for
        // the transition to actually commit — these guards are unrelated
        // to the semantic decision and must not be weakened by routing
        // through the new atomic path.
        assertCircuitClosed(escrow.id)
        if (!(VALID_TRANSITIONS['FUNDS_LOCKED'] ?? []).includes('EXPIRED')) {
          throw new EscrowError('Invalid escrow transition: FUNDS_LOCKED → EXPIRED is no longer a recognized transition')
        }

        const trade = await tradeRepository.findById(escrow.tradeId)
        if (!trade) throw new NotFoundError('Trade', escrow.tradeId)

        const commitResult = await commitAuthoritativeEscrowTimelockExpiry(escrow.id, 'FUNDS_LOCKED', 'EXPIRED', verdict.record)
        if (!commitResult.committed) {
          // A concurrent caller already transitioned this escrow — same
          // circuit-breaker feed claimEscrowTransition() already gives
          // every other lost-race outcome in this codebase, and the
          // same "not an error, just lost the race" treatment (no
          // `failed` entry): a real anomaly on this specific escrow, not
          // a heuristic guess.
          recordEscrowConflict(escrow.id)
          continue
        }
        await emitEscrowTransition(
          escrow.id, escrow.tradeId, 'FUNDS_LOCKED', 'EXPIRED', SYSTEM_SWEEPER_ID,
          'settlement.escrow.expired',
          { type: escrow.type, sellerId: trade.sellerId },
          'Timelock expired with no cooperative resolution — cooperative refund needs both signatures; only a dispute (arbiter co-signature) can unilaterally recover this rail.'
        )
        requiresManualRecovery.push(escrow.id)
      } catch (err) {
        failed.push({ escrowId: escrow.id, error: err instanceof Error ? err.message : String(err) })
      }
    }

    // ---- Untouched legacy path: FUNDS_LOCKED -> REFUNDED -------------
    // Authority here has NOT migrated — still exactly the pre-M4
    // `expiresAt < now` predicate, unchanged scope, unchanged behavior.
    // Signature-collection types are explicitly skipped: they were
    // already fully handled above, and legacy no longer decides anything
    // for them.
    const expired = await this.repo.findExpiredFundsLocked(now)
    for (const escrow of expired) {
      if (this.isSignatureCollectionType(escrow.type)) continue
      // Gen-2 is spent only by its own signed path: this sweep never claims, reverts or records a failure for it.
      if (escrow.type === 'MULTISIG_TAPROOT') continue
      // M3 shadow observation continues here as pure diagnostic evidence
      // for this still-unmigrated transition — never gating it.
      if (escrow.expiresAt) observeExpiryShadow(escrow.id, escrow.expiresAt, now)
      try {
        const trade = await tradeRepository.findById(escrow.tradeId)
        if (!trade) throw new NotFoundError('Trade', escrow.tradeId)
        await this.refundFunds(escrow.id, trade.sellerId)
        refunded.push(escrow.id)
      } catch (err) {
        failed.push({ escrowId: escrow.id, error: err instanceof Error ? err.message : String(err) })
      }
    }

    return { refunded, requiresManualRecovery, failed }
  }
}

export const escrowService = new EscrowService()

// The escrow's economic terms are the trade's and its committed pair's, never the caller's own.
function escrowTermsMismatch(detail: string) {
  return new AppError('escrow refused: its terms do not match the trade (' + detail + ')', 409, 'ESCROW_TERMS_MISMATCH')
}
// CTO 38 §14 (break-even): a registered payout address of a type outside the COMMITTED policy's allowed types is refused
// here, at creation; the address is registered before the trade. Without breakEven nothing is checked.
async function assertCommittedPayoutTypes(tx: Prisma.TransactionClient, feePolicyVersionId: string | null, participantIds: string[], asset: CreateEscrowInput['asset']) {
  if (!feePolicyVersionId) return
  const policy = await tx.feePolicyVersion.findUnique({ where: { id: feePolicyVersionId }, select: { smallTradeRule: true } })
  const breakEven = parseBreakEven(policy?.smallTradeRule)
  if (!breakEven) return
  const registered = await tx.payoutAddress.findMany({ where: { participantId: { in: participantIds }, asset: asset as AssetType }, select: { address: true } })
  const network = networkFor(config.multisig.network)
  for (const r of registered) assertPayoutTypeAllowed(breakEven, r.address, network)
}
function assertEscrowMatchesTrade(input: { asset: string; lockedAmount: string }, trade: { asset: string; amount: Prisma.Decimal | string }) {
  if (input.asset !== trade.asset) throw escrowTermsMismatch('asset')
  if (!new Prisma.Decimal(input.lockedAmount).equals(new Prisma.Decimal(trade.amount.toString()))) throw escrowTermsMismatch('amount')
}
/**
 * The rail of a BTC trade's COMMITTED pair, read by the trade's own Intent; undefined when there is none, for any other
 * asset, and for a MOCK pair (MOCK is only ever asked for by name, and refused in production either way).
 */
async function committedRailOf(anchorRef: string | null | undefined, asset: string): Promise<EscrowType | undefined> {
  if (!anchorRef || asset !== 'BTC') return undefined
  const pair = await prisma.commitmentPair.findUnique({ where: { committedAnchorRef: anchorRef }, select: { rail: true, state: true } })
  if (pair?.rail === 'MOCK') return undefined
  return pair?.state === 'COMMITTED' ? (pair.rail as EscrowType) : undefined
}

function assertEscrowMatchesCommitment(input: { asset: string; lockedAmount: string }, type: string, pair: { trade: unknown; rail: string }) {
  const terms = (pair.trade ?? {}) as { asset?: unknown; amount?: unknown; commitmentVersion?: unknown }
  if (terms.asset !== input.asset) throw escrowTermsMismatch('committed asset')
  if (typeof terms.amount !== 'string' || !new Prisma.Decimal(terms.amount).equals(new Prisma.Decimal(input.lockedAmount))) throw escrowTermsMismatch('committed amount')
  if (pair.rail !== type) throw escrowTermsMismatch('committed rail')
  // A rail with a payment window takes a V3 pair only (the window both parties signed): a V2 pair is refused here, before
  // the escrow and its deposit address exist, never used without a window. Existing escrows are not re-judged.
  if (PAYMENT_WINDOW_RAILS.includes(type) && terms.commitmentVersion !== 3) {
    throw new AppError('escrow refused: this rail needs the payment window signed in the trade terms (version 3); the parties sign new terms', 409, 'E25_COMMITMENT_VERSION_REQUIRED')
  }
}

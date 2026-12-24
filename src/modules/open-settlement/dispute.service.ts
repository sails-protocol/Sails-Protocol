/**
 * Dispute Service — Sails OpenSettlement
 * 04-Deepseek Review.md Task 2: raiseDispute()/resolveDispute().
 *
 * First real implementation of the Dispute primitive
 * (PROTOCOL_SPECIFICATION.md §1.9) — the primitive itself isn't new, only
 * its persistence and the escalation flow RFC-007 D4 already specified
 * (Trusted Arbitrator, not a protocol-native role).
 *
 * Deliberately built on the existing Postgres + EventStore (RFC-010)
 * architecture, not a CRDT document — reconciled directly with the user
 * before writing this file: a CRDT-based dispute state would create a
 * second, potentially divergent source of truth alongside `Trade`/
 * `Escrow`, exactly the risk RFC-011 was built to close for Postgres/P2P
 * consistency. "Freeze the trade and notify the arbitrator via pubsub"
 * (the task's own words) is achieved here without introducing CRDTs:
 * freezing = escrowService.openDispute() (already real code, transitions
 * Escrow to DISPUTED); pubsub = eventBus.emit('dispute.opened', ...)
 * (RFC-010's EventStore, already real).
 */
import { prisma } from '../../common/database'
import { NotFoundError, ValidationError, ForbiddenError, EscrowError, SettlementExecutedError, SettlementResultConflictError } from '../../common/errors'
import { eventBus } from '../../common/events/event-bus'
import { applyEventProjectionOnce, RULING_FINALIZATION_HELD_KEY } from '../../common/events/event-projection'
import { escrowService } from './escrow.service'
import { config } from '../../config'
import { TrustedArbitratorProvider, type ArbitrationProvider } from './arbitration-provider'
import { marketArbitrationProvider } from './market-arbitration.provider'
import { createArbitrationProviderResolver } from './arbitration-provider-resolver'
import { escrowRepository, type EscrowRepository } from './escrow-repository'
import { tradeRepository } from '../open-p2p/trade-repository'
import { isPartyOrAgent, asTrustedActor, resolvePayoutAddress, withEscrowFundingLock } from './escrow-lifecycle'
import { withIdempotency } from '../../common/idempotency'
import { DEFAULT_PAGE_LIMIT, MAX_PAGE_LIMIT } from '../../common/pagination'
import { MAX_INITIAL_DISPUTE_EVIDENCE } from './dispute-limits'
import type { AssetType } from '../../common/types'
import type { EvidenceDescriptor, DisputeRuling } from '@satsails/p2p-schemas'
import type { DisputeStatus, WdkTransferOperationType } from '@prisma/client'
import {
  verifyAuthorityDecisionSignature,
  assertExecutionMatchesAuthorization,
  type AuthorityDecisionPayload,
} from './arbitration-authority'
import { payoutRecordsApply } from './payout-destination-records'
import { GEN2_RAIL } from './gen2-gate'
import { depositIsRefundOnly, refundOnlyRefusal } from './deposit-amount'
import { isTradeCommitmentV2, type TradeCommitmentV1 } from '../open-p2p/trade-commitment'
import type { ArbitrationCommitmentV1 } from '../open-p2p/arbitration-commitment'
import { Prisma } from '@prisma/client'
import { commitAuthoritativeDisputeRuling, fromDisputeRulingRow, loadDisputeRulingRecord, revertDisputeRulingRecord } from './dispute-outcome'
import { economicDispositionLockKey, rulingInForce } from './economic-disposition-authority'
import { OUTBOUND_OPERATION_TYPES, POTENTIALLY_SENT_STATUSES, wdkTransferAttemptRepository } from './wdk-transfer-attempt-repository'
import { splitLegAmounts } from './wdk-settlement.provider'
import { assertDisputeDispatchEligible, issueRulingSupersessionGrant } from './dispute-dispatch'
import { validateTranslatedOutputsAgainstOutcome } from './dispatch-translation-guard'
import { networkFor } from './multisig.provider'
import { childLogger } from '../../common/logger'
import { publishPendingDisputeTransitions, transitionKeyFor, type DisputeTransitionKind } from './dispute-transition-outbox'

const log = childLogger('dispute-service')

// RFC-021 D6 — appeal fee, PROTOCOL_ECONOMY.md §4.4's own arbitration-fee
// baseline (1-2% of the disputed amount, charged as Escrow.feeCharged by
// escrow.service.ts's Phase 0 fee collection) multiplied per round, the
// same "escalating cost discourages frivolous appeals" reasoning Kleros
// uses for its own appeal rounds.
//
// Real charge as of 2026-08-01 (BACKLOG.md P0, closed) — appeal() now
// persists this as a real DisputeAppealFee row, and resolveDispute()
// settles its outcome (FORFEITED on a denied/frivolous appeal, REFUNDED
// on an overturn). Same "computed and persisted, not actually routed
// on-chain" realness as the Protocol Fee accounting foundation already
// has (no SettlementProvider here has a real configured treasury/
// arbitrator-reserve address to send anything to). A real on-chain
// appeal-fee lock (the appellant actually posting collateral before the
// panel convenes) is a separate, larger undertaking blocked on the same
// missing treasury infrastructure the Protocol Fee itself already is —
// not attempted here.
export const APPEAL_FEE_MULTIPLIER = 2

// Issue #238 - recoverUnassignedDisputes(): an opening younger than this may still be finishing live.
const UNASSIGNED_DISPUTE_GRACE_MS = 5 * 60 * 1000
// shortcut: oldest-first with no cursor, so 200+ unstaffable disputes would starve newer ones; add a cursor if that occurs.
const UNASSIGNED_DISPUTE_BATCH = 200

export type ArbitrationProviderResolver = (implementation: string) => ArbitrationProvider

/** D10 P2 - the ruling cannot be finalized yet; nothing was applied and a later recovery pass retries it. */
class RulingFinalizationDeferred extends Error {
  constructor(readonly reason: RulingDeferralReason) { super(reason.code) }
}
// D12 - why a ruling was not finalized, read from the rows that decided it (under the economic-disposition lock):
// - GENERATION_SUPERSEDED: the dispute no longer holds this generation (status, round, ruling or arbiter changed);
// - SETTLEMENT_NOT_CONFIRMED: WDK only - the escrow is not yet in this ruling's terminal status with its settlement
//   recorded (an attempt may still be unconfirmed or rolled back).
export type RulingDeferralReason =
  | { code: 'GENERATION_SUPERSEDED' }
  | { code: 'SETTLEMENT_NOT_CONFIRMED'; escrowStatus: string; settlementRecorded: boolean }
// A ruling generation recovery left unfinalized because it can still be rolled back (D10 P2): not a failure, retried
// every pass, reported so an operator can see which decisions are still waiting.
export interface DeferredRulingFinalization { disputeId: string; escrowId: string; appealRound: number; ruling: DisputeRuling; arbiterId: string; reason: RulingDeferralReason }

// D13 - the order recovery has always swept in (oldest ruling first, no resolvedAt last), made total by the id.
const SWEEP_KEY = Prisma.sql`COALESCE(d."resolvedAt", 'infinity'::timestamp)`
const SWEEP_START = { at: '-infinity', id: '' }

const SETTLED_STATUS: Record<DisputeRuling, string> = { RELEASE: 'COMPLETED', REFUND: 'REFUNDED', SPLIT: 'SPLIT' }

/**
 * D10 P2 (#585) - whether a WDK_USDT_EVM ruling has left its rollback window: its escrow holds that ruling's own
 * terminal status AND the settlement is recorded (txReleaseId, written only once the transfer is confirmed, by the
 * live path or by reconciliation; for SPLIT, once both legs are). A pending attempt is not enough: until confirmed it
 * may still be rolled back, or never resolve. Every other rail keeps its existing finalization semantics.
 */
async function wdkRulingUnsettled(tx: Prisma.TransactionClient, escrowId: string, ruling: DisputeRuling): Promise<RulingDeferralReason | null> {
  const escrow = await tx.escrow.findUnique({ where: { id: escrowId }, select: { type: true, status: true, txReleaseId: true } })
  if (escrow?.type !== 'WDK_USDT_EVM') return null
  if (escrow.status === SETTLED_STATUS[ruling] && !!escrow.txReleaseId) return null
  return { code: 'SETTLEMENT_NOT_CONFIRMED', escrowStatus: escrow.status, settlementRecorded: !!escrow.txReleaseId }
}

export class DisputeService {
  // D13 - recoverMissingRulingFinalization()'s sweep position per queue, as (sort key, id); in memory, so a restart starts over.
  private readonly rulingRecoveryCursor = { resolved: SWEEP_START, appealed: SWEEP_START }

  constructor(
    private readonly arbitrationProvider: ArbitrationProvider,
    private readonly repo: EscrowRepository = escrowRepository,
    private readonly arbitrationProviderResolver?: ArbitrationProviderResolver,
  ) {}

  private providerFor(implementation: string): ArbitrationProvider {
    return this.arbitrationProviderResolver?.(implementation) ?? this.arbitrationProvider
  }

  /**
   * Runtime instances use the rail-scoped resolver and therefore must read
   * Escrow.type before selecting arbitration authority. Directly-injected
   * unit/service instances intentionally preserve the historical injection
   * boundary: the injected provider is already the caller's explicit
   * arbitration context and must not acquire an unrelated database dependency.
   */
  private async providerForEscrow(escrowId: string): Promise<{
    provider: ArbitrationProvider
    escrow: Awaited<ReturnType<EscrowRepository['findById']>> | null
  }> {
    if (!this.arbitrationProviderResolver) {
      return { provider: this.arbitrationProvider, escrow: null }
    }

    const escrow = await this.repo.findById(escrowId)
    if (!escrow) throw new NotFoundError('Escrow', escrowId)
    return { provider: this.providerFor(escrow.type), escrow }
  }

  // Missão 11 Fase 7.3.1 §B — real P0 closed (Fase 7.3 audit): for an
  // escrow type whose settlement script immutably commits to a SPECIFIC
  // arbiter identity at creation time (MULTISIG today —
  // EscrowParticipantKey{role:'arbiter'}, write-once and DB-trigger-
  // protected, see that model's own migration), no OTHER identity is ever
  // cryptographically capable of executing a ruling on that script. Which
  // arbiter mode is configured (trusted-list round-robin, or market's
  // collateral-weighted draw) is irrelevant once a script commitment
  // exists — respecting it is not a policy choice, it is the only
  // outcome that can ever actually work. escrowParticipantKey is
  // deliberately NOT wrapped by EscrowRepository (a satellite table,
  // same deferred-scope decision documented in escrow-repository.ts's own
  // header), so this reads it directly, matching how this file already
  // reads Dispute/DisputeAppealFee via `prisma` rather than a repository.
  private async findCommittedArbiterId(escrowId: string, client: Prisma.TransactionClient = prisma): Promise<string | null> {
    const key = await client.escrowParticipantKey.findUnique({
      where: { escrowId_role: { escrowId, role: 'arbiter' } },
    })
    if (key) return key.participantId
    return this.gen2CommittedArbiterId(escrowId, client)
  }

  // Gen-2 (MULTISIG_TAPROOT): the arbiter is the user whose ruling key is the arbiterRef both parties signed in the
  // escrow's commitment pair. It decides the dispute; it neither votes nor spends. Null when not Gen-2 or not found.
  private async gen2CommittedArbiterId(escrowId: string, client: Prisma.TransactionClient = prisma): Promise<string | null> {
    const escrow = await client.escrow.findUnique({ where: { id: escrowId }, select: { type: true, commitmentPairId: true } })
    if (escrow?.type !== GEN2_RAIL || !escrow.commitmentPairId) return null
    const pair = await client.commitmentPair.findUnique({ where: { id: escrow.commitmentPairId }, select: { arbitration: true } })
    const arbiterRef = (pair?.arbitration as unknown as ArbitrationCommitmentV1 | undefined)?.arbiterRef
    if (!arbiterRef) return null
    const user = await client.user.findUnique({ where: { publicKey: arbiterRef.toLowerCase() }, select: { id: true } })
    return user?.id ?? null
  }

  /** A Gen-2 escrow's arbiter is fixed by its pair: never drawn by the arbitration provider. */
  private async arbiterIsFixedByPair(escrowId: string): Promise<boolean> {
    const escrow = await prisma.escrow.findUnique({ where: { id: escrowId }, select: { type: true } })
    return escrow?.type === GEN2_RAIL
  }

  // Issue #266 — validates/resolves an OpenProof cross-reference
  // descriptor server-side before it is ever persisted; used by both
  // raiseDispute()'s initial evidence array and submitEvidence()'s
  // single descriptor, so the SAME guarantee holds regardless of entry
  // point (a caller could otherwise bypass this check entirely simply
  // by submitting the cross-reference at dispute-creation time instead
  // of via submitEvidence()).
  //
  // "Do not accept caller-supplied hash/provider/URI as authoritative
  // duplicates if OpenProof already owns those facts" (#266's own
  // frozen requirement) is why `uri` is rejected outright alongside
  // `evidenceReferenceId`, rather than silently ignored: OpenProof's
  // EvidenceReference already owns provider/uri/sha256 for this object,
  // so accepting a second, caller-supplied uri here would let a caller
  // forge or misrepresent it.
  //
  // CTO Gate re-gate — production eligibility for NEW writes. Absence
  // of a fabricated evidenceReferenceId is not itself an eligibility
  // rule: before this delta, ANY new `{type, uri, note}` descriptor
  // (including one that is really integrity-bound file/media evidence,
  // just submitted as a bare URI) was silently accepted and persisted.
  // `type` is an arbitrary caller string ('screenshot', 'payment_receipt',
  // whatever) — trusting it to infer "this is/isn't a file" would be
  // exactly the heuristic classification the CTO Gate explicitly
  // forbade (name/extension/URL-shape guessing, all fragile and
  // trivially bypassed). So every NEW raw-uri descriptor now requires an
  // EXPLICIT, non-inferred declaration instead: `externalReference: true`.
  // No flag and no evidenceReferenceId -> rejected outright, never
  // silently accepted as production-eligible. A HISTORICAL descriptor
  // (already persisted before this delta existed) is never touched or
  // reinterpreted by this rule — this function only ever runs on a NEW
  // write, never on data already in `Dispute.evidence`.
  private async resolveEvidenceDescriptor(
    descriptor: Pick<EvidenceDescriptor, 'type' | 'uri' | 'note' | 'evidenceReferenceId' | 'externalReference'>,
    tradeId: string
  ): Promise<Pick<EvidenceDescriptor, 'type' | 'uri' | 'note' | 'evidenceReferenceId' | 'externalReference'>> {
    if (descriptor.evidenceReferenceId) {
      if (descriptor.uri) {
        throw new ValidationError(
          'Evidence descriptor cannot include both uri and evidenceReferenceId — an OpenProof cross-reference is ' +
          'resolved server-side, never combined with a caller-supplied raw URI.'
        )
      }
      if (descriptor.externalReference) {
        throw new ValidationError(
          'Evidence descriptor cannot include both evidenceReferenceId and externalReference — these are the two ' +
          'mutually exclusive classes of new dispute evidence, never both at once.'
        )
      }
      // Lazy require, not a static top-of-file import — proof.service.ts's
      // module graph has real load-time side effects (a live Redis
      // client construction among them, via evidence-provider.ts/
      // timestamp-anchor.ts). A static import would drag that into
      // every test/dev-tool that loads dispute.service.ts even when
      // this cross-reference path is never exercised — the same
      // reasoning common/events/handlers.ts's own QVAC/dispute-service
      // requires already establish in this codebase.
      // eslint-disable-next-line @typescript-eslint/no-var-requires
      const { proofService } = require('../open-proof/proof.service') as typeof import('../open-proof/proof.service')
      await proofService.assertEvidenceReferenceBelongsToTrade(descriptor.evidenceReferenceId, tradeId)
      return { type: descriptor.type, note: descriptor.note, evidenceReferenceId: descriptor.evidenceReferenceId }
    }

    // The production-eligibility rule targets `uri` specifically — a raw
    // pointer is the one shape that could be mistaken for (or used to
    // smuggle in) file/media evidence. A uri-less descriptor (a pure
    // text note, always a valid EvidenceDescriptor shape, unchanged by
    // #266) has nothing that could masquerade as integrity-bound bytes,
    // so it is untouched by this rule either way.
    if (descriptor.uri && !descriptor.externalReference) {
      throw new ValidationError(
        'New dispute evidence with a raw uri must either reference OpenProof (evidenceReferenceId, for ' +
        'integrity-bound file/media evidence) or be explicitly declared as an external/non-file reference ' +
        '(externalReference: true) — a raw uri alone is not production-eligible.'
      )
    }
    // `externalReference: true` with no `uri` is a meaningless
    // declaration — there is nothing being referenced. Rejected
    // explicitly rather than silently accepted as an ambiguous
    // descriptor (CTO Gate re-gate, matrix case C).
    if (descriptor.externalReference && !descriptor.uri) {
      throw new ValidationError(
        'externalReference: true requires a uri — there is nothing to declare as an external reference without one.'
      )
    }
    return { type: descriptor.type, uri: descriptor.uri, note: descriptor.note, externalReference: descriptor.externalReference }
  }

  async raiseDispute(
    tradeId: string,
    raisedBy: string,
    reason: string,
    evidence: Pick<EvidenceDescriptor, 'type' | 'uri' | 'note' | 'evidenceReferenceId' | 'externalReference'>[] = []
  ) {
    // CTO 31 CP081 D1 (GK-1 G0 condition): the same bound as the route schema, enforced for every caller
    // (the route and internal callers such as initiateExpiryRecovery()), before any lookup or effect.
    if (evidence.length > MAX_INITIAL_DISPUTE_EVIDENCE) {
      throw new ValidationError(
        `A dispute can be opened with at most ${MAX_INITIAL_DISPUTE_EVIDENCE} evidence descriptors; ` +
          'attach further evidence one per call via submitEvidence().',
        { code: 'too_big', path: ['evidence'], maximum: MAX_INITIAL_DISPUTE_EVIDENCE, received: evidence.length }
      )
    }

    const trade = await tradeRepository.findById(tradeId)
    if (!trade) throw new NotFoundError('Trade', tradeId)
    if (!trade.escrowId) throw new ValidationError(`Trade ${tradeId} has no escrow to dispute`)

    // CISO Byzantine Rule, applied here too: only the two actual
    // counterparties may raise a dispute on their own trade.
    if (raisedBy !== trade.buyerId && raisedBy !== trade.sellerId) {
      throw new ForbiddenError(`${raisedBy} is not a party to trade ${tradeId}`)
    }

    // Issue #266 — validate/resolve any OpenProof cross-references
    // BEFORE any state-changing call below, so a rejected cross-
    // reference (nonexistent, wrong-scope, or forged uri) never opens a
    // dispute with a half-applied side effect.
    const resolvedEvidence = await Promise.all(
      evidence.map((entry) => this.resolveEvidenceDescriptor(entry, tradeId))
    )

    const escrowId = trade.escrowId
    const { provider } = await this.providerForEscrow(escrowId)

    // Freezes the trade. Issue #238: the Escrow -> DISPUTED claim, its transition and this Dispute row commit
    // together (escrow.service.ts's openDispute()), so a crash can no longer leave a DISPUTED escrow with no
    // Dispute. Fase 7.3.1 §B: a script-committed arbiter identity always wins over the provider's own pick and
    // is written in that same transaction, so a committed rail never has an unassigned window.
    // Security-validation round (2026-07-19, "disputa dupla"): @@unique([tradeId]) on Dispute stays the guard;
    // a P2002 rolls the whole transaction back and is turned into a clean rejection.
    let dispute
    try {
      dispute = await escrowService.openDispute(escrowId, raisedBy, reason, async (tx) =>
        tx.dispute.create({
          data: {
            tradeId,
            escrowId,
            openedBy: raisedBy,
            reason,
            evidence: resolvedEvidence as unknown as object,
            status: 'OPENED',
            arbiterId: await this.findCommittedArbiterId(escrowId, tx),
          },
        })
      )
    } catch (err: any) {
      if (err?.code === 'P2002') {
        throw new ValidationError(`A dispute has already been raised for trade ${tradeId}`)
      }
      throw err
    }

    // assign() is only consulted with no committed arbiter, after the commit (it may read or call outside this
    // database). If this process dies first, recoverUnassignedDisputes() finishes it; until then no ruling or
    // escrow movement can name an arbiter, since both require dispute.arbiterId to equal the actor.
    let arbiterId = dispute.arbiterId
    let updated = dispute
    if (!arbiterId) {
      if (await this.arbiterIsFixedByPair(escrowId)) return updated // Gen-2: no ruling key user found; never drawn
      arbiterId = await this.assignArbiterOnce(dispute, await provider.assign(dispute.id, tradeId))
      updated = (await prisma.dispute.findUnique({ where: { id: dispute.id } })) ?? dispute
      if (!arbiterId) return updated // recoverUnassignedDisputes() assigned and announced it concurrently
    }

    // Notification via pubsub (EventStore, RFC-010) — correlationId =
    // tradeId, the established convention for trade-lifecycle events.
    await eventBus.emit('dispute.opened', {
      disputeId: dispute.id,
      settlementId: escrowId,
      tradeId,
      arbiterId,
      reason,
      triggeredBy: raisedBy,
    }, tradeId)

    return updated
  }

  /**
   * Issue #238 - persists `arbiterId` only while the first-instance dispute is still unassigned. Returns it when
   * this call won, or null when another writer (the live path or recoverUnassignedDisputes()) already assigned
   * one: the persisted arbiter is never replaced, and only the winner announces 'dispute.opened'.
   */
  private async assignArbiterOnce(dispute: { id: string }, arbiterId: string): Promise<string | null> {
    const claim = await prisma.dispute.updateMany({
      where: { id: dispute.id, arbiterId: null, appealRound: 0 },
      data: { arbiterId },
    })
    return claim.count === 1 ? arbiterId : null
  }

  /**
   * Issue #238 - finishes raiseDispute() for a dispute whose opening committed but whose process died before the
   * arbiter was assigned. Same choice as the live path: the script-committed arbiter, else the escrow's own
   * provider; written by assignArbiterOnce(), so an arbiter already persisted (by the live path or an earlier
   * tick) is never replaced. A dispute no provider can staff (no eligible arbiter) stays unassigned, which keeps
   * every ruling and DISPUTED-escrow movement refused, and is reported in `failed` and retried next tick.
   * `graceMs` leaves a live raiseDispute() time to finish first; appeals always carry their panel arbiter.
   */
  async recoverUnassignedDisputes(graceMs = UNASSIGNED_DISPUTE_GRACE_MS): Promise<{ recovered: string[]; failed: Array<{ disputeId: string; error: string }> }> {
    const candidates = await prisma.dispute.findMany({
      where: {
        arbiterId: null,
        appealRound: 0,
        ruling: null,
        status: { in: ['OPENED', 'EVIDENCE_SUBMITTED', 'AUTO_PROPOSED'] },
        createdAt: { lt: new Date(Date.now() - graceMs) },
      },
      orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
      take: UNASSIGNED_DISPUTE_BATCH,
    })
    const recovered: string[] = []
    const failed: Array<{ disputeId: string; error: string }> = []
    for (const dispute of candidates) {
      try {
        const { provider } = await this.providerForEscrow(dispute.escrowId)
        const committed = await this.findCommittedArbiterId(dispute.escrowId)
        if (!committed && (await this.arbiterIsFixedByPair(dispute.escrowId))) continue // Gen-2: never drawn
        const chosen = committed ?? (await provider.assign(dispute.id, dispute.tradeId))
        const arbiterId = await this.assignArbiterOnce(dispute, chosen)
        if (!arbiterId) continue // assigned concurrently; that writer announces it
        await eventBus.emit('dispute.opened', {
          disputeId: dispute.id,
          settlementId: dispute.escrowId,
          tradeId: dispute.tradeId,
          arbiterId,
          reason: dispute.reason,
          triggeredBy: dispute.openedBy,
        }, dispute.tradeId)
        recovered.push(dispute.id)
      } catch (err) {
        failed.push({ disputeId: dispute.id, error: err instanceof Error ? err.message : String(err) })
      }
    }
    return { recovered, failed }
  }

  /**
   * Missão 11 Fase 7.3.3 §D (CTO-selected: Model C + Model A) — the
   * explicit, guided participant recovery action for a MULTISIG escrow
   * whose timelock has genuinely expired (EscrowStatus.EXPIRED — see
   * schema.prisma's own comment and escrow.service.ts's
   * sweepExpiredEscrows()). Deliberately a THIN wrapper around the
   * already-existing raiseDispute() — invents no new authority, no new
   * signature, no new settlement mechanism. Its only real job is the
   * scenario-specific guard raiseDispute() itself doesn't have: requiring
   * the escrow to actually BE expired, and narrowing WHO may invoke it
   * for that specific reason.
   *
   * Authority (Fase 7.3.3 §C's own audit, not assumed): in the EXPIRED
   * state, the SELLER is the only party with real locked collateral at
   * stake — the buyer never paid on-chain and has no completed
   * obligation to enforce yet, so they have no legitimate expiry-recovery
   * claim (the general raiseDispute() endpoint remains available to
   * either party for any OTHER reason, unchanged). This does not
   * apply to a PAYMENT_PENDING escrow (a genuine payment dispute, where
   * the buyer may have the stronger claim) — VALID_TRANSITIONS never
   * lets a PAYMENT_PENDING escrow reach EXPIRED, so that state can never
   * reach this method at all.
   *
   * NO SERVER IMPERSONATION: raisedBy is always the real, authenticated
   * caller — never a fabricated or borrowed identity. NO SERVER CUSTODY
   * OF KEYS: this call persists a Dispute row and assigns an arbiter,
   * exactly like raiseDispute() always has — it never touches a
   * signature or a private key.
   */
  async initiateExpiryRecovery(escrowId: string, raisedBy: string) {
    const escrow = await this.repo.findById(escrowId)
    if (!escrow) throw new NotFoundError('Escrow', escrowId)
    if (escrow.status !== 'EXPIRED') {
      throw new ValidationError(
        `Escrow ${escrowId} is not in EXPIRED status (current: ${escrow.status}) — expiry recovery is only available once this escrow's own timelock has genuinely passed with no cooperative resolution.`
      )
    }

    const trade = await tradeRepository.findById(escrow.tradeId)
    if (!trade) throw new NotFoundError('Trade', escrow.tradeId)
    if (!isPartyOrAgent(asTrustedActor(raisedBy), trade.sellerId)) {
      throw new ForbiddenError(
        `${raisedBy} is not the seller of trade ${trade.id} — expiry recovery for an EXPIRED escrow is a seller-only action, since the seller is the only party with locked collateral at stake in this state.`
      )
    }

    return this.raiseDispute(
      trade.id,
      raisedBy,
      'Escrow timelock expired with no cooperative resolution — seller-initiated expiry recovery (Missão 11 Fase 7.3.3).'
    )
  }

  async getDispute(disputeId: string) {
    const dispute = await prisma.dispute.findUnique({ where: { id: disputeId } })
    if (!dispute) throw new NotFoundError('Dispute', disputeId)
    return dispute
  }

  // UI-audit gap (2026-08-03, sails-ui SLC audit relayed via the parallel
  // UI session): every existing read path here was scoped to a trade
  // party (getDispute by id above still has no participant check, same
  // "escrow.service.ts's getEscrow() is a public read" precedent), but
  // nothing let an arbiter discover which disputes are actually assigned
  // to them — the resolve/appeal/evidence/contest actions above were all
  // real and callable, they just had no corresponding fetch to find a
  // disputeId to call them with. This is that fetch: scoped to the
  // calling participant's own arbiterId only (never an arbitrary
  // `?arbiterId=` from the query string — same "scoped to whoever is
  // actually authenticated, not whoever the caller claims to be" rule
  // trade.service.ts's getTrades()/liquidity.service.ts's getMyOffers()
  // already follow), so this can't be used to enumerate another
  // arbiter's caseload.
  async listForArbiter(arbiterId: string, pagination?: { limit?: number; offset?: number }) {
    const limit = Math.min(Math.max(pagination?.limit ?? DEFAULT_PAGE_LIMIT, 1), MAX_PAGE_LIMIT)
    const offset = Math.max(pagination?.offset ?? 0, 0)

    const where = { arbiterId }

    const [disputes, total] = await Promise.all([
      prisma.dispute.findMany({
        where,
        orderBy: { createdAt: 'desc' },
        take: limit,
        skip: offset,
      }),
      prisma.dispute.count({ where }),
    ])

    return { disputes, total, hasMore: offset + disputes.length < total }
  }

  // Extracted from resolveDispute() (RFC-021 D8, 2026-08-02) so
  // sweepExpiredAutoResolutions() below can reuse the exact same
  // mechanical release/refund + revert-on-failure logic — including the
  // hard-won ordering fix in its own comment — without duplicating it.
  // Shared by both the human-ruling path and the QVAC auto-resolution
  // path; slashing/recordRuling/appeal-fee settlement are NOT here — those
  // are specific to a human arbiter's own track record and stay in
  // resolveDispute() itself.
  // Sails Core Implementation Program M8-R2 (Destination Authority
  // Conformance, disputed rails, 2026-09-11,
  // docs/DESTINATION_AUTHORITY_ARCHITECTURE.md) — `releaseToAddress`/
  // `refundToAddress` REMOVED from this method's own parameters (unlike
  // the public `resolveDispute()`, this is a private method with exactly
  // one call site — resolveDispute() itself — so removing them here is a
  // safe, non-breaking, purely internal cleanup, not the "large
  // mechanical rename" that same public method's own comment explains
  // for why ITS signature stays unchanged). This method now always lets
  // `escrowService`'s own `resolvePayoutAddress()` resolve each
  // beneficiary's destination from their registered `PayoutAddress` —
  // exactly the same beneficiary-controlled, durably-bound-at-initiate-
  // time path M8-R2's cooperative-release fix already proved correct
  // (tests/escrowPendingReleaseDestinationBinding.test.ts), now reached
  // by every rail this method still handles (LIGHTNING_HODL/
  // SAFE_GUARD_EVM/WDK_USDT_EVM/MOCK — MULTISIG has used
  // `applyRulingCoreAuthoritative()` exclusively since M8-R). An
  // arbiter's ruling decides economic disposition only; it never again
  // carries any destination-authority channel for these rails either.
  private async recordGen2Ruling(dispute: { id: string; escrowId: string }, ruling: DisputeRuling, arbiterId: string, authority: { authoritySignature: string; authorityIssuedAt: Date }) {
    return prisma.$transaction(async (tx) => {
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${economicDispositionLockKey(dispute.id)})::bigint)`
      const escrowNow = await tx.escrow.findUnique({ where: { id: dispute.escrowId }, select: { status: true } })
      if (escrowNow?.status !== 'DISPUTED') {
        throw new EscrowError(`Ruling ${ruling} for dispute ${dispute.id} refused: escrow ${dispute.escrowId} is ${escrowNow?.status ?? 'missing'}, not DISPUTED.`)
      }
      const claim = await tx.dispute.updateMany({
        where: { id: dispute.id, status: { not: 'RESOLVED' }, arbiterId },
        data: { status: 'RESOLVED', ruling, resolvedAt: new Date(), resolution: 'RULING', authoritySignature: authority.authoritySignature, authorityIssuedAt: authority.authorityIssuedAt, authorityBuyerBps: null, authorityDecisionVersion: 2 },
      })
      if (claim.count === 0) throw new ValidationError(`Dispute ${dispute.id} is no longer authorized for a ruling from ${arbiterId}.`)
      return tx.dispute.findUniqueOrThrow({ where: { id: dispute.id } })
    })
  }

  private async applyRuling(
    dispute: { id: string; escrowId: string; tradeId: string; status: string },
    ruling: DisputeRuling,
    triggeredBy: string,
    splitBuyerBps?: number,
    // Missão 13 Fase 2 — present only for a caller that has already
    // independently verified an authority decision (resolveDispute()).
    // Never populated by anything else — in particular,
    // sweepExpiredAutoResolutions() (below) no longer calls this method
    // at all, exactly because it has no verified authority to attach.
    authority?: { authoritySignature: string; authorityIssuedAt: Date; authorityBuyerBps: number | null }
  ) {
    // Real bug found by tests/fullTradeLifecycle.test.ts (end-to-end
    // chain, added investigating the CTO-role "validate the full flow"
    // follow-up): this used to call escrowService.releaseFunds()/
    // refundFunds() BEFORE marking the Dispute RESOLVED below. Those
    // calls emit settlement.escrow.released/refunded, which
    // common/events/handlers.ts reacts to with RFC-007 D8/D9's
    // dispute-aware branch — a query for a Dispute row with
    // `status: 'RESOLVED'` on this exact tradeId. That query always
    // raced this function's own not-yet-run update() below and lost:
    // every disputed resolution was silently scored as an ordinary
    // no-dispute outcome (both parties POSITIVE/NEUTRAL) instead of the
    // asymmetric win/loss RFC-007 D8/D9 specifies. Fixed by marking
    // RESOLVED first; if the fund movement then fails, the ruling is
    // reverted rather than left claiming a resolution that never
    // actually moved funds.
    //
    // ADR-005 §10 — this used to be an unconditional `prisma.dispute.update()`
    // by id alone: the exact "old-arbiter in-flight race" family ADR-005
    // requires closed. resolveDispute()'s own top-level check (dispute.status
    // !== 'RESOLVED' && dispute.arbiterId === arbiterId) read the row BEFORE
    // this method was ever called — a concurrent appeal() landing between
    // that read and this write could previously still let a stale arbiter's
    // ruling commit RESOLVED over a dispute appeal() had already reassigned.
    // Now: the same `economic-disposition:<disputeId>` lock scope appeal()
    // and the Economic Disposition Commit Gate use (ADR-005 §3) serializes
    // this write too, and the write itself is a conditional claim re-checked
    // AFTER acquiring the lock — never a bare re-use of the pre-lock read.
    const updated = await prisma.$transaction(async (tx) => {
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${economicDispositionLockKey(dispute.id)})::bigint)`

      const claim = await tx.dispute.updateMany({
        where: { id: dispute.id, status: { not: 'RESOLVED' }, arbiterId: triggeredBy },
        data: {
          status: 'RESOLVED',
          ruling,
          resolvedAt: new Date(),
          resolution: 'RULING',
          ...(authority
            ? {
                authoritySignature: authority.authoritySignature,
                authorityIssuedAt: authority.authorityIssuedAt,
                authorityBuyerBps: authority.authorityBuyerBps,
              }
            : {}),
        },
      })
      if (claim.count === 0) {
        throw new ValidationError(
          `Dispute ${dispute.id} is no longer authorized for a ruling from ${triggeredBy} — its economic disposition authority ` +
          'has already changed (resolved, appealed, or reassigned) since this ruling was requested.'
        )
      }
      const row = await tx.dispute.findUnique({ where: { id: dispute.id } })
      if (!row) throw new NotFoundError('Dispute', dispute.id)
      // D9 (Gatekeeper 6687229129) - refused before anything is written: a WDK transfer of ANOTHER disposition that may
      // have moved this escrow's funds (an escrow reopened by the old rollback) makes this ruling unexecutable, so it
      // is never committed and no crash can leave it RESOLVED for recoverMissingRulingFinalization() to count.
      // While the escrow is DISPUTED nobody owns its claim, and only a claim owner creates attempts.
      const own: WdkTransferOperationType[] = ruling === 'SPLIT' ? ['SPLIT_BUYER', 'SPLIT_SELLER'] : [ruling]
      const other = await wdkTransferAttemptRepository.findPotentiallySent(dispute.escrowId, OUTBOUND_OPERATION_TYPES.filter((o) => !own.includes(o)), tx)
      if (other) {
        throw new EscrowError(`Ruling ${ruling} for dispute ${dispute.id} refused: WDK ${other.operationType} attempt ${other.id} is ${other.status}, so this escrow's funds may already have moved. No other disposition may start until that attempt is reconciled.`)
      }
      // #585 P1-A - a potentially-sent SPLIT leg is kept as this ruling's execution (D8), so it must be this ruling's
      // own leg: the amount splitFunds() computes for its buyerBps, to the party's payout address. A leg of another
      // allocation (an escrow reopened by the old rollback) would settle, and finalize, a split nobody authorized.
      if (ruling === 'SPLIT' && splitBuyerBps !== undefined && await wdkTransferAttemptRepository.findPotentiallySent(dispute.escrowId, own, tx)) {
        const escrow = await tx.escrow.findUniqueOrThrow({ where: { id: dispute.escrowId }, select: { lockedAmount: true, asset: true } })
        const trade = await tradeRepository.findById(dispute.tradeId)
        if (!trade) throw new NotFoundError('Trade', dispute.tradeId)
        const amounts = splitLegAmounts(escrow.lockedAmount.toString(), splitBuyerBps)
        for (const [leg, participantId, amount] of [['SPLIT_BUYER', trade.buyerId, amounts.buyer], ['SPLIT_SELLER', trade.sellerId, amounts.seller]] as const) {
          const destination = await resolvePayoutAddress(undefined, participantId, escrow.asset as AssetType)
          const foreign = await tx.wdkTransferAttempt.findFirst({ where: { escrowId: dispute.escrowId, operationType: leg, status: { in: POTENTIALLY_SENT_STATUSES }, NOT: { destination, amount } } })
          if (foreign) {
            throw new EscrowError(`Ruling SPLIT for dispute ${dispute.id} refused: WDK ${leg} attempt ${foreign.id} is ${foreign.status} (${foreign.amount.toString()} to ${foreign.destination}) and is not this ruling's own ${leg} (${amount} to ${destination}), so this escrow's funds may already have moved under another allocation. No ruling may start until that attempt is reconciled.`)
          }
        }
      }
      // D10 P1 / D11-R - a ruling is recorded only while its escrow is DISPUTED: raiseDispute() freezes it there before
      // the dispute exists and only a disposition moves it on. Any other status (settled by an earlier round, never
      // frozen) is refused here, before anything is written, rather than failing after the commit.
      const escrowNow = await tx.escrow.findUnique({ where: { id: dispute.escrowId }, select: { status: true } })
      if (escrowNow && escrowNow.status !== 'DISPUTED') {
        throw new EscrowError(`Ruling ${ruling} for dispute ${dispute.id} refused: escrow ${dispute.escrowId} is ${escrowNow.status}, not DISPUTED, so this ruling cannot execute.`)
      }
      return row
    })

    // One implementation of the ruling's undo, used both inside the escrow claim's own revert transaction (D9) and
    // below for a failure before any claim.
    const revertRuling = (tx: Prisma.TransactionClient) => tx.dispute.updateMany({
      where: {
        id: dispute.id,
        status: 'RESOLVED',
        ruling,
        arbiterId: triggeredBy,
        appealRound: updated.appealRound,
        ...(authority ? { authoritySignature: authority.authoritySignature } : {}),
      },
      data: {
        status: dispute.status as DisputeStatus,
        ruling: null,
        resolvedAt: null,
        resolution: null,
        // Missão 13 Fase 2 — a reverted ruling never leaves a verified
        // authority decision attached to a dispute that in fact never
        // settled; the arbiter must re-submit (their real decision may
        // legitimately change once the underlying failure is understood).
        ...(authority ? { authoritySignature: null, authorityIssuedAt: null, authorityBuyerBps: null, authorityDecisionVersion: null } : {}),
      },
    })
    // #585 P1-B - set once the escrow helper has reverted this ruling with its claim: the catch below must not revert
    // it again, because by then a resubmission of the same decision may own the identical RESOLVED row.
    let rolledBack = false
    const rollback = { lockKey: economicDispositionLockKey(dispute.id), revert: async (tx: Prisma.TransactionClient) => { await revertRuling(tx); rolledBack = true } }

    try {
      // Second real bug found while building SPLIT (RFC-021 D9,
      // 2026-08-02) — see escrowService.isSignatureCollectionType()'s own
      // comment for the full story: MULTISIG/LIGHTNING_HODL/SAFE_GUARD_EVM
      // escrows need the client-signature-collection flow
      // (initiateRelease/initiateRefund/initiateSplit), not the direct
      // releaseFunds()/refundFunds()/splitFunds() calls those types'
      // providers throw "not directly callable" from. Applies uniformly to
      // all three rulings now, not just the new one.
      const escrow = await this.repo.findById(dispute.escrowId)
      if (!escrow) throw new NotFoundError('Escrow', dispute.escrowId)
      const needsSignatureCollection = escrowService.isSignatureCollectionType(escrow.type)

      // M8-R2 — every call below passes `undefined` where a destination
      // parameter exists, on purpose: escrowService's own
      // resolvePayoutAddress() (escrow-lifecycle.ts) then always resolves
      // the beneficiary's registered PayoutAddress, exactly the same
      // beneficiary-controlled path the cooperative release fix already
      // proved durably-bound-before-signing and rotation/retry-immune.
      // This ruling decided WHO is entitled and HOW MUCH — never WHERE.
      if (ruling === 'RELEASE') {
        if (needsSignatureCollection) {
          // Issue #254B - the pending operation freezes the disputeId itself (see
          // initiateSignatureCollectionCore()), so nothing is threaded through this call.
          await escrowService.initiateRelease(dispute.escrowId, undefined, triggeredBy)
        } else {
          // Issue #254 - dispute.id is real, immutable, generation-scoped provenance: it travels with
          // the settlement.escrow.released event itself, so a later appeal() mutating Dispute can never
          // retroactively change what this specific release meant.
          await escrowService.releaseFunds(dispute.escrowId, undefined, triggeredBy, dispute.id, rollback)
        }
      } else if (ruling === 'REFUND') {
        if (needsSignatureCollection) {
          await escrowService.initiateRefund(dispute.escrowId, triggeredBy, undefined)
        } else {
          await escrowService.refundFunds(dispute.escrowId, triggeredBy, dispute.id, rollback)
        }
      } else if (ruling === 'SPLIT') {
        // RFC-021 D9 — the third §1.9 option finally has a real settlement
        // action, for the escrow types that can actually represent a
        // partial payout (MOCK, WDK_USDT_EVM, MULTISIG). SAFE_GUARD_EVM's
        // immutable Guard contract and LIGHTNING_HODL's fixed-leaf
        // VtxoScript each have a real, provider-specific reason they
        // can't — see their own buildUnsignedSplit() overrides — surfaced
        // here as a normal thrown error (reverting this ruling below), not
        // silently no-op'd. Buyer and seller destinations are resolved
        // INDEPENDENTLY, each from their own registered PayoutAddress
        // (escrowService.initiateSplit()/splitFunds()'s own two separate
        // resolvePayoutAddress() calls) — never collapsed into one value.
        if (splitBuyerBps === undefined) {
          throw new ValidationError('SPLIT requires splitBuyerBps')
        }
        if (needsSignatureCollection) {
          await escrowService.initiateSplit(dispute.escrowId, undefined, undefined, splitBuyerBps, triggeredBy)
        } else {
          await escrowService.splitFunds(dispute.escrowId, undefined, undefined, splitBuyerBps, triggeredBy, rollback)
        }
      }
    } catch (err) {
      // CTO Gate R2 (#222) finding R2-1 — this revert used to be an
      // unconditional `prisma.dispute.update()` by id alone, running
      // AFTER the resolve-write's own lock already released (the provider
      // call above is real I/O and must never run while holding a DB
      // advisory lock). That left a genuine window: the resolve-write
      // commits RESOLVED, the lock releases, the provider call begins,
      // a concurrent appeal() acquires the SAME lock and advances the
      // dispute to a newer generation, the provider call then fails, and
      // this catch's unconditional update would stomp the newer
      // generation's status/arbiter/ruling back to this call's own
      // pre-resolve values — exactly the "old authority overwrites newer
      // generation" defect ADR-005 exists to prevent, now via the
      // rollback path instead of the primary write path.
      //
      // Fixed the same way the resolve-write itself was: re-acquire the
      // `economic-disposition:<disputeId>` lock and revert via a
      // conditional claim that proves the row is STILL exactly the
      // generation this call committed (status/ruling/arbiter/appealRound,
      // plus the signed authority identity when one was verified) before
      // touching it. If a newer generation already won — appeal()
      // serialized first — this revert does nothing at all: the newer
      // generation's own state stands, and this call's own (now
      // irrelevant) provider failure is still reported to the caller.
      //
      // Once the provider has executed there is nothing to revert: the ruling
      // authorized a real settlement and its outcome handlers read it, and
      // recoverMissingRulingFinalization() owns the finalization skipped by this throw.
      if (err instanceof SettlementExecutedError || err instanceof SettlementResultConflictError) throw err
      // After a claim this already ran atomically with the claim's revert (D9): only a failure before it reverts here.
      if (!rolledBack) await prisma.$transaction(async (tx) => {
        await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${rollback.lockKey})::bigint)`
        await revertRuling(tx)
        // A count of 0 here means a newer generation already won — never
        // logged as an error and never retried: the correct outcome IS
        // "do nothing," not a failure of the revert itself.
      })
      throw err
    }

    await eventBus.emit('dispute.resolved', {
      disputeId: dispute.id,
      settlementId: dispute.escrowId,
      tradeId: dispute.tradeId,
      ruling,
      triggeredBy,
    }, dispute.tradeId)

    return updated
  }

  /**
   * Sails Core Implementation Program M8-R (Live Dispatch Retry) — the
   * Core-authoritative replacement for `applyRuling()` above, used ONLY
   * for MULTISIG (`docs/DESTINATION_AUTHORITY_ARCHITECTURE.md`,
   * `docs/M8_DISPATCH_GATE_FINDINGS.md`). LIGHTNING_HODL/SAFE_GUARD_EVM/
   * MOCK/WDK_USDT_EVM disputes remain on `applyRuling()` — this mission's
   * own scope was Mission13 MULTISIG disputed settlement, no other rail
   * (mission §2/§38); it deliberately did not touch `applyRuling()`.
   * **Note (M8-R2, 2026-09-11):** `applyRuling()` is no longer
   * byte-for-byte what it was here — a later, separate mission extended
   * Destination Authority conformance (never Economic Disposition
   * Authority/dispatch semantics, which stay exactly as M8-R left them)
   * to the four rails `applyRuling()` still handles. See its own header
   * comment for that mission's full scope.
   *
   * `releaseToAddress`/`refundToAddress` are DELIBERATELY ABSENT from
   * this method's parameters — see `resolveDispute()`'s own comment for
   * why they remain accepted-but-inert at that call site rather than
   * being removed from the public route/SDK surface.
   *
   * Ordering (mission §13, proofs P19-P22): durable semantic commit
   * (attribution + Outcome + destination snapshot, one Postgres
   * transaction, `commitAuthoritativeDisputeRuling()`) STRICTLY
   * PRECEDES dispatch-eligibility evaluation, which STRICTLY PRECEDES
   * calling any settlement action. The eligibility check re-loads the
   * record from the database (`assertDisputeDispatchEligible()`) rather
   * than reusing anything built in this call stack — proving persistence
   * governs, not transient request memory.
   */
  private async applyRulingCoreAuthoritative(
    dispute: { id: string; escrowId: string; tradeId: string; status: string; appealRound: number },
    payload: AuthorityDecisionPayload,
    authoritySignature: string,
    resolvedArbiterPublicKeyHex: string,
    buyerId: string,
    sellerId: string,
    lockedAmount: Prisma.Decimal,
    asset: AssetType,
  ) {
    const totalUnits = lockedAmount.times(1e8).toFixed(0)
    const commitResult = await commitAuthoritativeDisputeRuling(
      dispute, payload, authoritySignature, resolvedArbiterPublicKeyHex, totalUnits, asset, buyerId, sellerId,
    )
    if (!commitResult.committed) {
      if (commitResult.reason === 'NOT_ATTRIBUTED') {
        throw new ForbiddenError(
          `Authority decision signature does not verify against ${payload.authorityId}'s registered public key for dispute ${dispute.id} — ` +
          'refusing to execute a discretionary settlement attributed to an authorization that cannot be independently verified (INV-12).'
        )
      }
      throw new ValidationError(`Dispute ${dispute.id} is already resolved`)
    }

    try {
      await assertDisputeDispatchEligible(dispute.escrowId, dispute.appealRound)
      const buyerDestination = commitResult.destinations.find((d) => d.beneficiary === buyerId)?.destination
      const sellerDestination = commitResult.destinations.find((d) => d.beneficiary === sellerId)?.destination

      // Issue #239 (A-1) - this ruling's own supersession grant, built from exactly what the guarded update above
      // committed (dispute-outcome.ts). It is the only way the dispatch may replace a cooperative round that is not
      // fully signed; initiateSignatureCollectionCore() re-validates it against the database under the escrow lock.
      const supersession = issueRulingSupersessionGrant({
        id: dispute.id, appealRound: dispute.appealRound, arbiterId: payload.authorityId, ruling: payload.outcome,
        authoritySignature, authorityIssuedAt: new Date(payload.issuedAt), status: 'RESOLVED',
      })
      // The round is checked against this ruling's recorded outcome before it is stored (initiateSignatureCollectionCore()).
      if (payload.outcome === 'RELEASE') {
        await escrowService.initiateRelease(dispute.escrowId, buyerDestination, payload.authorityId, supersession)
      } else if (payload.outcome === 'REFUND') {
        // M8-RF (Destination Consistency) — sellerDestination is the
        // seller's OWN historical DestinationBinding, already resolved
        // and committed atomically with the Outcome above
        // (commitAuthoritativeDisputeRuling() -> resolveBeneficiaryDestination()).
        // Passing it here (previously silently dropped) is what makes
        // the real Bitcoin translation match what the Outcome already
        // authorized — never re-derived from the seller's multisig
        // signing key, never re-read from current PayoutAddress state.
        await escrowService.initiateRefund(dispute.escrowId, payload.authorityId, sellerDestination, supersession)
      } else {
        await escrowService.initiateSplit(dispute.escrowId, buyerDestination, sellerDestination, payload.buyerBps!, payload.authorityId, supersession)
      }
    } catch (err) {
      // Logged here: it is not rethrown when the ruling turns out complete, nor when the undo itself fails.
      log.error({ msg: 'a step after the ruling was committed failed', escrowId: dispute.escrowId, disputeId: dispute.id, error: err instanceof Error ? err.name : typeof err, code: (err as { code?: unknown } | null)?.code })
      if (!(await this.undoRulingWithoutRound(dispute, payload, authoritySignature))) throw err
    }

    await eventBus.emit('dispute.resolved', {
      disputeId: dispute.id,
      settlementId: dispute.escrowId,
      tradeId: dispute.tradeId,
      ruling: payload.outcome,
      triggeredBy: payload.authorityId,
    }, dispute.tradeId)

    return prisma.dispute.findUnique({ where: { id: dispute.id } })
  }

  /**
   * A step after the ruling was committed failed. The ruling and its recorded outcome are undone together, and only while
   * nothing depends on them. True: the round of this very ruling exists and matches its outcome, so the ruling is complete.
   * Locks: the escrow's, then the dispute's, as the round's own write takes them. (escrow.service.ts takes them the other
   * way round, on the rails that move funds directly; MULTISIG never goes through there.)
   */
  private async undoRulingWithoutRound(dispute: { id: string; escrowId: string; status: string; appealRound: number }, payload: AuthorityDecisionPayload, authoritySignature: string): Promise<boolean> {
    return withEscrowFundingLock(dispute.escrowId, async (tx) => {
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${economicDispositionLockKey(dispute.id)})::bigint)`
      const committed = { disputeId: dispute.id, rulingAppealRound: dispute.appealRound, rulingArbiterId: payload.authorityId, rulingOutcome: payload.outcome, rulingAuthoritySignature: authoritySignature }
      const live = await tx.dispute.findUnique({ where: { id: dispute.id } })
      if (!rulingInForce(live, committed)) return false // a newer generation already won: its state stands

      const round = await tx.escrowPendingTransaction.findUnique({ where: { escrowId: dispute.escrowId } })
      if (round && rulingInForce(live, round)) {
        const row = await loadDisputeRulingRecord(dispute.escrowId, dispute.appealRound, tx)
        const outcome = row?.outcomeContent ? fromDisputeRulingRow(row).outcome : undefined
        const check = outcome && validateTranslatedOutputsAgainstOutcome(round.unsignedPsbtBase64, outcome, networkFor(config.multisig.network), round.minerFeeSats ?? undefined)
        if (check?.ok) return true
        log.error({ msg: 'DISPUTE_ROUND_MISMATCH: the stored round does not match the ruling - ruling and round kept, manual review', escrowId: dispute.escrowId, disputeId: dispute.id, pendingTransactionId: round.id, mismatches: check?.mismatches.length })
        return false
      }
      const escrow = await tx.escrow.findUnique({ where: { id: dispute.escrowId }, select: { status: true } })
      if (escrow?.status !== 'DISPUTED' || (await tx.economicDispositionAuthorization.count({ where: { disputeId: dispute.id } }))) return false // its execution started

      await tx.dispute.update({
        where: { id: dispute.id },
        data: { status: dispute.status as DisputeStatus, ruling: null, resolvedAt: null, resolution: null, authoritySignature: null, authorityIssuedAt: null, authorityBuyerBps: null, authorityDecisionVersion: null },
      })
      await revertDisputeRulingRecord(dispute.escrowId, dispute.appealRound, tx)
      return false
    })
  }

  async resolveDispute(
    disputeId: string,
    arbiterId: string,
    ruling: DisputeRuling,
    // Buyer's payout address for RELEASE/SPLIT. Optional as of
    // 2026-08-04 (BACKLOG.md's "Participant payout address" gap,
    // closed): if omitted, escrowService.releaseFunds()/splitFunds()'s
    // own resolvePayoutAddress() falls back to the buyer's registered
    // PayoutAddress for the escrow's asset, throwing its own clear error
    // only if neither exists — this method no longer pre-validates
    // presence, since "missing" is no longer necessarily an error.
    //
    // @deprecated for EVERY rail (Sails Core Implementation Program
    // M8-R, 2026-08-30, extended M8-R2, 2026-09-11 —
    // docs/DESTINATION_AUTHORITY_ARCHITECTURE.md). This value is now
    // COMPLETELY INERT regardless of escrow type — the beneficiary's own
    // registered PayoutAddress is the ONLY destination that governs
    // execution (Economic Disposition Authority — this ruling's own
    // outcome/bps — is distinct from Destination Authority, which
    // belongs to the beneficiary alone, never the arbiter's own
    // request). For MULTISIG this is snapshotted atomically into the
    // durable authoritative Outcome (`applyRulingCoreAuthoritative()`);
    // for LIGHTNING_HODL/SAFE_GUARD_EVM/WDK_USDT_EVM/MOCK it's resolved
    // fresh at settlement time by `applyRuling()`'s own unchanged
    // `resolvePayoutAddress()` fallback — different mechanism, same
    // property (never the arbiter's own supplied value). Deliberately
    // NOT removed from this signature: this SDK is workspace-internal
    // and unpublished, but 61+ files (SDK, e2e tests, examples, unit
    // tests) already call this method positionally — eliminating the
    // parameter outright would be a large, purely mechanical rename
    // exercise disproportionate to what either mission's own bounded
    // mandate requires, and it would not have made the destination MORE
    // authoritative, only differently shaped. Ambiguity is closed the
    // way M8-R's own §5 required: not silently — see
    // tests/destinationAuthorityDisputedRails.test.ts's own "arbiter-
    // supplied destination is ignored" cases, covering all five rails.
    // **Correction, M8-R2:** the prior text here read "Still fully
    // authoritative for LIGHTNING_HODL/SAFE_GUARD_EVM disputes
    // (unmigrated, out of this mission's scope)" — no longer true, and
    // its own citation of `tests/disputeOutcomeMultisig.test.ts` was
    // already stale before this correction (no file by that exact name
    // exists in this repository).
    releaseToAddress: string | undefined,
    // RFC-021 D9 (2026-08-02) — seller's payout address for SPLIT only
    // (mirrors releaseToAddress's buyer role), same fallback as above.
    // splitBuyerBps has no such fallback — it's a ruling decision, not an
    // address, so it's still required up front for SPLIT.
    //
    // @deprecated for every rail — see releaseToAddress's own comment above; identical status.
    refundToAddress: string | undefined,
    splitBuyerBps: number | undefined,
    // Missão 13 Fase 2 — INV-12 closure. Required, never optional: the
    // caller-supplied `arbiterId` above is only an identity CLAIM,
    // authenticated no more strongly than the session token that made
    // this HTTP request — exactly the gap Missão 12/13 found (the
    // "record of decision" lived only in this server's own database,
    // never independently checkable). `authoritySignature` must verify
    // against `arbiterId`'s own already-registered `User.publicKey`
    // (arbitration-authority.ts, the same Ed25519 identity every
    // participant already has — no new key type) over the EXACT economic
    // disposition being requested here. `authorityIssuedAt` is the
    // client-signed timestamp bound into that same signature — passed
    // separately because it must be supplied verbatim to reconstruct the
    // canonical string that was actually signed.
    authoritySignature: string,
    authorityIssuedAt: string,
    // 2: the decision is bound to the escrow's funding outpoint (arbitration-authority.ts). Required, and only accepted,
    // for an escrow with signed payout destinations; omitted keeps the original decision for every other escrow.
    authorityDecisionVersion?: 2
  ) {
    const dispute = await prisma.dispute.findUnique({ where: { id: disputeId } })
    if (!dispute) throw new NotFoundError('Dispute', disputeId)
    if (dispute.status === 'RESOLVED') {
      throw new ValidationError(`Dispute ${disputeId} is already resolved`)
    }
    if (dispute.arbiterId !== arbiterId) {
      throw new ForbiddenError(`${arbiterId} is not the arbiter assigned to dispute ${disputeId}`)
    }

    if (ruling === 'SPLIT' && splitBuyerBps === undefined) {
      throw new ValidationError('splitBuyerBps is required when ruling is SPLIT')
    }

    // FAIL CLOSED — no path below this point ever falls back to trusting
    // the bare `ruling`/`arbiterId` request body on its own. Missão 13
    // Fase 2 Task 12's own explicit prohibition: "no fallback to DB
    // assertion... if signature missing, trust stored outcome" is exactly
    // the violation this closes.
    const authority = await prisma.user.findUnique({ where: { id: arbiterId } })
    if (!authority) throw new NotFoundError('User', arbiterId)

    const escrowForBranch = await this.repo.findById(dispute.escrowId)
    if (!escrowForBranch) throw new NotFoundError('Escrow', dispute.escrowId)
    // No fallback between versions: a new escrow takes only a v2 decision naming its own funding outpoint.
    const gen2 = escrowForBranch.type === GEN2_RAIL
    const v2 = payoutRecordsApply(escrowForBranch) || gen2
    if (gen2 && ruling === 'SPLIT') throw new ValidationError(`Escrow ${dispute.escrowId} is a Gen-2 escrow: its script has no split path, so only RELEASE or REFUND can be decided`)
    // Refused before the decision is recorded, and again when the spend is built.
    if (ruling !== 'REFUND' && depositIsRefundOnly(escrowForBranch)) throw refundOnlyRefusal(`Escrow ${dispute.escrowId}`)
    if (v2 !== (authorityDecisionVersion === 2)) {
      throw new ValidationError(v2
        ? `Escrow ${dispute.escrowId} requires an authority decision v2 bound to its funding outpoint`
        : `Authority decision v2 applies only to escrows with signed payout destinations; escrow ${dispute.escrowId} has none`)
    }
    if (v2 && (!escrowForBranch.txLockId || escrowForBranch.txLockVout === null || escrowForBranch.txLockVout === undefined)) {
      throw new ValidationError(`Escrow ${dispute.escrowId} has no recorded funding outpoint: no decision can bind to it yet`)
    }
    // A V2 commitment pair names the ruling key both parties signed (arbiterRef): no other registered arbiter can rule.
    // V1 pairs are refused at creation; they exist only as earlier records and keep the arbiter assignment alone.
    const pair = escrowForBranch.commitmentPairId
      ? await prisma.commitmentPair.findUnique({ where: { id: escrowForBranch.commitmentPairId }, select: { trade: true, arbitration: true } })
      : null
    // A Gen-2 escrow always binds its ruling key this way, whatever the version of its trade commitment.
    if (gen2 && !pair) throw new ForbiddenError(`Escrow ${dispute.escrowId} is a Gen-2 escrow without a commitment pair: no ruling key to check`)
    if (pair && (gen2 || isTradeCommitmentV2(pair.trade as unknown as TradeCommitmentV1))) {
      const arbiterRef = (pair.arbitration as unknown as ArbitrationCommitmentV1).arbiterRef
      if (!authority.publicKey || authority.publicKey.toLowerCase() !== arbiterRef) {
        throw new ForbiddenError(`${arbiterId}'s ruling key is not the arbiter key committed in escrow ${dispute.escrowId}'s commitment pair`)
      }
    }

    const payload: AuthorityDecisionPayload = {
      disputeId,
      escrowId: dispute.escrowId,
      appealRound: dispute.appealRound,
      authorityId: arbiterId,
      outcome: ruling,
      buyerBps: ruling === 'SPLIT' ? splitBuyerBps! : null,
      issuedAt: authorityIssuedAt,
      ...(v2 ? { version: 2 as const, outpoint: `${escrowForBranch.txLockId}:${escrowForBranch.txLockVout}` } : {}),
    }
    const sigValid = verifyAuthorityDecisionSignature(payload, authoritySignature, authority.publicKey)
    if (!sigValid) {
      throw new ForbiddenError(
        `Authority decision signature does not verify against ${arbiterId}'s registered public key for dispute ${disputeId} — ` +
        'refusing to execute a discretionary settlement attributed to an authorization that cannot be independently verified (INV-12).'
      )
    }
    // Execution-correspondence boundary (Missão 13 Fase 2 Task 13) — the
    // single place every path that attributes a disposition to a
    // discretionary authority checks it, before any settlement call.
    // Here `payload` IS `requested` (they were built from the same
    // values) — the check still runs so this remains the one function
    // every caller goes through, not a special-cased inline comparison.
    assertExecutionMatchesAuthorization(payload, payload)

    // Sails Core Implementation Program M8-R — Mission13 MULTISIG
    // disputed settlement only (mission §2/§38: "no other rail").
    // LIGHTNING_HODL/SAFE_GUARD_EVM/MOCK/WDK_USDT_EVM disputes fall
    // through to applyRuling() below — this remains a deliberate, narrow
    // routing boundary (docs/DESTINATION_AUTHORITY_ARCHITECTURE.md §16),
    // but as of M8-R2 (2026-09-11) both branches now equally ignore any
    // caller-supplied releaseToAddress/refundToAddress for destination
    // purposes — see applyRuling()'s own updated header comment.
    let updated
    if (gen2) {
      // The decision is recorded; nothing moves here. The favoured party and two of the three operators sign its one
      // spend later (gen2-spend.service.ts); the escrow stays DISPUTED until that spend is broadcast.
      updated = await this.recordGen2Ruling(dispute, ruling, arbiterId, { authoritySignature, authorityIssuedAt: new Date(authorityIssuedAt) })
    } else if (escrowForBranch.type === 'MULTISIG') {
      const trade = await tradeRepository.findById(dispute.tradeId)
      if (!trade) throw new NotFoundError('Trade', dispute.tradeId)
      updated = await this.applyRulingCoreAuthoritative(
        dispute,
        payload,
        authoritySignature,
        authority.publicKey,
        trade.buyerId,
        trade.sellerId,
        // A refund-only deposit goes back at its recorded value, not at the amount the parties agreed on.
        new Prisma.Decimal(depositIsRefundOnly(escrowForBranch) ? escrowForBranch.fundedAmount! : escrowForBranch.lockedAmount),
        escrowForBranch.asset as AssetType,
      )
    } else {
      // M8-R2 — releaseToAddress/refundToAddress deliberately NOT passed
      // through: applyRuling() no longer accepts them at all (see its own
      // header comment). Still accepted by this public method's own
      // signature below for source compatibility; still inert now for
      // every rail, not just MULTISIG.
      updated = await this.applyRuling(
        dispute,
        ruling,
        arbiterId,
        splitBuyerBps,
        { authoritySignature, authorityIssuedAt: new Date(authorityIssuedAt), authorityBuyerBps: payload.buyerBps }
      )
    }

    await this.finalizeResolveDispute(dispute, arbiterId, ruling)
    return updated
  }

  /**
   * The post-settlement bookkeeping shared by BOTH the Core-authoritative
   * (MULTISIG) and legacy (`applyRuling()`) paths — arbiter track record,
   * appeal-slashing, and appeal-fee settlement.
   *
   * Issue #253 - previously this ran as a plain sequence of independent, non-idempotent writes with no
   * durable identity of its own: a crash strictly after resolveDispute()'s own RESOLVED write committed
   * but before this method finished left rulingsTotal/rulingsOverturned/collateral/reputation/appeal-fee
   * bookkeeping silently, permanently missing - and, unlike every other completion path in this codebase,
   * nothing could ever retry it (resolveDispute()'s own top-of-method guard rejects a dispute that is
   * already RESOLVED, so a caller retry never reaches this method again). Now wrapped in ONE atomic
   * claim+effect transaction, reusing the SAME event_projection_claims identity applyEventProjectionOnce()
   * already provides for durable-event-sourced projections (handlers.ts) - keyed here on
   * (disputeId, 'dispute.ruling-finalized', String(appealRound)) instead of a durable eventId, since this
   * bookkeeping is driven directly by a synchronous service call, not an event handler. (disputeId,
   * appealRound) is a real, immutable "one ruling occurred for this dispute at this generation" identity -
   * a later appeal() moves to a NEW appealRound, never reusing this one. recoverMissingRulingFinalization()
   * below is the discovery/recovery mechanism: it finds RESOLVED disputes with no claim for their current
   * (id, appealRound) and re-drives this exact method, the same "claimed but not yet applied" pattern PASS 3
   * (escrow-settlement-reconciliation.service.ts's reconcileIncompleteProjections()) already established for
   * escrow-transition projections.
   */
  private async finalizeResolveDispute(
    dispute: { id: string; escrowId: string; appealRound: number; previousRuling: DisputeRuling | null; previousArbiterId: string | null },
    arbiterId: string,
    ruling: DisputeRuling,
    recovered = false, // recoverMissingRulingFinalization(): `dispute` is a snapshot it read earlier
  ): Promise<RulingDeferralReason | null> { // a reason: deferred by D10 P2, nothing applied; null: not deferred
    const { provider, escrow: providerEscrow } = await this.providerForEscrow(dispute.escrowId)

    // D10 P2 (#585) - eligibility from current rows, under the economic-disposition lock that the ruling's write, its
    // rollback (D9) and appeal() all take: the ruling has left its rollback window and, for a recovered candidate, its
    // generation is still the current one. Checked once on its own, so an ineligible ruling is deferred without a claim
    // ever being opened, then again inside the claim's own transaction, where it is authoritative (a concurrent
    // rollback can land in between); there, a throw undoes the claim with the transaction and nothing is applied.
    const deferral = async (tx: Prisma.TransactionClient): Promise<RulingDeferralReason | null> => {
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${economicDispositionLockKey(dispute.id)})::bigint)`
      if (recovered) {
        const current = await tx.dispute.findUnique({ where: { id: dispute.id } })
        const sameGeneration = !!current && (current.appealRound === dispute.appealRound
          ? current.status === 'RESOLVED' && current.ruling === ruling && current.arbiterId === arbiterId
          // the appealed case: round N's ruling, captured by appeal() into round N+1
          : current.appealRound === dispute.appealRound + 1 && current.previousRuling === ruling && current.previousArbiterId === arbiterId)
        if (!sameGeneration) return { code: 'GENERATION_SUPERSEDED' }
      }
      return wdkRulingUnsettled(tx, dispute.escrowId, ruling)
    }
    const early = await prisma.$transaction(deferral)
    if (early) return early

    // RFC-021 D6 — an appeal round reversing the ruling being appealed is
    // real evidence the original arbiter got it wrong; slash them.
    // `dispute` here is the pre-update fetch at the top of resolveDispute(),
    // so previousRuling/previousArbiterId still reflect whatever appeal()
    // set them to before this resolution — untouched by the RESOLVED
    // write above. If the appeal panel reaches the SAME ruling, the
    // appeal is denied and nothing is slashed (the requester's already-
    // computed appealFeeRequired was the real cost of a frivolous
    // appeal).
    const shouldSlash = !!(dispute.previousRuling && dispute.previousRuling !== ruling && dispute.previousArbiterId && provider.slash)
    let slashOutcome: { participantId: string; forfeitedCollateral: string; newCollateral: string; newReputation: number } | undefined

    try {
    await applyEventProjectionOnce(dispute.id, 'dispute.ruling-finalized', String(dispute.appealRound), async (tx) => {
      const late = await deferral(tx)
      if (late) throw new RulingFinalizationDeferred(late) // D10 P2, authoritative (see above)

      // RFC-021 D6/D4 — feeds the arbiter's track record on every real
      // resolution, correct or not (optional: only market mode has an
      // ArbiterProfile to update; trusted-list mode silently skips this).
      // feeObserved reads the escrow fresh — a RELEASE ruling's
      // escrowService.releaseFunds() call above has already computed and
      // persisted Escrow.feeCharged (Phase 0) by this point; REFUND never
      // charges a fee, so this is correctly undefined for those.
      if (provider.recordRuling) {
        // Runtime resolution already loaded the escrow to choose the effective
        // rail policy. Direct provider injection keeps the old best-effort
        // accounting read instead of making repository availability a new
        // prerequisite for every test/caller.
        const resolvedEscrow = providerEscrow ?? await this.repo.findById(dispute.escrowId)
        const feeObserved = resolvedEscrow?.feeCharged ? String(resolvedEscrow.feeCharged) : undefined
        await provider.recordRuling(arbiterId, feeObserved, tx)
      }

      if (shouldSlash) {
        const result = await provider.slash!(dispute.previousArbiterId!, tx) as { monetaryCollateral: string; arbiterReputation: number; forfeitedCollateral: string }
        slashOutcome = {
          participantId: dispute.previousArbiterId!,
          forfeitedCollateral: result.forfeitedCollateral,
          newCollateral: result.monetaryCollateral,
          newReputation: result.arbiterReputation,
        }
      }

      // RFC-021 D6 — real appeal-fee settlement, closing the "computed and
      // returned but never collected" gap (appeal()'s own doc comment,
      // BACKLOG.md). Only appealed disputes (appealRound > 0) have a fee
      // row to settle at all. Same comparison the slashing check above
      // already makes: the appeal panel reaching the SAME ruling means the
      // appeal was denied (frivolous) — FORFEITED, the real cost this fee
      // exists to impose; a different ruling means the appellant was right
      // to appeal — REFUNDED. Real bookkeeping, not a simulated one — same
      // "computed and persisted, not actually routed on-chain" precedent
      // the Protocol Fee accounting foundation already established: no
      // SettlementProvider here has a real configured treasury/arbitrator-
      // reserve address to move anything to.
      if (dispute.appealRound > 0) {
        const outcome = dispute.previousRuling && dispute.previousRuling !== ruling ? 'REFUNDED' : 'FORFEITED'
        await tx.disputeAppealFee.updateMany({
          where: { disputeId: dispute.id, appealRound: dispute.appealRound, outcome: null },
          data: { outcome, settledAt: new Date() },
        })
      }

      // Published inside the claim transaction (same shape as reputation.service.ts's recordOutcomeOnce()): a
      // failed publish rolls the slash and the claim back together, so the redrive redoes both instead of the
      // claim surviving a crash between commit and publish with the notification lost for good. A redelivery
      // that finds the claim already applied never reaches this point, so it never re-emits.
      if (slashOutcome) {
        await eventBus.emit('arbiter.slashed', slashOutcome, slashOutcome.participantId)
      }
    })
    } catch (err) {
      if (err instanceof RulingFinalizationDeferred) return err.reason
      throw err
    }
    return null
  }

  /**
   * Issue #253 - discovery/recovery for finalizeResolveDispute()'s durable claim: finds every currently
   * RESOLVED dispute whose (id, current appealRound) has no 'dispute.ruling-finalized' claim yet, and
   * re-drives the exact same bookkeeping. Bounded and safe to call repeatedly/concurrently/periodically -
   * a dispute already finalized is excluded by the WHERE NOT EXISTS below (cheap, indexed on
   * (projectionKey, subjectId)), and a genuine race between two concurrent callers for the same dispute is
   * resolved by applyEventProjectionOnce()'s own unique-constraint claim, not by anything here.
   *
   * **Corrected/Implemented (Issue #254, semantic-provenance review):** this section previously disclosed
   * a residual - "if a human calls appeal() before this ever runs once, round N's own snapshot is
   * overwritten and unrecoverable" - as an accepted, out-of-scope gap. #254's own investigation proved it
   * is real but structurally BOUNDED, not open-ended: `applyRuling()`'s fund-movement call can only ever
   * succeed ONCE per escrow (VALID_TRANSITIONS has zero outgoing edges from every terminal escrow status),
   * so a dispute can only ever reach `status: 'RESOLVED'` for real exactly once - meaning at most ONE
   * `appeal()` call can EVER succeed for any given dispute (appeal() itself requires `status: 'RESOLVED'`,
   * and every later resolution attempt against the now-terminal escrow structurally fails and reverts back
   * to APPEALED, so a SECOND appeal is never reachable). This makes the missing generation ALWAYS round 0
   * (the one and only real resolution), and round 0's OWN previousRuling/previousArbiterId are ALWAYS null
   * (nothing preceded the very first resolution - `shouldSlash` inside finalizeResolveDispute() is
   * therefore always false for this branch, correctly: a first-instance ruling never slashes anyone).
   * The second query below closes this for real: an APPEALED dispute's CURRENT previousRuling/
   * previousArbiterId (written by appeal()'s own one-time capture of round 0's ruling/arbiter, durable and
   * never overwritten again since a second appeal is unreachable) is round 0's real, historical data -
   * reused as-is, no schema change, no new provenance field.
   */
  async recoverMissingRulingFinalization(limit = 200): Promise<{ recovered: string[]; deferred: DeferredRulingFinalization[]; failed: Array<{ disputeId: string; error: string }>; held: string[] }> {
    type Candidate = { id: string; escrowId: string; appealRound: number; previousRuling: DisputeRuling | null; previousArbiterId: string | null; arbiterId: string | null; ruling: DisputeRuling | null; sortKey: string }

    // D13 (#585) - each queue is swept with a keyset cursor over its existing order (oldest ruling first, rows with no
    // resolvedAt last, id as tie-break), so candidates that stay unfinalized (deferred, failed or skipped) cannot pin
    // the first page: a call reads at most `limit` rows per queue, those after the cursor, and a short page means the
    // sweep reached the end, so the next call starts over from the same first page as before D13. A candidate
    // that stays in its queue is therefore evaluated at least once every ceil(queue size / limit) + 1 calls. The
    // cursor moves as soon as the page is read, so concurrent calls on this instance take successive pages.
    const page = async (queue: 'resolved' | 'appealed', read: (after: typeof SWEEP_START) => Promise<Candidate[]>) => {
      const rows = await read(this.rulingRecoveryCursor[queue])
      const last = rows[rows.length - 1]
      this.rulingRecoveryCursor[queue] = rows.length < limit ? SWEEP_START : { at: last.sortKey, id: last.id }
      return rows
    }

    const resolvedCandidates = await page('resolved', (after) => prisma.$queryRaw<Candidate[]>`
      SELECT d.id, d."escrowId", d."appealRound", d."previousRuling", d."previousArbiterId", d."arbiterId", d.ruling, ${SWEEP_KEY}::text AS "sortKey"
      FROM disputes d
      WHERE d.status = 'RESOLVED' AND (${SWEEP_KEY}, d.id) > (${after.at}::timestamp, ${after.id})
        AND NOT EXISTS (
          SELECT 1 FROM event_projection_claims c
          WHERE c."eventId" = d.id AND c."projectionKey" IN ('dispute.ruling-finalized', ${RULING_FINALIZATION_HELD_KEY}) AND c."subjectId" = d."appealRound"::text)
      ORDER BY ${SWEEP_KEY}, d.id
      LIMIT ${limit}`)

    // The one bounded "appealed before recovery" case proven above: the dispute is now APPEALED, but
    // round 0 never had its own finalize claim recorded. previousRuling/previousArbiterId ARE round 0's
    // own real ruling/arbiter (appeal()'s own durable capture); round 0's own previousRuling/
    // previousArbiterId are always null (see this method's own header comment) - never re-derived from
    // anything else. The escrow must have settled as that ruling: appeal() can win the lock while the
    // provider call is in flight, and when that call then fails the ruling never happened.
    const appealedCandidates = await page('appealed', (after) => prisma.$queryRaw<Candidate[]>`
      SELECT d.id, d."escrowId", (d."appealRound" - 1) AS "appealRound", NULL::text AS "previousRuling", NULL::text AS "previousArbiterId",
             d."previousArbiterId" AS "arbiterId", d."previousRuling" AS ruling, ${SWEEP_KEY}::text AS "sortKey"
      FROM disputes d
      JOIN escrows e ON e.id = d."escrowId"
        AND e.status::text = CASE d."previousRuling"::text WHEN 'RELEASE' THEN 'COMPLETED' WHEN 'REFUND' THEN 'REFUNDED' WHEN 'SPLIT' THEN 'SPLIT' END
      WHERE d.status = 'APPEALED' AND d."appealRound" = 1 AND d."previousRuling" IS NOT NULL AND d."previousArbiterId" IS NOT NULL
        AND (${SWEEP_KEY}, d.id) > (${after.at}::timestamp, ${after.id})
        AND NOT EXISTS (
          SELECT 1 FROM event_projection_claims c
          WHERE c."eventId" = d.id AND c."projectionKey" IN ('dispute.ruling-finalized', ${RULING_FINALIZATION_HELD_KEY}) AND c."subjectId" = '0')
      ORDER BY ${SWEEP_KEY}, d.id
      LIMIT ${limit}`)

    const recovered: string[] = []
    const deferred: DeferredRulingFinalization[] = []
    const failed: Array<{ disputeId: string; error: string }> = []
    for (const candidate of [...resolvedCandidates, ...appealedCandidates]) {
      if (!candidate.arbiterId || !candidate.ruling) continue // structurally shouldn't happen - skip rather than guess
      try {
        const reason = await this.finalizeResolveDispute(candidate, candidate.arbiterId, candidate.ruling, true)
        if (!reason) recovered.push(candidate.id)
        else deferred.push({ disputeId: candidate.id, escrowId: candidate.escrowId, appealRound: candidate.appealRound, ruling: candidate.ruling, arbiterId: candidate.arbiterId, reason })
      } catch (err) {
        failed.push({ disputeId: candidate.id, error: err instanceof Error ? err.message : String(err) })
      }
    }
    // Not bounded by `limit`, which paces replays: a held ruling left out here would drop out of review.
    const heldClaims = await prisma.eventProjectionClaim.findMany({
      where: { projectionKey: RULING_FINALIZATION_HELD_KEY },
      select: { eventId: true },
      distinct: ['eventId'],
      orderBy: { eventId: 'asc' },
    })
    return { recovered, deferred, failed, held: heldClaims.map((c) => c.eventId) }
  }

  /**
   * RFC-021 D6 — reopens a RESOLVED dispute for a new arbiter, drawn from
   * a reputation-weighted appeal panel (assignAppealPanel(), growing with
   * round count). Only meaningful under ARBITRATION_MODE=market — the
   * configured provider must implement assignAppealPanel(); a
   * TrustedArbitratorProvider deployment gets a clear config error
   * instead of a silent no-op.
   */
  async appeal(disputeId: string, requestedBy: string) {
    const dispute = await prisma.dispute.findUnique({ where: { id: disputeId } })
    if (!dispute) throw new NotFoundError('Dispute', disputeId)
    if (dispute.status !== 'RESOLVED') {
      throw new ValidationError(
        `Dispute ${disputeId} cannot be appealed from status ${dispute.status} — only a RESOLVED dispute can be appealed`
      )
    }

    const trade = await tradeRepository.findById(dispute.tradeId)
    if (!trade) throw new NotFoundError('Trade', dispute.tradeId)
    if (requestedBy !== trade.buyerId && requestedBy !== trade.sellerId) {
      throw new ForbiddenError(`${requestedBy} is not a party to trade ${dispute.tradeId}`)
    }

    // Fase 7.3.1 §B — an escrow whose script committed one specific
    // arbiter identity at creation time cannot ever be reassigned to a
    // different one: no signature from any other identity will validate
    // against that script, appeal panel or not. This is a cryptographic
    // fact, not an arbitration-mode setting, so it is checked before (and
    // independently of) the assignAppealPanel/market-mode check below.
    // Gen-2: the arbiter is fixed by the commitment pair both parties signed (appeal NONE_SCRIPT_FIXED); refused by the
    // escrow type, whether or not a user holds the ruling key, before anything is written.
    if (await this.arbiterIsFixedByPair(dispute.escrowId)) {
      throw new ValidationError(`Dispute ${disputeId}'s escrow has its arbiter fixed by the signed commitment pair: it has no appeal.`)
    }
    const committedArbiterId = await this.findCommittedArbiterId(dispute.escrowId)
    if (committedArbiterId) {
      throw new ValidationError(
        `Dispute ${disputeId}'s escrow has an immutable, script-committed arbiter identity (${committedArbiterId}) — ` +
        'this settlement rail cannot reassign arbitration authority to a different identity after the fact, so no ' +
        'appeal panel could ever produce a ruling capable of executing. Appeals are only supported for escrow types ' +
        'with no pre-committed signing arbiter.'
      )
    }

    const { provider, escrow: providerEscrow } = await this.providerForEscrow(dispute.escrowId)

    if (!provider.assignAppealPanel) {
      const implementationContext = providerEscrow ? ` for settlement implementation ${providerEscrow.type}` : ''
      throw new ValidationError(
        `Appeals require ARBITRATION_MODE=market (effective market arbitration${implementationContext}) — ${provider.name} does not support appeal panels`
      )
    }

    // Appeal-fee accounting genuinely needs escrow economic data even for
    // direct provider injection. Runtime rail-scoped resolution already
    // loaded it; direct callers retain the historical lazy read here.
    const escrow = providerEscrow ?? await this.repo.findById(dispute.escrowId)
    if (!escrow) throw new NotFoundError('Escrow', dispute.escrowId)

    const nextRound = dispute.appealRound + 1
    const newArbiterId = await provider.assignAppealPanel(
      disputeId,
      dispute.tradeId,
      nextRound,
      dispute.arbiterId ?? undefined
    )

    const baseFee = escrow.feeCharged ? Number(escrow.feeCharged) : 0
    const appealFeeRequired = (baseFee * APPEAL_FEE_MULTIPLIER).toFixed(8)

    // ADR-005 §3/§10 — the actual authority-moving write. Locked and
    // re-checked against the SAME `economic-disposition:<disputeId>` scope
    // the disputed-ruling resolve-write and the Economic Disposition
    // Commit Gate use, so appeal() and a concurrent stale-generation
    // execution attempt get one deterministic winner: whichever side
    // serializes first here wins this dispute's next generation; the
    // loser's own conditional claim (applyRuling()'s updateMany, or the
    // Commit Gate's live-dispute comparison) observes the result and fails
    // closed. The top-level `dispute.status !== 'RESOLVED'`/appealRound
    // read above is pre-lock and therefore only a fail-fast — this
    // re-check, taken AFTER acquiring the lock, is what is actually
    // race-safe.
    const updated = await prisma.$transaction(async (tx) => {
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${economicDispositionLockKey(disputeId)})::bigint)`

      const claim = await tx.dispute.updateMany({
        where: { id: disputeId, status: 'RESOLVED', appealRound: dispute.appealRound },
        data: {
          status: 'APPEALED',
          appealRound: nextRound,
          previousRuling: dispute.ruling,
          previousArbiterId: dispute.arbiterId,
          arbiterId: newArbiterId,
          ruling: null,
          resolvedAt: null,
          resolution: null,
        },
      })
      if (claim.count === 0) {
        throw new ValidationError(
          `Dispute ${disputeId} can no longer be appealed from the generation this request was built against — ` +
          'a concurrent resolution or appeal has already changed its current economic disposition authority.'
        )
      }

      // The fee belongs to the generation that actually became authoritative.
      // Persist it inside the same transaction as the locked authority claim:
      // a losing concurrent appeal creates no orphan fee, and a fee-write
      // failure rolls the APPEALED transition back atomically.
      await tx.disputeAppealFee.create({
        data: {
          disputeId,
          appealRound: nextRound,
          requestedBy,
          amount: appealFeeRequired,
          asset: (escrow.asset ?? 'BTC') as AssetType,
        },
      })

      const row = await tx.dispute.findUnique({ where: { id: disputeId } })
      if (!row) throw new NotFoundError('Dispute', disputeId)
      return row
    })

    await eventBus.emit('dispute.appealed', {
      disputeId,
      settlementId: dispute.escrowId,
      tradeId: dispute.tradeId,
      round: nextRound,
      newArbiterId,
      previousArbiterId: dispute.arbiterId,
      triggeredBy: requestedBy,
    }, dispute.tradeId)

    return { dispute: updated, appealFeeRequired }
  }

  /**
   * RFC-021 D8 — either trade party may attach more evidence to their own
   * open dispute after it's been raised (raiseDispute()'s own `evidence`
   * param only covers what existed at open time). Finally makes
   * `DisputeStatus.EVIDENCE_SUBMITTED` reachable — it has existed in the
   * schema since the Dispute primitive was first built but no code path
   * ever produced it before this. Emits `dispute.evidence_submitted`,
   * which `common/events/handlers.ts` reacts to by attempting a QVAC
   * auto-resolution pass (config-gated, `qvacAutoResolutionEnabled`) —
   * this method itself has no QVAC dependency, matching this codebase's
   * module-boundary convention of reacting to events rather than one
   * module calling into another's service directly.
   */
  async submitEvidence(
    disputeId: string,
    submittedBy: string,
    descriptor: Pick<EvidenceDescriptor, 'type' | 'uri' | 'note' | 'evidenceReferenceId' | 'externalReference'>,
    idempotencyKey?: string
  ) {
    return withIdempotency(
      {
        scope: 'settlement.dispute.evidence',
        participantId: submittedBy,
        key: idempotencyKey,
        // Deliberately excludes submittedAt (assigned at execution time,
        // not part of the caller's own logical request) — a retry of the
        // identical descriptor must hash identically regardless of how
        // long the retry took to arrive. evidenceReferenceId/
        // externalReference are included (Issue #266) — a retry that
        // names a DIFFERENT cross-reference, or flips the explicit
        // external-reference declaration, must never be treated as the
        // same idempotent request as an earlier, different one.
        requestPayload: {
          disputeId, type: descriptor.type, uri: descriptor.uri, note: descriptor.note,
          evidenceReferenceId: descriptor.evidenceReferenceId, externalReference: descriptor.externalReference,
        },
      },
      () => this.persistEvidence(disputeId, submittedBy, descriptor),
      (dispute) => this.postPersistEvidence(dispute, submittedBy),
      async (resultDisputeId) => {
        const dispute = await prisma.dispute.findUnique({ where: { id: resultDisputeId } })
        if (!dispute) throw new NotFoundError('Dispute', resultDisputeId)
        return dispute
      }
    )
  }

  // CROSS-LAYER-SEMANTIC-CORRECTIVE-1-R2 — the durable side effect here
  // is the validation reads (no writes) followed by exactly one durable
  // write, an atomic `UPDATE ... RETURNING`, which durably appends the
  // evidence entry AND advances `status` to `EVIDENCE_SUBMITTED` in the
  // same statement. Before that call returns, no evidence has been
  // durably appended — a throw anywhere above it (including the
  // NotFoundError/ForbiddenError/ValidationError guards) genuinely means
  // nothing durable happened, the only case safe to mark FAILED and
  // retry via a fresh `persistEvidence()` call.
  private async persistEvidence(disputeId: string, submittedBy: string, descriptor: Pick<EvidenceDescriptor, 'type' | 'uri' | 'note' | 'evidenceReferenceId' | 'externalReference'>) {
    const dispute = await prisma.dispute.findUnique({ where: { id: disputeId } })
    if (!dispute) throw new NotFoundError('Dispute', disputeId)

    const trade = await tradeRepository.findById(dispute.tradeId)
    if (!trade) throw new NotFoundError('Trade', dispute.tradeId)
    if (submittedBy !== trade.buyerId && submittedBy !== trade.sellerId) {
      throw new ForbiddenError(`${submittedBy} is not a party to trade ${dispute.tradeId}`)
    }

    if (dispute.status !== 'OPENED' && dispute.status !== 'EVIDENCE_SUBMITTED') {
      throw new ValidationError(`Dispute ${disputeId} cannot accept new evidence from status ${dispute.status}`)
    }

    // Issue #266 — validates/resolves an OpenProof cross-reference
    // before it is ever persisted; a no-op for a legacy raw/external
    // descriptor (see resolveEvidenceDescriptor()'s own header comment).
    const resolved = await this.resolveEvidenceDescriptor(descriptor, dispute.tradeId)
    const entry: EvidenceDescriptor = { ...resolved, submittedBy, submittedAt: new Date().toISOString() }
    // #367 / CTO 340-343 - one atomic append in PostgreSQL, never a read-modify-write of the array: the entry is
    // concatenated to whatever evidence the row holds when the UPDATE runs, so two concurrent submissions both survive,
    // whatever their timestamps or instance clocks. The WHERE re-checks the status this method validated (still
    // accepting evidence) and that no ruling exists: a ruling committed meanwhile (RESOLVED) is never overwritten back
    // to EVIDENCE_SUBMITTED. Zero rows: the dispute moved on - refused, nothing written. The row lock the UPDATE takes
    // serializes it with every other writer of the row.
    const [row] = await prisma.$queryRaw<Array<{ evidence: Prisma.JsonValue; status: DisputeStatus; updatedAt: Date }>>`
      UPDATE "disputes"
         SET "evidence" = COALESCE("evidence", '[]'::jsonb) || jsonb_build_array(${JSON.stringify(entry)}::jsonb),
             "status" = 'EVIDENCE_SUBMITTED', "updatedAt" = ${new Date()}
       WHERE "id" = ${disputeId} AND "status" IN ('OPENED', 'EVIDENCE_SUBMITTED') AND "ruling" IS NULL
      RETURNING "evidence", "status", "updatedAt"`
    if (!row) {
      throw new ValidationError(
        `Dispute ${disputeId} changed while this evidence was being validated (a ruling or a status change) - evidence not recorded`
      )
    }
    const updated = { evidence: row.evidence, status: row.status, updatedAt: row.updatedAt }

    // `tradeId`/`escrowId` never change in this update (only `evidence`/
    // `status` do) — merging over the already-validated pre-update
    // `dispute` guarantees `postPersistEvidence()` below always has them,
    // matching this method's pre-R2 behavior (which read them from this
    // same pre-update fetch, never from `prisma.dispute.update()`'s own
    // return value) regardless of whether a given Prisma client/mock/
    // future `select` clause happens to return the full row.
    return { ...dispute, ...updated }
  }

  // CROSS-LAYER-SEMANTIC-CORRECTIVE-1-R2 — runs AFTER the evidence is
  // already durably appended. `eventBus.emit()`'s failure is real and
  // propagates to submitEvidence()'s original caller (the QVAC
  // auto-resolution pass this event triggers, per this method's own
  // doc comment above, simply won't fire for this submission — a real,
  // disclosed consequence, not a silent one), but idempotency.ts's
  // runAndSettle() has already settled the claim to COMPLETED/UNKNOWN by
  // the time this runs — a retry with the same key always recovers the
  // already-updated Dispute via recover() above, never calls
  // persistEvidence() again, and can never double-append the same
  // evidence entry.
  private async postPersistEvidence(dispute: Awaited<ReturnType<DisputeService['persistEvidence']>>, submittedBy: string) {
    await eventBus.emit('dispute.evidence_submitted', {
      disputeId: dispute.id,
      settlementId: dispute.escrowId,
      tradeId: dispute.tradeId,
      triggeredBy: submittedBy,
    }, dispute.tradeId)
  }

  /**
   * RFC-021 D8 — called by the `dispute.evidence_submitted` event handler
   * once QVAC has produced a confident recommendation. Never called with
   * `recommendation: 'INCONCLUSIVE'` or below-threshold confidence — the
   * event handler filters those out before reaching here, so a dispute
   * simply stays on its normal human-arbiter path with no trace of a
   * failed automation attempt. The atomic claim below (same idiom
   * escrow.service.ts's lockFunds() established) means a human arbiter
   * who already resolved or appealed this dispute always wins the race —
   * this never overwrites a real decision, it can only ever act on a
   * dispute still genuinely open.
   */
  async proposeAutoResolution(disputeId: string, recommendation: 'RELEASE' | 'REFUND', confidence: number, reasoning: string) {
    const dispute = await prisma.dispute.findUnique({ where: { id: disputeId } })
    if (!dispute) throw new NotFoundError('Dispute', disputeId)

    const deadline = new Date(Date.now() + config.settlement.qvacAutoResolutionWindowHours * 3600 * 1000)

    const claim = await prisma.dispute.updateMany({
      where: { id: disputeId, status: { in: ['OPENED', 'EVIDENCE_SUBMITTED'] }, ruling: null },
      data: {
        status: 'AUTO_PROPOSED',
        autoResolutionRecommendation: recommendation,
        autoResolutionConfidence: confidence,
        autoResolutionReasoning: reasoning,
        autoResolutionDeadline: deadline,
        // #308 / D-308 — a new, strictly greater proposal identity (never reused), so a contest/expiry that observed an
        // earlier proposal cannot be applied to this one (ABA).
        autoProposalGeneration: { increment: 1 },
      },
    })
    if (claim.count === 0) return null // lost the race to a real human decision — not an error

    await eventBus.emit('dispute.auto_resolution_proposed', {
      disputeId,
      settlementId: dispute.escrowId,
      tradeId: dispute.tradeId,
      recommendation,
      confidence,
      deadline: deadline.toISOString(),
      triggeredBy: 'qvac-auto',
    }, dispute.tradeId)

    return prisma.dispute.findUnique({ where: { id: disputeId } })
  }

  /**
   * RFC-021 D8 — either trade party can reject a proposed automated
   * ruling at any point before its deadline, forcing the dispute back
   * onto its already-assigned human arbiter (assigned back at
   * raiseDispute() time and never touched by the auto-resolution
   * attempt) — no new arbiter assignment needed, matching D1's "the
   * market/parties decide, not software unilaterally" framing.
   */
  async contestAutoResolution(disputeId: string, contestedBy: string) {
    const dispute = await prisma.dispute.findUnique({ where: { id: disputeId } })
    if (!dispute) throw new NotFoundError('Dispute', disputeId)

    const trade = await tradeRepository.findById(dispute.tradeId)
    if (!trade) throw new NotFoundError('Trade', dispute.tradeId)
    if (contestedBy !== trade.buyerId && contestedBy !== trade.sellerId) {
      throw new ForbiddenError(`${contestedBy} is not a party to trade ${dispute.tradeId}`)
    }

    if (dispute.status !== 'AUTO_PROPOSED') {
      throw new ValidationError(`Dispute ${disputeId} has no pending automated resolution to contest (status: ${dispute.status})`)
    }

    // CSC-F02 / #308 / D-308 — the checks above are only a fail-fast read, and the deadline is deliberately NOT
    // compared here with the application clock: the one authoritative comparison is inside the claim, with the
    // database clock, at the instant of the write. The transition is a single conditional UPDATE (status, ruling,
    // the observed proposal generation and the deadline are re-asserted in the WHERE) written together with its
    // outbox row, so a concurrent sweep, a second contest, a human decision or a newer proposal cannot also apply
    // it, and only the winner has an event to publish.
    const outboxId = await this.claimAutoProposedTransition(dispute, 'CONTESTED', contestedBy)
    if (!outboxId) {
      const current = await prisma.dispute.findUnique({ where: { id: disputeId } })
      if (current && current.status === 'AUTO_PROPOSED' && current.autoProposalGeneration === dispute.autoProposalGeneration) {
        throw new ValidationError(`Dispute ${disputeId}'s contest window has already closed`)
      }
      throw new ValidationError(`Dispute ${disputeId} has no pending automated resolution to contest (status: ${current?.status ?? 'unknown'})`)
    }

    // Never throws: if publishing fails here the outbox row stays pending and publishPendingDisputeTransitions()
    // (run by the sweeper tick) delivers it.
    await publishPendingDisputeTransitions({ onlyId: outboxId })

    return prisma.dispute.findUnique({ where: { id: disputeId } })
  }

  /**
   * #308 / D-308 — the ONE claim of the AUTO_PROPOSED -> EVIDENCE_SUBMITTED transition, shared by the human contest
   * and the advisory expiry sweep. One transaction: a compare-and-set UPDATE against the proposal generation the
   * caller observed, plus the outbox row that makes the event recoverable. Equality at the deadline belongs to the
   * human: contest is valid while `deadline >= instant`, the sweep only when `deadline < instant`.
   *
   * The decision instant is the DATABASE clock read AFTER the dispute row lock is held. `now()` is the transaction
   * start and a conditional UPDATE's snapshot is the statement start, both taken BEFORE a wait on a row lock, so a
   * claim queued behind another writer while the deadline passed would be judged at a stale instant (a contest could
   * win a window that had closed while it waited). So the row is locked first (`SELECT ... FOR UPDATE`) and the
   * instant is read with `clock_timestamp()` in the next statement, in UTC and truncated to the millisecond of the
   * `timestamp(3)` column. Contest clears the QVAC recommendation; the advisory expiry keeps it as context for the
   * human arbiter (the metadata semantics are unchanged). Returns the outbox row id of the winner, or null when the
   * claim lost.
   */
  private async claimAutoProposedTransition(
    dispute: { id: string; escrowId: string; tradeId: string; autoProposalGeneration: number },
    kind: DisputeTransitionKind,
    actor: string,
    // Test seams only; production passes neither. `client` joins the caller's transaction instead of opening one;
    // `decidedAt` (ISO-8601 UTC) replaces the database clock so the exact-equality boundary can be asserted.
    seam: { client?: Prisma.TransactionClient; decidedAt?: string } = {}
  ): Promise<string | null> {
    const generation = dispute.autoProposalGeneration
    const run = <T>(fn: (tx: Prisma.TransactionClient) => Promise<T>) => (seam.client ? fn(seam.client) : prisma.$transaction(fn))
    return run(async (tx) => {
      await tx.$queryRaw`SELECT 1 FROM "disputes" WHERE "id" = ${dispute.id} FOR UPDATE`
      const instant = seam.decidedAt
        ? Prisma.sql`(${seam.decidedAt}::timestamptz AT TIME ZONE 'UTC')`
        : Prisma.sql`(date_trunc('milliseconds', clock_timestamp()) AT TIME ZONE 'UTC')`
      const affected = kind === 'CONTESTED'
        ? await tx.$executeRaw`
            UPDATE "disputes" SET "status" = 'EVIDENCE_SUBMITTED', "autoResolutionRecommendation" = NULL, "autoResolutionConfidence" = NULL,
              "autoResolutionReasoning" = NULL, "autoResolutionDeadline" = NULL, "updatedAt" = ${instant}
            WHERE "id" = ${dispute.id} AND "status" = 'AUTO_PROPOSED' AND "ruling" IS NULL AND "autoProposalGeneration" = ${generation}
              AND ("autoResolutionDeadline" IS NULL OR "autoResolutionDeadline" >= ${instant})`
        : await tx.$executeRaw`
            UPDATE "disputes" SET "status" = 'EVIDENCE_SUBMITTED', "autoResolutionDeadline" = NULL, "updatedAt" = ${instant}
            WHERE "id" = ${dispute.id} AND "status" = 'AUTO_PROPOSED' AND "ruling" IS NULL AND "autoProposalGeneration" = ${generation}
              AND "autoResolutionDeadline" < ${instant}`
      if (affected === 0) return null
      const row = await tx.disputeTransitionOutbox.create({
        data: {
          disputeId: dispute.id, generation, kind, tradeId: dispute.tradeId,
          payload: {
            disputeId: dispute.id, settlementId: dispute.escrowId, tradeId: dispute.tradeId,
            contestedBy: actor, triggeredBy: actor, transitionKey: transitionKeyFor(dispute.id, generation, kind),
          },
        },
      })
      return row.id
    })
  }

  /**
   * RFC-021 D8, DOWNGRADED TO ADVISORY-ONLY — Missão 13 Fase 2, INV-12.
   *
   * Before this phase, an uncontested QVAC recommendation was applied
   * automatically via `applyRuling()`, using the already-assigned human
   * arbiter's own slot/execution key — with no cryptographic record that
   * the arbiter personally authorized THIS specific automated outcome.
   * Missão 12/13 found this to be exactly the failure `INV-12` (Attributed
   * Authority Integrity) exists to close: the settlement it produced was
   * indistinguishable on-chain from a real human ruling, attributed to an
   * arbiter who never actually signed anything for that instance.
   *
   * `resolveDispute()` now REQUIRES a verified signature from the
   * assigned arbiter's own identity key for every execution — a bar this
   * function has no way to satisfy on its own (there is, by construction,
   * no human present at the moment an uncontested window expires; that
   * was the entire point of automating it). Rather than fabricate an
   * attribution (having the server sign "on the arbiter's behalf" would
   * reproduce the identical violation under a different name — explicitly
   * forbidden, Missão 13 Fase 2 Task 16), this sweep no longer executes
   * ANY settlement. It reverts an expired, uncontested `AUTO_PROPOSED`
   * dispute back to `EVIDENCE_SUBMITTED` — the same transition
   * `contestAutoResolution()` already performs — so the already-assigned
   * arbiter reviews and produces a real, verifiable decision. The
   * recommendation/confidence/reasoning QVAC already computed are left in
   * place as context for that arbiter, not erased.
   *
   * A future, separate pass may reintroduce automated EXECUTION under a
   * genuine scoped, signed delegation from the human arbiter (Missão 13
   * Fase 1's Q2 model) — deliberately not attempted here per this
   * mission's own QVAC STOP GATE ("acceptable to downgrade QVAC to
   * ADVISORY... correct attribution is more important than preserving
   * automation").
   */
  async sweepExpiredAutoResolutions(): Promise<{ revertedToHuman: string[]; failed: Array<{ disputeId: string; error: string }> }> {
    const expired = await prisma.dispute.findMany({
      where: { status: 'AUTO_PROPOSED', autoResolutionDeadline: { lt: new Date() } },
    })

    const revertedToHuman: string[] = []
    const failed: Array<{ disputeId: string; error: string }> = []
    for (const dispute of expired) {
      try {
        // CSC-F02 / #308 / D-308 — the same single claim as contestAutoResolution(), against the proposal generation
        // THIS sweep selected: if a contest, another sweep, a human decision or a newer proposal got there first the
        // claim is a no-op (nothing rewritten, no event), never a stale overwrite. The expiry is decided by the
        // database clock inside the claim; the application-clock query above only selects candidates.
        const outboxId = await this.claimAutoProposedTransition(dispute, 'EXPIRED', 'window-expired-advisory-only')
        if (!outboxId) continue
        revertedToHuman.push(dispute.id)
      } catch (err) {
        failed.push({ disputeId: dispute.id, error: err instanceof Error ? err.message : String(err) })
      }
    }
    // Deliver the events of this sweep's winners AND any pending from an earlier crash (any instance); never throws.
    await publishPendingDisputeTransitions()
    return { revertedToHuman, failed }
  }
}

// Lazy singleton — constructed on first use, not at module load, so a
// deployment with neither arbitration mode configured can still boot and
// serve every other route/handler; only dispute-touching code paths fail,
// with a clear config error instead of the whole process refusing to
// start. Moved here (2026-08-02, RFC-021 D8) from settlement.routes.ts,
// which held the only previous copy — common/events/handlers.ts's new
// dispute.evidence_submitted reaction and app.ts's new sweeper interval
// both need the exact same instance a route handler would get, not a
// second, independently-constructed one.
//
// RFC-021 D2 — config.settlement.arbitrationMode picks between the two
// real ArbitrationProvider implementations: 'trusted-list' (RFC-007 D4's
// original, curated TRUSTED_ARBITRATORS allowlist) and 'market' (RFC-021's
// permissionless, collateral-and-reputation-weighted registry).
let disputeServiceInstance: DisputeService | null = null
export function getDisputeService(): DisputeService {
  if (!disputeServiceInstance) {
    const resolver = createArbitrationProviderResolver(
      config.settlement.arbitrationMode,
      config.settlement.arbitrationPolicyByEscrowType,
      config.settlement.trustedArbitrators,
    )

    // Legacy provider remains as an injection-compatible default for
    // code paths/tests that instantiate DisputeService directly. Runtime
    // dispute/appeal/finalize selection is escrow-aware via resolver.
    const hasExplicitMarketOverride = Object.values(config.settlement.arbitrationPolicyByEscrowType).includes('market')
    let defaultProvider: ArbitrationProvider
    if (config.settlement.arbitrationMode === 'market' || hasExplicitMarketOverride) {
      // This is only the injection-compatible fallback. Runtime dispute,
      // appeal and finalize authority still comes from the escrow-aware
      // resolver above; a trusted-list rail with no trusted arbiters fails
      // closed when that rail is actually selected.
      defaultProvider = marketArbitrationProvider
    } else {
      if (config.settlement.trustedArbitrators.length === 0) {
        throw new ValidationError('No trusted arbitrators configured — set TRUSTED_ARBITRATORS (RFC-007 D4)')
      }
      defaultProvider = new TrustedArbitratorProvider(config.settlement.trustedArbitrators)
    }

    disputeServiceInstance = new DisputeService(defaultProvider, escrowRepository, resolver)
  }
  return disputeServiceInstance
}

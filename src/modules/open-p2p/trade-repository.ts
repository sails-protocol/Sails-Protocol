/**
 * TradeRepository — Sails OpenP2P Component
 *
 * ARCHITECTURE_AUDIT_REPORT.md recommendation #3 ("... TradeRepository,
 * EscrowRepository — dependência via injeção no construtor"), step 3 of
 * the incremental rollout (step 1: CapabilityGrantRepository, step 2:
 * IntentRepository, both in src/core/). Unlike those two, Trade is not a
 * core-protocol entity — every consumer (trade.service.ts,
 * negotiation.service.ts, reconciliation.service.ts, trade.routes.ts,
 * chat.routes.ts) lives under modules/open-p2p, so this is co-located
 * here rather than in src/core/ — the same "module-owned DI interface
 * next to the service that uses it" precedent
 * modules/open-settlement/arbitration-provider.ts already established
 * for DisputeService's own constructor-injected dependency.
 *
 * Every method here is a verbatim move of an existing Prisma query — no
 * behavior change. findOfferForAdmission() bundles the one prisma.offer.* read
 * createTrade() needs alongside prisma.trade.*, the same "one repository
 * per *consumer*, not strictly one per table" precedent IntentRepository
 * already set by bundling prisma.intentEvent.* alongside prisma.intent.*.
 *
 * findById() (bare row, no relations) is the one shared shape behind
 * updateStatus()'s own ownership-check read, negotiationService.open()'s
 * existence check, and TradeService.assertParticipant() — itself the one
 * implementation behind 4 lightweight authorization-gate call sites this
 * step also closes (trade.routes.ts's /reconcile handler,
 * chat.routes.ts's JOIN_TRADE/SEND_MESSAGE/GET messages).
 * findByIdWithDetails()/findByIntentId()/findByIdWithEscrow() are three
 * DIFFERENT include shapes for "by id" — getTrade() needs
 * escrow+messages+offer, getTradeByIntentId() needs only escrow+offer,
 * reconciliationService.reconcileTrade() needs only escrow — collapsing
 * these into one over-fetching method would be exactly the
 * "getTrade() over-fetches for what's just an authorization gate"
 * problem assertParticipant() itself exists to avoid, just moved one
 * level down.
 *
 * negotiation.service.ts's open() and reconciliation.service.ts's
 * reconcileTrade()/reconcilePeerPair() also moved onto this repository
 * (findById/findByIdWithEscrow/findActiveTradeIdsBetween) even though
 * the audit doc's own operative rollout section named only
 * trade.service.ts/trade.routes.ts/chat.routes.ts — both files are
 * same-module (open-p2p) direct Trade access, the exact pattern this
 * repository exists to close, per escrow.service.ts's own header
 * comment: "cross-module read is fine, cross-module write requires the
 * owning module's abstraction" applied evenly to same-module reads too.
 */
import { unilateralRevocationBlocker } from '../open-settlement/unilateral-revocation'
import { prisma } from '../../common/database'
import type { Prisma } from '@prisma/client'
import type { AssetType, TradeStatus } from '../../common/types'

type TradeRow = NonNullable<Awaited<ReturnType<typeof prisma.trade.findUnique>>>
type OfferRow = NonNullable<Awaited<ReturnType<typeof prisma.offer.findUnique>>>
type TradeWithEscrowRow = Prisma.TradeGetPayload<{ include: { escrow: true } }>
type TradeWithEscrowAndOfferRow = Prisma.TradeGetPayload<{ include: { escrow: true; offer: true } }>
type TradeWithDetailsRow = Prisma.TradeGetPayload<{
  include: { escrow: true; messages: true; offer: true }
}>

export interface CreateTradeData {
  /** E21 slice 1 - set by the admission so its idempotency claim can name the trade inside the same transaction. */
  id?: string
  offerId: string
  buyerId: string
  sellerId: string
  asset: AssetType
  amount: string
  priceUsd: Prisma.Decimal | string
  totalUsd: string
  network: string | null
  intentId: string | null
  /** E21 slice 1 - the trade's own Intent; omitted only by legacy callers. */
  tradeIntentId?: string
  /** E21 R1 - the exact offer-envelope revision accepted; omitted by legacy (Offer-only) admissions. */
  acceptedEnvelopeId?: string
}

/** E21 slice 1 - what cancelling a LEGACY trade (no own Intent) needs to know about the Offer Intent it shares. */
export interface LegacyIntentCancelContext {
  tradeHasEscrow: boolean
  liveSiblingTrades: number
  intentStatus: string | null
}

export interface TradeRepository {
  create(input: CreateTradeData, tx?: Prisma.TransactionClient): Promise<TradeRow>

  /**
   * createTrade()'s Offer read (see this file's header comment for why an Offer read lives here).
   * E21 slice 1 - the admission's Offer read, inside its transaction and under `SELECT ... FOR SHARE`: the only
   * Offer status writer (liquidity.service.ts) then waits for the admission to commit, and a write that committed
   * first is what this read returns. Concurrent admissions on the same Offer do not block each other.
   */
  findOfferForAdmission(tx: Prisma.TransactionClient, offerId: string): Promise<OfferRow | null>

  /** Bare row, no relations. Shared by updateStatus()'s ownership-check read, negotiationService.open()'s existence check, and TradeService.assertParticipant() — the one shape 4 separate lightweight auth-gate call sites go through. */
  findById(tradeId: string): Promise<TradeRow | null>

  /** escrow + messages(createdAt asc) + offer — getTrade()'s full detail view. */
  findByIdWithDetails(tradeId: string): Promise<TradeWithDetailsRow | null>

  /** escrow + offer, the trade that owns this Intent (E21 slice 1) — getTradeByIntentId()'s shape for @satsails/p2p-trading-sdk's dispute() facade. */
  findByTradeIntentId(intentId: string): Promise<TradeWithEscrowAndOfferRow | null>

  /** escrow + offer, EVERY trade carrying this Offer/legacy Intent in which participantId is buyer or seller (never anyone else's). */
  findByIntentIdForParticipant(intentId: string, participantId: string): Promise<TradeWithEscrowAndOfferRow[]>

  /** E21 slice 1 - the participant's own legacy trades on this offer created since `since`: UNVERIFIED hints only, never an attribution. */
  findLegacyAdmissionCandidateIds(participantId: string, offerId: string, since: Date): Promise<string[]>

  legacyIntentCancelContext(tradeId: string, intentId: string): Promise<LegacyIntentCancelContext>

  /** escrow only — reconciliationService.reconcileTrade()'s own shape. */
  findByIdWithEscrow(tradeId: string): Promise<TradeWithEscrowRow | null>

  /** Trades where participantId is buyer OR seller, newest first — getTrades()'s page of results. Caller (TradeService) already clamps limit/offset before calling. */
  findManyByParticipant(participantId: string, take: number, skip: number): Promise<TradeWithEscrowRow[]>

  /** Same (buyerId OR sellerId) filter as findManyByParticipant() — kept as its own method (not a combined {trades,total} call) so each method stays a literal 1:1 Prisma-call wrap; TradeService's own Promise.all still does the composition, unchanged from today. */
  countByParticipant(participantId: string): Promise<number>

  /** id-only projection of every still-active (PENDING/ACTIVE) trade between two participants — reconciliationService.reconcilePeerPair()'s own shape. The active-status list moves here from reconciliation.service.ts since it's this query's own where-clause detail, not a general trade-lifecycle constant. */
  findActiveTradeIdsBetween(participantAId: string, participantBId: string): Promise<{ id: string }[]>

  /** updateStatus()'s own write — cancelledAt is the caller's job to compute (status === 'CANCELLED' ? new Date() : undefined), same as today. */
  updateStatus(tradeId: string, status: TradeStatus, cancelledAt: Date | undefined): Promise<TradeRow>

  /**
   * Issue #294 - project the PERSISTED Escrow state onto the Trade (Escrow is
   * authoritative, Trade is only a projection). Runs under the escrow-scoped
   * advisory lock, reads the escrow's CURRENT persisted status (never the state
   * an event payload claims), and applies it monotonically:
   *   - a stale/reordered event can never regress the Trade (terminal never
   *     goes back to ACTIVE/DISPUTED; DISPUTED never goes back to ACTIVE);
   *   - completedAt / cancelledAt are write-once (a replay never re-stamps them);
   *   - a terminal Escrow state converges the Trade to it (Escrow outranks a
   *     conflicting Trade terminal, e.g. an earlier manual cancel).
   */
  projectEscrowStatus(tradeId: string, escrowId: string, opts?: { tx?: Prisma.TransactionClient }): Promise<TradeProjectionResult>

  /**
   * Issue #294 - a participant-requested Trade transition (PENDING/ACTIVE ->
   * ACTIVE/CANCELLED) with the same authoritative-state discipline as the
   * Escrow-derived projection: CAS on the Trade's expected current status,
   * serialized under the escrow lock, and refused once the Escrow already
   * governs the economic outcome (DISPUTED / COMPLETED / SPLIT / REFUNDED).
   */
  transitionManually(tradeId: string, from: TradeStatus, to: TradeStatus, cancelledAt: Date | undefined): Promise<ManualTradeTransitionResult>
}

export type TradeProjectionResult =
  | { applied: true; from: TradeStatus; to: TradeStatus }
  | { applied: false; reason: 'ESCROW_NOT_FOUND' | 'TRADE_MISMATCH' | 'NO_PROJECTION' | 'ALREADY_PROJECTED' | 'STALE_OR_WEAKER' | 'SETTLEMENT_RESULT_PENDING'; tradeStatus?: TradeStatus }

export type ManualTradeTransitionResult =
  | { ok: true; trade: NonNullable<Awaited<ReturnType<typeof prisma.trade.findUnique>>> }
  | { ok: false; reason: 'STALE_STATUS' | 'ESCROW_GOVERNED'; escrowStatus?: string }
  | { ok: false; reason: 'ECONOMIC_COMMITMENT'; detail: string }

// Escrow (authoritative) -> the Trade status it projects. EXPIRED/CREATED project nothing.
const ESCROW_TO_TRADE_STATUS: Record<string, TradeStatus | undefined> = {
  FUNDS_LOCKED: 'ACTIVE',
  PAYMENT_PENDING: 'ACTIVE',
  DISPUTED: 'DISPUTED',
  COMPLETED: 'COMPLETED',
  SPLIT: 'COMPLETED',
  REFUNDED: 'CANCELLED',
}
const TRADE_RANK: Record<string, number> = { PENDING: 0, ACTIVE: 1, DISPUTED: 2, COMPLETED: 3, CANCELLED: 3 }
// EXPIRED is governed too: a past deadline does not prove that no deposit was made to the address already shown.
const ESCROW_GOVERNED_STATUSES = new Set(['DISPUTED', 'COMPLETED', 'SPLIT', 'REFUNDED', 'EXPIRED'])

const ACTIVE_TRADE_STATUSES = ['PENDING', 'ACTIVE'] as const
// A trade whose lifecycle has not ended (TradeStatus minus COMPLETED/CANCELLED).
const LIVE_TRADE_STATUSES = ['PENDING', 'ACTIVE', 'DISPUTED'] as const

class PrismaTradeRepository implements TradeRepository {
  async create(input: CreateTradeData, tx: Prisma.TransactionClient = prisma) {
    return tx.trade.create({
      data: {
        id: input.id,
        offerId: input.offerId,
        buyerId: input.buyerId,
        sellerId: input.sellerId,
        asset: input.asset,
        amount: input.amount,
        priceUsd: input.priceUsd,
        totalUsd: input.totalUsd,
        network: input.network,
        intentId: input.intentId,
        tradeIntentId: input.tradeIntentId,
        acceptedEnvelopeId: input.acceptedEnvelopeId,
      },
    })
  }

  async findOfferForAdmission(tx: Prisma.TransactionClient, offerId: string) {
    await tx.$executeRaw`SELECT 1 FROM "offers" WHERE "id" = ${offerId} FOR SHARE`
    return tx.offer.findUnique({ where: { id: offerId } })
  }

  async findById(tradeId: string) {
    return prisma.trade.findUnique({ where: { id: tradeId } })
  }

  async findByIdWithDetails(tradeId: string) {
    return prisma.trade.findUnique({
      where: { id: tradeId },
      include: { escrow: true, messages: { orderBy: { createdAt: 'asc' } }, offer: true },
    })
  }

  async findByTradeIntentId(intentId: string) {
    return prisma.trade.findUnique({ where: { tradeIntentId: intentId }, include: { escrow: true, offer: true } })
  }

  async findByIntentIdForParticipant(intentId: string, participantId: string) {
    return prisma.trade.findMany({
      where: { intentId, OR: [{ buyerId: participantId }, { sellerId: participantId }] },
      orderBy: { createdAt: 'asc' },
      include: { escrow: true, offer: true },
    })
  }

  async findLegacyAdmissionCandidateIds(participantId: string, offerId: string, since: Date) {
    // Only trades the participant could have created as the taker (never as the offer's maker), and none that
    // another claim already durably owns.
    const rows = await prisma.trade.findMany({
      where: {
        offerId, tradeIntentId: null, createdAt: { gte: since },
        offer: { userId: { not: participantId } },
        OR: [{ buyerId: participantId }, { sellerId: participantId }],
      },
      orderBy: { createdAt: 'asc' },
      take: 20,
      select: { id: true },
    })
    const ids = rows.map((r) => r.id)
    if (ids.length === 0) return ids
    const owned = await prisma.idempotencyKey.findMany({ where: { resultRef: { in: ids } }, select: { resultRef: true } })
    return ids.filter((id) => !owned.some((o) => o.resultRef === id))
  }

  async legacyIntentCancelContext(tradeId: string, intentId: string) {
    const [escrows, liveSiblingTrades, intent] = await Promise.all([
      prisma.escrow.count({ where: { tradeId } }),
      prisma.trade.count({ where: { intentId, id: { not: tradeId }, status: { in: [...LIVE_TRADE_STATUSES] } } }),
      prisma.intent.findUnique({ where: { id: intentId }, select: { status: true } }),
    ])
    return { tradeHasEscrow: escrows > 0, liveSiblingTrades, intentStatus: intent?.status ?? null }
  }

  async findByIdWithEscrow(tradeId: string) {
    return prisma.trade.findUnique({ where: { id: tradeId }, include: { escrow: true } })
  }

  async findManyByParticipant(participantId: string, take: number, skip: number) {
    return prisma.trade.findMany({
      where: { OR: [{ buyerId: participantId }, { sellerId: participantId }] },
      orderBy: { createdAt: 'desc' },
      take,
      skip,
      include: { escrow: true },
    })
  }

  async countByParticipant(participantId: string) {
    return prisma.trade.count({
      where: { OR: [{ buyerId: participantId }, { sellerId: participantId }] },
    })
  }

  async findActiveTradeIdsBetween(participantAId: string, participantBId: string) {
    return prisma.trade.findMany({
      where: {
        status: { in: [...ACTIVE_TRADE_STATUSES] },
        OR: [
          { buyerId: participantAId, sellerId: participantBId },
          { buyerId: participantBId, sellerId: participantAId },
        ],
      },
      select: { id: true },
    })
  }

  async updateStatus(tradeId: string, status: TradeStatus, cancelledAt: Date | undefined) {
    return prisma.trade.update({ where: { id: tradeId }, data: { status, cancelledAt } })
  }

  async projectEscrowStatus(tradeId: string, escrowId: string, opts: { tx?: Prisma.TransactionClient } = {}): Promise<TradeProjectionResult> {
    const run = async (tx: Prisma.TransactionClient): Promise<TradeProjectionResult> => {
      // Same escrow-scoped advisory lock emitEscrowTransition()/withEscrowFundingLock()/persistSettlementResult() take.
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${escrowId})::bigint)`
      const escrow = await tx.escrow.findUnique({ where: { id: escrowId } })
      if (!escrow) return { applied: false, reason: 'ESCROW_NOT_FOUND' } as const
      if (escrow.tradeId !== tradeId) return { applied: false, reason: 'TRADE_MISMATCH' } as const

      const target = ESCROW_TO_TRADE_STATUS[escrow.status]
      if (!target) return { applied: false, reason: 'NO_PROJECTION' } as const

      const trade = await tx.trade.findUnique({ where: { id: tradeId } })
      if (!trade) return { applied: false, reason: 'TRADE_MISMATCH' } as const
      const current = trade.status as TradeStatus

      // Trade.escrowId is otherwise written only by the non-durable 'settlement.escrow.created' consumer; a crash
      // between the Escrow insert and that consumer would leave it null for good. The Escrow row (escrow.tradeId,
      // verified above) is the authoritative link, so every durable projection of this escrow converges it.
      if (trade.escrowId == null) {
        await tx.trade.update({ where: { id: tradeId }, data: { escrowId } })
      }

      const targetIsTerminal = TRADE_RANK[target] === 3
      // A terminal status is committed before the provider call and reverted if it fails: only the
      // persisted result proves the settlement, and a terminal Trade could never move back.
      if (targetIsTerminal && escrow.txReleaseId == null) return { applied: false, reason: 'SETTLEMENT_RESULT_PENDING' } as const

      const converges =
        TRADE_RANK[target] > TRADE_RANK[current] ||
        // Authoritative terminal Escrow state outranks a different Trade terminal.
        (targetIsTerminal && TRADE_RANK[current] === 3 && current !== target)

      if (!converges) {
        // Same status: only backfill a missing write-once timestamp (never re-stamp).
        if (current === target && targetIsTerminal) {
          const needsStamp = target === 'COMPLETED' ? trade.completedAt == null : trade.cancelledAt == null
          if (needsStamp) {
            await tx.trade.update({
              where: { id: tradeId },
              data: target === 'COMPLETED' ? { completedAt: new Date() } : { cancelledAt: new Date() },
            })
          }
        }
        return current === target
          ? ({ applied: false, reason: 'ALREADY_PROJECTED', tradeStatus: current } as const)
          : ({ applied: false, reason: 'STALE_OR_WEAKER', tradeStatus: current } as const)
      }

      await tx.trade.update({
        where: { id: tradeId },
        data: {
          status: target,
          ...(target === 'COMPLETED' && trade.completedAt == null ? { completedAt: new Date() } : {}),
          ...(target === 'CANCELLED' && trade.cancelledAt == null ? { cancelledAt: new Date() } : {}),
        },
      })
      return { applied: true, from: current, to: target } as const
    }
    return opts.tx ? run(opts.tx) : prisma.$transaction(run)
  }

  async transitionManually(tradeId: string, from: TradeStatus, to: TradeStatus, cancelledAt: Date | undefined): Promise<ManualTradeTransitionResult> {
    return prisma.$transaction(async (tx) => {
      const escrow = await tx.escrow.findUnique({ where: { tradeId } })
      if (escrow) {
        await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${escrow.id})::bigint)`
        const fresh = await tx.escrow.findUnique({ where: { id: escrow.id } })
        if (fresh && ESCROW_GOVERNED_STATUSES.has(fresh.status)) {
          return { ok: false, reason: 'ESCROW_GOVERNED', escrowStatus: fresh.status } as const
        }
        // #403 (CTO option a): a simple cancellation is allowed only while the protocol can prove no funds can exist.
        if (fresh && to === 'CANCELLED') {
          const blocker = await unilateralRevocationBlocker(tx, fresh)
          if (blocker) return { ok: false, reason: 'ECONOMIC_COMMITMENT', detail: blocker } as const
        }
      }
      const claimed = await tx.trade.updateMany({
        where: { id: tradeId, status: from },
        data: { status: to, ...(cancelledAt ? { cancelledAt } : {}) },
      })
      if (claimed.count === 0) return { ok: false, reason: 'STALE_STATUS' } as const
      const trade = await tx.trade.findUnique({ where: { id: tradeId } })
      return { ok: true, trade: trade! } as const
    })
  }
}

export const tradeRepository: TradeRepository = new PrismaTradeRepository()

/**
 * @satsails/p2p-trading-sdk — Sails OpenLiquidity module (verified against
 * src/modules/open-liquidity/liquidity.routes.ts directly).
 *
 * SDK_GUIDE.md marks this namespace "advanced/direct use" — the six-verb
 * Intent facade's createIntent()+negotiate() is the path most
 * applications should reach for first (intent-facade.ts).
 *
 * `GET /v1/liquidity/offers` filters by `asset`/`side`, optional
 * `limit`/`offset`, and optional `paymentMethod`/`priceMin`/`priceMax`
 * (Production Readiness Audit, 2026-08-09 — verified against the real
 * route handler and liquidity.service.ts's InternalOrderBook, not
 * assumed from API_REFERENCE.md's prose).
 */
import type { SailsTransport } from '../transport'
import type { SignedOfferCapacityDeclaration, SignedOfferEnvelope } from './offer-envelope'
import type { AssetType, Offer, OfferStatus, PaymentMethod, TradeSide } from '../types'

export interface PublishOfferInput {
  asset: AssetType
  side: TradeSide
  priceUsd: string
  priceBrl?: string
  minAmount: string
  maxAmount: string
  paymentMethod: PaymentMethod
  paymentDetails?: string
  network?: string
  description?: string
  // CROSS-LAYER-SEMANTIC-CORRECTIVE-1 (item 37, 2026-09-13) — optional;
  // omit it and this call behaves exactly as before (a retry after a
  // timeout can create a second Offer). See
  // `SailsOpenP2PModule.trade()`'s own doc comment for the full
  // contract — the same rule applies here.
  idempotencyKey?: string
}

// The shape GET /v1/liquidity/offers actually returns per item
// (liquidity.service.ts's LiquidityOffer, mapOfferToLiquidityOffer()) —
// genuinely different from the persisted `Offer` model this file used to
// (incorrectly) claim discover() returns: no `userId`/`priceBrl`/
// `status`, a `paymentMethods` array instead of a single
// `paymentMethod`, and an aggregation-only `source`/`traderReputation`.
// Found and fixed while wiring the first real caller of this method
// (packages/sails-ui) — the mismatch was never exercised against a live
// server before.
export interface LiquidityOfferSummary {
  id: string
  source: 'internal' | 'hodlhodl' | 'robosats' | string
  asset: AssetType
  side: TradeSide
  priceUsd: string
  minAmount: string
  maxAmount: string
  paymentMethods: string[]
  traderReputation?: number
}

// getAggregatedOffers()'s real return shape — also not a bare array.
// Backend now returns total/hasMore pagination metadata alongside
// offers/sources (liquidity.service.ts getAggregatedOffers()).
export interface DiscoverResult {
  offers: LiquidityOfferSummary[]
  sources: string[]
  total: number
  hasMore: boolean
}

// bids/asks are LiquidityOfferSummary, not Offer — getOrderBook()
// (liquidity.service.ts) delegates to the same getAggregatedOffers()
// discover() does. Confirmed against the live route (same fix as
// DiscoverResult above), not assumed.
export interface OrderBook {
  asset: AssetType
  bids: LiquidityOfferSummary[]
  asks: LiquidityOfferSummary[]
  spread: string | null
}

export interface MatchInput {
  asset: AssetType
  side: TradeSide
  amount: string
}

// getOffer()'s real return shape (Technical Debt #61 bounded remediation,
// 2026-09-10) — deliberately NOT `Offer & { user: Participant }`. That
// full row (including `Offer.paymentDetails` and the seller's
// `disputeCount`/`totalVolumeBtc`/`createdAt`) is never returned to this
// route's unauthenticated caller — GET /v1/liquidity/offers/:id must
// work before any trade forms. `seller` here is capped at the union of
// this protocol's two other canonical public views — identity.ts's
// PublicParticipant (id/publicKey/displayName/peerId/verified) and
// reputation.get()'s reputationScore/totalTrades/disputeRate — same
// discipline `PublicParticipant` above already documents, applied here
// too; see liquidity.service.ts's PublicOfferDetail/PublicOfferSeller
// (the server-side source of this shape) and docs/TECHNICAL_DEBT_AUDIT.md
// #61 for the full disclosure-boundary reasoning. `paymentDetails`
// remains reachable only via the authenticated trade path
// (settlement/trade module's own getTrade()-backed calls), unaffected.
export interface PublicOfferSeller {
  id: string
  publicKey: string
  displayName: string | null
  peerId: string | null
  verified: boolean
  reputationScore: number
  totalTrades: number
  /** Same frozen counter ratio as ReputationScore.disputeRate (can exceed 1). */
  disputeRate: number
  /** Same per-trade fields, same meaning, as ReputationScore (optional: absent from an older node). */
  disputedTrades?: number
  disputeBase?: number
  disputeRateByTrade?: number
}

export interface PublicOfferDetail {
  id: string
  asset: AssetType
  side: TradeSide
  priceUsd: string
  priceBrl: string | null
  minAmount: string
  maxAmount: string
  paymentMethod: PaymentMethod
  status: OfferStatus
  network: string | null
  description: string | null
  createdAt: string
  updatedAt: string
  seller: PublicOfferSeller
}

export type LatestOfferEnvelope =
  /** `envelopeId` is what `openp2p.trade()` takes as `acceptedEnvelopeId`. Check `status`/`expiresAt` of the envelope. */
  | { status: 'RESOLVED'; envelopeId: string; contentDigest: string; envelope: SignedOfferEnvelope }
  /** The owner signed two different envelopes at the current revision: none of them counts. */
  | { status: 'EQUIVOCATED'; revision: number }

export class SailsLiquidityModule {
  constructor(private readonly transport: SailsTransport) {}

  /**
   * `limit` (default 10, max 50) and `offset` are optional — added
   * (docs/TODO.md §25) after dogfooding this SDK (examples/simple-wallet)
   * found that without them, an offer beyond the 10 cheapest active ones
   * for an asset/side was simply unreachable through this method on any
   * marketplace with more than 10 active offers.
   */
  async discover(filter: {
    asset: AssetType
    side: TradeSide
    limit?: number
    offset?: number
    paymentMethod?: PaymentMethod
    priceMin?: string
    priceMax?: string
  }): Promise<DiscoverResult> {
    return this.transport.get<DiscoverResult>('/v1/liquidity/offers', filter)
  }

  /**
   * Single-offer lookup with the seller's public profile fields —
   * genuinely didn't exist until packages/sails-ui's OfferDetail screen
   * needed it (real route added the same day: GET
   * /v1/liquidity/offers/:id, liquidity.routes.ts). Was
   * /v1/liquidity/offers/id/:id (redundant `id` segment) — renamed
   * PRODUCTION_READINESS_FIXES.md P1 item 12, closed 2026-08-08.
   *
   * Return type corrected (Technical Debt #61, 2026-09-10) from
   * `Offer & { user: Participant }` to `PublicOfferDetail` — see that
   * type's own comment above for exactly what changed and why.
   */
  async getOffer(offerId: string): Promise<PublicOfferDetail> {
    return this.transport.get<PublicOfferDetail>(`/v1/liquidity/offers/${offerId}`)
  }

  /** Requires an active session. */
  async publish(input: PublishOfferInput): Promise<Offer> {
    return this.transport.post<Offer>('/v1/liquidity/offers', input, true)
  }

  /** Requires an active session of the Offer's owner. Sign with `signOfferEnvelope()`. */
  async publishOfferEnvelope(offerId: string, envelope: SignedOfferEnvelope): Promise<{ id: string; contentDigest: string; equivocationDetected?: true }> {
    return this.transport.post(`/v1/liquidity/offers/${offerId}/envelopes`, envelope, true)
  }

  /** Requires an active session of the Offer's owner. Sign with `signOfferCapacity()`; `logicalOfferId` goes in the path. */
  async declareOfferCapacity(declaration: SignedOfferCapacityDeclaration): Promise<{ capacityRevision: number; capacityTotal: string }> {
    const { logicalOfferId, ...body } = declaration
    return this.transport.post(`/v1/liquidity/offers/${encodeURIComponent(logicalOfferId)}/capacity`, body, true)
  }

  /** Requires an active session. Check it with `verifyOfferEnvelope()` before accepting it. */
  async getOfferEnvelope(offerId: string): Promise<LatestOfferEnvelope> {
    return this.transport.get<LatestOfferEnvelope>(`/v1/liquidity/offers/${offerId}/envelopes/latest`, undefined, true)
  }

  async book(asset: AssetType): Promise<OrderBook> {
    return this.transport.get<OrderBook>(`/v1/liquidity/offers/${asset}/book`)
  }

  /** Requires an active session. status: 'ACTIVE' | 'PAUSED' | 'COMPLETED' | 'CANCELLED'. */
  async updateStatus(offerId: string, status: Offer['status']): Promise<Offer> {
    return this.transport.patch<Offer>(`/v1/liquidity/offers/${offerId}/status`, { status }, true)
  }

  /**
   * The authenticated caller's own offers — including non-ACTIVE ones
   * (paused/completed/cancelled), unlike discover(). Real, persisted
   * Offer rows, not the LiquidityOffer aggregation summary discover()/
   * book() return. Additive method (docs/API_STABLE.md's freeze allows
   * new methods) — added for a real caller (packages/sails-ui's Profile
   * screen, 2026-08-01), not speculatively.
   */
  async getMyOffers(): Promise<Offer[]> {
    return this.transport.get<Offer[]>('/v1/liquidity/offers/mine', undefined, true)
  }

  // findBestMatch() (liquidity.service.ts) also returns a
  // LiquidityOfferSummary, not a persisted Offer — same class of bug as
  // discover()/book() above, same fix.
  async match(input: MatchInput): Promise<LiquidityOfferSummary | null> {
    return this.transport.post<LiquidityOfferSummary | null>('/v1/liquidity/match', input)
  }
}

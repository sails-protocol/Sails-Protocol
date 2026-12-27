/**
 * @satsails/p2p-trading-sdk — response types
 *
 * Mirrors the actual JSON shapes the reference implementation's routes
 * return today (verified against `prisma/schema.prisma` and each route
 * handler directly, not against the aspirational shapes in
 * `SDK_GUIDE.md`/`API_REFERENCE.md`, which predate several real
 * implementation decisions). Deliberately NOT built on `@satsails/p2p-schemas`
 * for v0.1 — that package's `OfferSchema` (`assetSell`/`assetBuy`,
 * single `amount`) already documents real, named divergences from what
 * `liquidity.service.ts` actually persists and returns (see that file's
 * own "Reconciliation against the real Offer model" section); forcing
 * every SDK response through an unreconciled conversion would hide real
 * shape information a caller may need. Reconciling the two is real,
 * separate follow-up work (BACKLOG.md), not done silently here.
 *
 * Decimal fields (Prisma `Decimal`) serialize as decimal strings over
 * JSON (RFC-009, `rfcs/RFC-009-decimal-precision-for-financial-fields.md`)
 * — typed `string` below, never `number`. `DateTime` fields serialize as
 * ISO 8601 strings.
 */

export type AssetType =
  | 'BTC' | 'USDT_ERC20' | 'USDT_TRC20' | 'USDT_LIQUID' | 'USDT_LIGHTNING'
  | 'LN_BTC' | 'LIQUID_BTC' | 'SPARK' | 'STACKS' | 'RSK_BTC'

export type TradeSide = 'BUY' | 'SELL'
export type OfferStatus = 'ACTIVE' | 'PAUSED' | 'COMPLETED' | 'CANCELLED'
export type TradeStatus = 'PENDING' | 'ACTIVE' | 'COMPLETED' | 'DISPUTED' | 'CANCELLED'
export type EscrowType = 'MULTISIG' | 'MULTISIG_TAPROOT' | 'LIGHTNING_HODL' | 'LIQUID_COVENANT' | 'WDK_USDT_EVM' | 'SAFE_GUARD_EVM' | 'MOCK'
// Missão 11 Fase 7.3.3 §B — EXPIRED added: a real, non-terminal status a
// signature-collection escrow (MULTISIG) reaches from FUNDS_LOCKED once
// its timelock passes with no cooperative resolution (server observes
// and records only — never signs, never impersonates a participant).
// See schema.prisma's own EscrowStatus.EXPIRED comment for the full
// design rationale.
export type EscrowStatus = 'CREATED' | 'FUNDS_LOCKED' | 'PAYMENT_PENDING' | 'COMPLETED' | 'DISPUTED' | 'REFUNDED' | 'SPLIT' | 'EXPIRED'
export type PaymentMethod = 'PIX' | 'TED' | 'BANK_TRANSFER' | 'CRYPTO_DIRECT' | 'LIGHTNING_DIRECT' | 'CASH' | 'OTHER'
export type DisputeStatus = 'OPENED' | 'EVIDENCE_SUBMITTED' | 'ARBITRATED' | 'RESOLVED' | 'APPEALED' | 'AUTO_PROPOSED'
export type DisputeRuling = 'RELEASE' | 'REFUND' | 'SPLIT'
/** How a RESOLVED dispute was closed: a ruling, or both parties' cooperative spend confirmed on chain. */
export type DisputeResolution = 'RULING' | 'AGREEMENT'
// prisma/schema.prisma's FeePayerModel/FeeEconomicBasis enums — currently
// single-value (only SELLER_PAYS / SELLER_DELIVERED_VALUE are defined),
// typed as unions rather than string literals so a future enum addition
// on the server is a non-breaking widening here too, same convention as
// every other enum-mirroring type in this file.
export type FeePayerModel = 'SELLER_PAYS'
export type FeeEconomicBasis = 'SELLER_DELIVERED_VALUE'

// RFC-012 (rfcs/RFC-012-intent-validation-and-coordination.md) — the
// current, real IntentStatus vocabulary (common/types/intent.ts).
export type IntentStatus =
  | 'CREATED' | 'VALIDATED' | 'COORDINATED' | 'DISCOVERING' | 'MATCHED'
  | 'NEGOTIATING' | 'COMMITTED' | 'SETTLING' | 'FULFILLED' | 'EXPIRED'
  | 'CANCELLED' | 'FAILED'

export interface Participant {
  id: string
  publicKey: string
  displayName: string | null
  peerId: string | null
  reputationScore: number
  totalTrades: number
  disputeCount: number
  totalVolumeBtc: string
  verified: boolean
  createdAt: string
  updatedAt: string
}

export interface Offer {
  id: string
  userId: string
  asset: AssetType
  side: TradeSide
  priceUsd: string
  priceBrl: string | null
  minAmount: string
  maxAmount: string
  paymentMethod: PaymentMethod
  paymentDetails: string | null
  status: OfferStatus
  network: string | null
  description: string | null
  createdAt: string
  updatedAt: string
}

export interface Trade {
  id: string
  offerId: string
  buyerId: string
  sellerId: string
  asset: AssetType
  amount: string
  priceUsd: string
  totalUsd: string
  status: TradeStatus
  escrowId: string | null
  network: string | null
  completedAt: string | null
  cancelledAt: string | null
  createdAt: string
  updatedAt: string
  // E21 - the trade's own Intent and, when the trade accepted a signed Offer envelope revision, that envelope. Optional:
  // older servers do not return them.
  tradeIntentId?: string | null
  acceptedEnvelopeId?: string | null
  // Only populated by openp2p.getTrade() (GET /v1/openp2p/trades/:id) —
  // the Offer this Trade was accepted from, so a caller mid-trade can
  // still see paymentMethod/paymentDetails (where to actually send fiat)
  // without having to have kept the OfferDetail page's own fetch around.
  // paymentDetails is null for the party that does not own the Offer until
  // the escrow is locked, and again once the trade is finished: read the
  // trade again when the escrow's status changes.
  // Optional because trade()'s create response doesn't include it.
  offer?: Offer
  // Only populated by openp2p.getTrades(): the release/refund transaction, which also carries the Protocol Fee output.
  // null when nothing was sent. `confirmations: null` means not read, never zero. Older servers omit the field.
  settlement?: {
    txid: string
    confirmations: number | null
    fee: { requiredConfirmations: number | null; collectionStatus: string | null } | null
  } | null
}

// Fase 2 (SDK React) — GET /v1/openp2p/trades (trade.service.ts's
// getTrades()), the "list my trades" endpoint that didn't exist before
// useSailsTrades() needed one. Each Trade here does NOT include
// messages/offer the way getTrade()'s single-trade response does — a
// list view has no use for a full message history per row, and
// including it would make a page-of-10 response N+1 query the size of
// ten separate getTrade() calls for no reason.
export interface PaginatedTrades {
  trades: Trade[]
  total: number
  hasMore: boolean
}

// GET /v1/settlement/disputes (dispute.service.ts's listForArbiter()) —
// same shape/pagination convention as PaginatedTrades above, scoped to
// the calling participant's own arbiterId server-side (never a
// client-supplied filter — see that method's own doc comment).
export interface PaginatedDisputes {
  disputes: Dispute[]
  total: number
  hasMore: boolean
}

export interface Escrow {
  id: string
  tradeId: string
  type: EscrowType
  status: EscrowStatus
  lockedAmount: string
  asset: AssetType
  network: string | null
  // Real gap found building examples/wallet-integration (PRODUCTION_READINESS_FIXES.md
  // item 22, closed 2026-08-08) — the server's real Escrow row
  // (escrow.service.ts's submitParticipantKey()) always carries this
  // field, but this interface never declared it, forcing any caller that
  // reads the MULTISIG/LIGHTNING_HODL/SAFE_GUARD_EVM deposit address
  // (derived once both parties submit their key) into an unsafe cast.
  // Additive only — every existing caller ignoring this field is unaffected.
  multisigAddr: string | null
  txLockId: string | null
  // Missão 11 Fase 9.1.1 §3 — real typing gap found closing sails-ui's own
  // blind-signing gap: this column (and fundedAmount below) already flows
  // through the real GET /v1/settlement/escrow/:id response today (the
  // server query includes every scalar Escrow column, never a narrowing
  // select) — only the SDK's own TypeScript declaration was missing them,
  // forcing an unsafe cast on any caller needing to independently
  // reconstruct a MULTISIG escrow's funding outpoint (multisig.provider.ts's
  // own txLockVout comment: identifies a UTXO by txid:vout, not txid
  // alone). Null for a provider with no Bitcoin-style outpoint, or an
  // escrow locked before this column existed.
  txLockVout: number | null
  // The real amount the funding provider observed on-chain — only
  // populated for a policy-aware MULTISIG escrow (multisig.provider.ts's
  // lockFunds()); undefined/null otherwise, in which case an independent
  // verifier falls back to lockedAmount (+ the escrow's own frozen fee
  // snapshot, if policy-aware) as the expected funded total.
  fundedAmount: string | null
  txReleaseId: string | null
  timelockHours: number
  lockedAt: string | null
  expiresAt: string | null
  releasedAt: string | null
  createdAt: string
  updatedAt: string
  // Added 2026-08-03 (UI-audit follow-up) — `escrow.service.ts`'s
  // `getEscrow()` now includes this: the only way a trade party who
  // didn't open a dispute could ever learn its disputeId before was the
  // dispute-opener's own POST response. At most one entry in practice
  // (`Dispute`'s `@@unique([tradeId])`), but real Prisma `include` shape,
  // so this stays an array rather than `Dispute | null`.
  disputes?: Dispute[]
  // Missão 10, Fase 6.10/6.11 — additive, same precedent as `disputes`
  // above: escrow.service.ts's getEscrow()/getEscrowByTrade() now include
  // this for MULTISIG/LIGHTNING_HODL escrows once participants have
  // submitted keys, gated by the SAME authorization every other field on
  // this response already requires (buyer/seller/assigned arbiter only).
  // This is "Level 2" (server registration integrity) — see
  // verifyRecoveredKeyRegistration() in modules/escrow-key-derivation.ts.
  //
  // Missão 11 Fase 5.2 — 'arbiter' added to the role union: a new MULTISIG
  // escrow now carries a persisted, escrow-specific arbiter public-key
  // commitment (EscrowParticipantKey role='arbiter'), exposed through this
  // SAME field with zero new endpoint. A remote wallet's own independent
  // policy reconstruction (packages/sails-sdk/src/modules/wallet-verification.ts's
  // deriveExpectedMultisigAddress()) reads the arbiter's publicKeyHex from
  // here, never from any server-private material. Widening a union is
  // backward compatible — existing `role === 'buyer'` narrowing is
  // unaffected.
  participantKeys?: Array<{ participantId: string; role: 'buyer' | 'seller' | 'arbiter'; publicKeyHex: string }>
  // Missão 11 Fase 6.x — the fee-policy snapshot frozen onto this escrow at
  // creation time (prisma/schema.prisma Escrow.feePolicyVersionId and its
  // sibling snapshot* columns). Legacy escrows created before fee
  // versioning existed carry null here, permanently — this is a real,
  // permanent outcome, not a loading state. snapshotProtocolFeeRate is a
  // decimal string (RFC-009), never a JS number.
  feePolicyVersionId: string | null
  snapshotProtocolFeeRate: string | null
  snapshotPayerModel: FeePayerModel | null
  snapshotEconomicBasis: FeeEconomicBasis | null
  snapshotFeeCollectionAddress: string | null
  snapshotFeeCollectionWaivedPreFunding: boolean | null
  // Missão 11 Fase 7.2 §L (escrow.service.ts's mapDistributionPolicyFreezesShape())
  // — one entry per CONFIRMED fee-collection generation this escrow's
  // FeeObligation has ever had, each carrying the DistributionPolicyVersion
  // that was independently frozen for THAT generation at COLLECTED time.
  // Absent entirely when this escrow has no FeeObligation (e.g. MOCK
  // escrows, or legacy pre-fee-versioning escrows) — never an empty array
  // in that case, matching the server's own `if (!feeObligation) return rest`
  // shape exactly.
  distributionPolicyFreezes?: Array<{
    confirmationEvidenceId: string
    confirmedAt: string
    distributionPolicyVersionId: string | null
    // null is a real, permanent outcome (Fase 7.2 §C): no
    // DistributionPolicyVersion was PUBLISHED at the moment this
    // generation was confirmed, and that fact can never change later.
    distributionPolicy: {
      id: string
      label: string
      publishedAt: string | null
      recipients: Array<{ recipientId: string; class: string; label: string; weightPct: string }>
    } | null
  }>
  // Missão 11 Fase 9.1 §10 — this escrow type's own disclosed custody
  // model (escrow-providers.ts's getCustodyModelForType()'s own header
  // comment has the full reasoning: never a secret, never a
  // marketing-only label, always this exact provider's real stated
  // trust assumption). Same optional-field precedent as `disputes`/
  // `participantKeys` above: only getEscrow()/getEscrowByTrade() populate
  // this (mapCustodyModelShape()); every other method's response
  // (create/lock/release/refund/split) doesn't carry it. `null` for MOCK
  // and any provider that hasn't stated one — a caller must treat `null`
  // as "no disclosed custody model," never assume either full-custody or
  // non-custody from its absence.
  custodyModel?: string | null
  // Party-signed payout destinations (MULTISIG escrows created with them; see submitKey()). Only getEscrow()/
  // getEscrowByTrade() populate these. An escrow that requires them has no `multisigAddr` until both roles have one.
  payoutRecordsRequired?: boolean
  // `signature` reaches only the trade's parties (to verify the record on the device); the assigned arbiter reads it without.
  payoutDestinations?: { role: "BUYER" | "SELLER"; destination: string; network: "mainnet" | "testnet" | "regtest"; signerPubkey: string; signature?: string; createdAt: string }[]
  /** The commitment digest each payout destination record signs over. */
  commitmentPair?: { commitmentDigest: string } | null
}

// Sails OpenProof (RFC-006, PROTOCOL_SPECIFICATION.md §1.8) — real as of
// proof.service.ts (2026-07-21). Mirrors the persisted Proof row exactly
// (prisma/schema.prisma's Proof model): `evidenceHash` is always the
// server's own sha256(canonicalize(evidence)), never client-supplied
// (proof.service.ts's own submitProof() doc comment has the full
// forgery-resistance reasoning) — that field is real proof integrity,
// not decoration.
export interface Proof {
  id: string
  claimId: string
  evidence: unknown
  evidenceHash: string
  submittedBy: string
  submittedAt: string
}

export interface Verification {
  id: string
  proofId: string
  verifiedBy: string
  verdict: 'ACCEPTED' | 'REJECTED'
  reason: string | null
  verifiedAt: string
}

// Phase 2 (2026-07-27) — the in-flight signature-collection round for a
// MULTISIG release/refund (escrow.service.ts's initiateRelease()/
// initiateRefund()/submitTransactionSignature()). Mirrors
// EscrowPendingTransaction/EscrowTransactionSignature (prisma/schema.prisma)
// directly.
export interface EscrowTransactionSignature {
  id: string
  pendingTxId: string
  participantId: string
  signedPsbtBase64: string
  createdAt: string
}

export interface EscrowPendingTransaction {
  id: string
  escrowId: string
  kind: 'release' | 'refund' | 'split'
  toAddress: string
  // Only set for kind: 'split' — the seller's payout address, alongside
  // toAddress (buyer's) above.
  toAddressSecondary?: string
  // Missão 11 Fase 9.1.1 §3 — real typing gap, same story as Escrow's own
  // txLockVout/fundedAmount above: these already flow through the real
  // GET .../pending-tx response, only the SDK type was missing them.
  // feeCollectionSats/feeCollectionWaived/minerFeeSats are exactly what a
  // caller needs (alongside Escrow.lockedAmount/fundedAmount/
  // snapshotFeeCollectionAddress) to reconstruct this PSBT's real
  // ExpectedSigningIntent independently — see wallet-verification.ts's
  // buildExpectedFeeAwareReleaseOutputs()/verifyAndSignEscrowPsbt().
  feeCollectionSats?: number | null
  feeCollectionWaived?: boolean | null
  buyerBps?: number | null
  minerFeeSats?: number | null
  unsignedPsbtBase64: string
  requiredSigners: string[]
  triggeredBy: string
  createdAt: string
  /**
   * @deprecated Issue #239 - no longer returned by getPendingTransaction():
   * the server never hands out another participant's signed PSBT. Read
   * `signedBy` instead. Kept (optional) so existing code still type-checks.
   */
  signatures?: EscrowTransactionSignature[]
  // Issue #239 - who has already signed this round, and when (no signature
  // material). Only present on getPendingTransaction().
  signedBy?: Array<{ participantId: string; submittedAt: string }>
}

export interface Dispute {
  id: string
  tradeId: string
  escrowId: string
  openedBy: string
  reason: string
  evidence: unknown[]
  arbiterId: string | null
  status: DisputeStatus
  // M10 SDK Adapter — this is a convenience/current representation of
  // the dispute's latest ruling, NOT authoritative historical semantic
  // evidence. It reflects whatever the most recent appeal round decided
  // and is silently overwritten across appeals. For the actual,
  // attributed, historically-durable decision Core recorded for one
  // specific appeal round — including evaluator/profile/ruleset
  // identity, the signed attribution proof, and the full Outcome/
  // DestinationBinding — use SailsSettlementModule.getSemanticRecord()
  // instead. Do not treat this field as proof of what was decided; it
  // is a display/legacy field only.
  ruling: DisputeRuling | null
  resolvedAt: string | null
  // How it was closed. null or absent = unknown (an older server or an earlier
  // dispute): never read an agreement from a null ruling.
  resolution?: DisputeResolution | null
  // RFC-021 D6 — appeal state.
  appealRound: number
  previousRuling: DisputeRuling | null
  previousArbiterId: string | null
  // RFC-021 D8 — QVAC-assisted automated first-pass resolution state.
  // Populated only while status is AUTO_PROPOSED (or after, for audit —
  // see autoResolved).
  autoResolutionRecommendation: DisputeRuling | null
  autoResolutionConfidence: number | null
  autoResolutionReasoning: string | null
  autoResolutionDeadline: string | null
  autoResolved: boolean
  createdAt: string
  updatedAt: string
}

export interface Message {
  id: string
  tradeId: string
  senderId: string
  content: string
  msgType: string
  readAt: string | null
  createdAt: string
}

// POST /v1/openp2p/trades/:id/reconcile's real response (reconciliation.service.ts's ReconciliationResult, as it arrives over
// JSON: createdAt is an ISO string). The items are NOT `Message`: they carry no tradeId and no readAt.
export interface ReconciledMessage {
  id: string
  senderId: string
  content: string
  msgType: string
  createdAt: string
}

export interface ReconciliationResult {
  tradeId: string
  currentTradeStatus: string
  currentEscrowStatus: string | null
  /** Messages created after the cursor, oldest first, at most 100. */
  missedMessages: ReconciledMessage[]
}

// GET /v1/openp2p/chat/:tradeId/messages's real pagination shape
// (chat.routes.ts) — same convention as PaginatedTrades/PaginatedDisputes/
// LeaderboardResult above, plus nextOffset for the same reason
// LeaderboardResult carries one.
export interface PaginatedMessages {
  items: Message[]
  total: number
  hasMore: boolean
  nextOffset: number | null
}

// Missão 11 Fase 9.3.6 — CONTRACT INTEGRITY FIX. This interface has
// declared `id`/`publicKey`/`displayName`/`reputationScore`/
// `disputeCount` since the SDK's very first commit
// (1473e4069/e42d474e, 2026-07-17) — before `reputation.service.ts`'s
// real `getScore()` existed to check it against. It never matched
// reality: the real wire response
// (`reputation.service.ts`'s `getScore()`, unchanged since it was
// written) has always been exactly the 8 fields below — no identity
// fields at all (a reputation lookup takes `participantId` as its own
// input; a caller wanting displayName/publicKey calls
// `identity.get()`, INV-OP-10's own correctly-scoped surface — adding
// them here would be the same cross-endpoint duplication INV-OP-10
// exists to prevent, just in the opposite direction), `total` not
// `reputationScore` (matching `SDK_GUIDE.md`'s original canonical
// `ReputationScore` spec verbatim — `reputation.service.ts`'s own
// header comment already cited that spec as ground truth), and no
// `disputeCount` (only the derived `disputeRate` — `disputeCount` is
// recoverable exactly as `Math.round(disputeRate * totalTrades)` if a
// caller wants it, not new information). `packages/sdk-react`'s
// `ReputationBadge` was built directly against the wrong shape and,
// undiscovered until this phase, would have thrown at runtime the
// first time it rendered a real (non-mock) score — `score.publicKey`
// was never actually present. Fixed alongside this type in the same
// phase; see that component's own updated header comment.
//
// Dispute numbers (2026-12-20). `disputeRate` is unchanged in value and
// meaning: `disputeCount / totalTrades` (0 when totalTrades is 0), two
// counters that move on different events - the dispute count when a trade
// is disputed, totalTrades only on a release or split. A disputed and
// refunded trade adds to the first and not to the second, so it is a ratio
// of counters, NOT a bounded percentage: it can exceed 1, and it is 0 for a
// participant whose only trades were disputed and refunded. The recovery above
// (`Math.round(disputeRate * totalTrades)`) still holds. For a number to
// show as "share of trades that were disputed", read the three optional
// per-trade fields below; they are absent from a node older than them.
export interface ReputationScore {
  participantId: string
  total: number
  tradeScore: number
  volumeScore: number
  settlementScore: number
  disputeRate: number
  totalTrades: number
  cumulativeFeesObserved: string
  /** Trades of this participant that had a dispute, each counted once. A dispute over a deposit recorded after the trade was cancelled is not counted. */
  disputedTrades?: number
  /** Trades of this participant that ended completed (release or split) OR count in disputedTrades; each counts once. 0 = no history. */
  disputeBase?: number
  /** disputedTrades / disputeBase (0 when disputeBase is 0). Always between 0 and 1. */
  disputeRateByTrade?: number
}

// GET /v1/reputation/leaderboard's real Prisma `select` (reputation.service.ts's
// getLeaderboard()) only ever returns these 4 fields — never the full
// ReputationScore shape (no publicKey/tradeScore/volumeScore/settlementScore/
// disputeRate/disputeCount/cumulativeFeesObserved on a leaderboard row).
export interface LeaderboardEntry {
  id: string
  displayName: string | null
  reputationScore: number
  totalTrades: number
}

// Same pagination convention as PaginatedTrades/PaginatedDisputes above,
// plus nextOffset (the real value getLeaderboard() computes) for a caller
// that wants to page without re-deriving offset + items.length itself.
export interface LeaderboardResult {
  items: LeaderboardEntry[]
  total: number
  hasMore: boolean
  nextOffset: number | null
}

// RFC-021 D7 — real peer vouching, not a KYC/identity-linking primitive.
export interface Vouch {
  id: string
  voucherId: string
  voucheeId: string
  createdAt: string
  burnedAt: string | null
}

export interface Intent<T = Record<string, unknown>> {
  id: string
  type: string
  version: string
  participantId: string
  agentId?: string
  parentIntentId?: string
  moduleId: string
  payload: T
  status: IntentStatus
  createdAt: string
  updatedAt: string
  expiresAt?: string
  fulfilledBy?: string
  metadata: Record<string, unknown>
}

// PROTOCOL_SPECIFICATION.md §2.3 — the only IntentType with a real
// handler today (RFC-012's Alternatives Considered note); the others
// are 📋 future.
export interface TradeIntentPayload {
  asset: string
  side: TradeSide
  maxValue?: string // decimal string, RFC-009 — never number
  minValue?: string
  currency?: string
  fiatMethod?: string
  network?: string
  slippageTolerance?: number
  // RFC-013 (rfcs/RFC-013-capability-registry-and-wallet-adapter.md) —
  // counterparty-matching constraint, not yet enforced during matching
  // (that's OpenLiquidity follow-up work) — this is the vocabulary.
  // kycRequired removed 2026-08-09 — this protocol does not do KYC, see
  // src/common/types/intent.ts's matching removal note.
  // UX-048: minimum canonical OpenReputation score (cumulative, no ceiling, may be negative; |value| <= 1e9).
  // Filters the offers proposed by proposeTrade(); the trade itself is still created only by your explicit call.
  minReputationScore?: number
  /** @deprecated Use minReputationScore. The same number against the same score (never rescaled), 0-5 only. */
  minReputationRating?: number
  // RFC-023 (rfcs/RFC-023-qvac-negotiated-trade-proposal.md) — read by
  // intentFacade.proposeTrade() below via POST /v1/intents/:id/propose.
  // Decimal strings (RFC-009), USD-denominated — matches Offer.priceUsd,
  // not this Intent's own optional `currency` above.
  maxPriceUsd?: string
  minPriceUsd?: string
}

// RFC-023 — the ephemeral (non-persisted) match result
// intentFacade.proposeTrade() returns. `null` means no real Offer cleared
// the Intent's own price/reputation limits — a legitimate, non-error
// outcome, not a thrown SailsNotImplementedError/SailsApiError.
export interface TradeProposal {
  offerId: string
  priceUsd: string // decimal string, RFC-009
  amount: string    // decimal string, RFC-009 — echoes the amount this proposal was requested for
  traderReputation: number | null
  paymentMethods: string[]
}

// Missão 02 Fase 4 amendment (RFC-023) — the single-shot, non-persisted
// counter-term intentFacade.proposeTradeOutcome() returns when no real
// Offer cleared the Intent's own limits, but a real one cleared amount/
// reputation and missed only on price. `suggestedPriceUsd` is always
// exactly the Intent's own already-declared bound — never worse than what
// the caller already authorized. `referenceOfferId` is informational
// only: trading against it directly (openp2p.trade()) still executes at
// its own *listed* price, never at this suggestion, and this protocol
// does not accept it back into any trade-creation or settlement call.
export interface CounterProposal {
  referenceOfferId: string
  listedPriceUsd: string
  suggestedPriceUsd: string
  reasoning: string
}

// The full /v1/intents/:id/propose response — proposeTrade() above only
// ever surfaces the `proposal` half (its own frozen, pre-existing
// contract, docs/API_STABLE.md); proposeTradeOutcome() surfaces both, for
// a caller that wants to show a real counterProposal rather than have it
// silently discarded.
export interface TradeProposalOutcome {
  proposal: TradeProposal | null
  counterProposal: CounterProposal | null
}

export interface PeerStatus {
  userId: string
  started: boolean
  peerId: string | null
  connectedPeers: number
  activeTopics: string[]
  peers: Array<{ userId: string; peerId: string; connectedAt: string }>
}

// RFC-005 (rfcs/RFC-005-capability-model.md) — the permission-grant side
// of the Capability model; RFC-013 gives it a real backing route.
//
// Checked 2026-08-01 against docs/PROTOCOL_SPECIFICATION.md's own
// "spec-vs-implementation drift" note (2026-07-19), which claims the
// real API returns `id`, not `grantId` — traced directly against
// src/core/capability-registry.ts and that claim is false: `grant()`/
// `listGrants()` both return through `toCapabilityGrant()`, which
// explicitly maps the Prisma row's `id` column to `grantId` in the
// response (`src/common/types/capability.ts`'s own `CapabilityGrant`
// type confirms `grantId` is the real, intentional public field name —
// the Prisma column name is an internal storage detail, not the API
// contract). `grantId` below was already correct; left unchanged. See
// that doc's note for the correction.
export interface CapabilityGrant {
  grantId: string
  grantedTo: string
  capabilityName: string
  scope: string[]
  constraints?: Record<string, unknown>
  issuedBy: string
}

# API_REFERENCE.md
### Sails Protocol — Detailed Reference API

> **Authority / status:** detailed Reference Implementation API/reference surface. For the frozen public SDK method contract, `API_STABLE.md` wins. For current route existence, authentication and behavior, current implementation/tests win over historical route notes in this file.
>
> Base URL (reference implementation, local dev): `http://localhost:3000`
>
> **Role in the canonical developer journey (Missão 07.4):** "the
> detailed reference" — every field and edge case. Not where to start;
> start at `docs/GETTING_STARTED.md` or `examples/simple-wallet`. If
> this document and `docs/API_STABLE.md` ever disagree on an SDK method
> shape, `API_STABLE.md` is the frozen contract — trust it.

---

## 0. The API Is Intent-Oriented, Not Resource-Oriented (v7.2 — CTO review finding)

**This is the single most important correction in this document.** An
earlier version of this API was designed around module resources —
`POST /v1/settlement/escrow`, `POST /v1/openp2p/trades` — which mirrors
how the reference implementation's database is organized, not how the
protocol thinks. That is backwards. Per Principle 2 (`PRINCIPLES.md`,
"Intent Driven"), every application-facing interaction should read as an
Intent-lifecycle verb, never as a module-specific CRUD action.

**Wrong (what this document used to imply):**
```typescript
const trade = api.createTrade(offerId, amount)
const result = api.buyBitcoin(sellerId, amount)
```

**Right (what any SDK or direct API integration must expose):**
```typescript
const intent = protocol.openP2P.createIntent({ asset: 'BTC', side: 'BUY', maxValue: 2000 })
protocol.negotiate(intent.id, { type: 'MESSAGE_EXCHANGED', by: myId, content: 'Sending payment now', at: now() })
protocol.submitProof(intent.id, { claimType: 'payment_sent', evidence: '...' })
protocol.releaseAsset(intent.id)
protocol.dispute(intent.id, { reason: '...' })
protocol.cancelIntent(intent.id)
```

This is the protocol's own conceptual verb shape, not a literal copy-paste
of `@satsails/p2p-trading-sdk` today (Missão 07.3 note, 2026-08-16):
**`negotiate()` currently throws `SailsNotImplementedError`** — the
canonical single-call signature can't represent the real negotiation
channel, which is a persistent `WebSocketChannel`
(`openp2p.chat(tradeId)`), not a fire-and-forget event. Use
`openp2p.chat(tradeId)` directly for the real, working channel; see
`docs/API_STABLE.md`'s own note that `negotiate` is deliberately not
frozen while this gap is open. Every other verb in this example
(`createIntent`/`submitProof`/`releaseAsset`/`dispute`/`cancelIntent`) is
real and callable as shown.

### Canonical Intent Verbs

| Verb | Maps to (internally) | Primitive it invokes |
|---|---|---|
| `createIntent` | `POST /v1/{module}/intents` | Intent (`PROTOCOL_SPECIFICATION.md` §1.2) |
| `cancelIntent` | `DELETE /v1/intents/:id` (status → CANCELLED; `409 INTENT_BOUND` for an Offer's or a Trade's Intent, see §1B). *Corrected 2026-11-15 (E21 slice 1, PR #651): this row named `PATCH /v1/{module}/intents/:id`, a route the SDK never called.* | Intent |
| `negotiate` | **Not implemented in the SDK today** — throws `SailsNotImplementedError`; use `openp2p.chat(tradeId)`'s real `WebSocketChannel` instead | Negotiation (§1.4) |
| `submitProof` | Submits a `Proof` — `claimType` is open-ended (`payment_sent`, `invoice_paid`, `oracle_verified`, `delivery_confirmed`, `collateral_held`, ...), never hardcoded at the API level | Proof (§1.8) |
| `releaseAsset` | `GET /v1/openp2p/trades/by-intent/:intentId`, then `POST /v1/settlement/escrow/:id/release` (by-intent errors, including `409 AMBIGUOUS_INTENT`, see §5) | Settlement (§1.5) |
| `dispute` | `GET /v1/openp2p/trades/by-intent/:intentId`, then `POST /v1/settlement/escrow/:id/dispute` (same by-intent errors, see §5) | Dispute (§1.9) |

**RFC-007 note:** an escrow's status is *designed* to eventually pass
through `PENDING_BANK_SETTLEMENT` between `payment-sent` and `release`
(§4 below) — a payment held/processing at the payer's financial
institution, not a failure state — but this value has not actually been
migrated into the real `EscrowStatus` enum yet (`DATABASE.md`, noted
2026-07-19). `dispute` now resolves through an explicit escalation order
(Policy Engine → OpenAgents → a Trusted Arbitrator via
`ArbitrationProvider` → Settlement) before ever reaching human
arbitration — the verb and its route are unchanged, only what happens
internally after the call.

**Revision note (Protocol Freeze, v8.3):** this verb table used to have
`confirmFiat`, hardcoding one specific `claimType` (`payment_sent`) into
the top-level API surface — a P2P-trading-specific leak into what's
supposed to be the universal Intent interface, flagged by the Protocol
Quality Review and confirmed correct. `submitProof` replaces it: a
`SwapIntent` submitting an `oracle_verified` proof, or a future
`LoanIntent` submitting `collateral_held`, use the exact same verb — the
Core never needs to know a new `claimType` exists.

**Why both layers exist:** the module-namespaced REST routes in the rest
of this document (`/v1/openp2p/`, `/v1/settlement/`, etc.) are the
*implementation* — how the reference implementation's Fastify server
actually routes HTTP requests, module by module, matching
`ARCHITECTURE.md`'s layer separation. The Intent verbs above are the
*interface* — what `@satsails/p2p-trading-sdk` (`SDK_GUIDE.md`) exposes to an
application, and what any future non-TypeScript implementation must expose
too, regardless of how its own internal routing is organized. An
application built on Sails should never need to know that `releaseAsset`
happens to be implemented by calling into the OpenSettlement module — that
is exactly the kind of module-awareness the protocol is supposed to hide.

---

## 1. Namespacing Convention (mandatory going forward)

All routes follow: **`/v1/{module}/{resource}`**

This lets any integrator know exactly which protocol module they're calling
into. The legacy routes below (`/offers`, `/trade/*`, `/escrow/*` with no
module prefix) are what currently exists in old code fragments — they must
be migrated to the namespaced form as part of the `Meses 1-3` roadmap phase.
Keep a temporary alias layer during migration so existing integrators don't
break; do not delete the legacy path until a deprecation window has passed.

---

## 1B. Intent Engine — `/api/v1/intents` (legacy/reference cross-cutting coordination infrastructure)

This route sits outside the `/v1/{module}` convention because Intent is a
cross-cutting protocol primitive and the legacy/reference Intent Engine
(`intent-engine.ts`) owns this implementation path rather than any one
module. This describes the historical/reference implementation topology; it
does not assign the Intent Engine to the modern Pure Sails Core, Runtime, or
a Module.

| Method | Path | Description |
|---|---|---|
| POST | `/v1/intents` | `{ type: 'TradeIntent', payload, agentId? }`. A `TradeIntent` for asset `LN_BTC` is refused with `409` and `code: 'RAIL_CLOSED'`. Requires auth — `participantId` is derived from the session (`requireAuth`), never accepted from the body. Runs the full `CREATED → VALIDATED → COORDINATED` lifecycle (RFC-012) before returning. |
| DELETE | `/v1/intents/:id` | Requires auth. Unknown Intent `404 NOT_FOUND`. Only the Intent's own `participantId` may cancel it — `403 FORBIDDEN` otherwise, checked before anything else. **Additive, 2026-11-15 (E21 slice 1, PR #651):** an Intent that an Offer or a Trade references (an Offer's Intent, or a trade's own `tradeIntentId`) answers `409 INTENT_BOUND` and is not changed; it moves only with its Offer (`PATCH /v1/liquidity/offers/:id/status`) or its trade (`PATCH /v1/openp2p/trades/:id/status`). |

Not documented here until a gap audit found `POST`/`DELETE` had no auth
at all (`THREAT_MODEL.md` §4) — added alongside that fix rather than
left undocumented once it was corrected.

---

## 2. Sails OpenIdentity — `/v1/identity/`

| Method | Path | Description |
|---|---|---|
| POST | `/v1/identity/register-challenge` | Issue a one-time registration challenge for a public key (unauthenticated; Issue #302) |
| POST | `/v1/identity/participants` | Register a new identity — requires `{ publicKey, signature, displayName? }`: proof of possession of the key over the registration challenge, signed message `sails-registration-proof-of-possession:v1:<challenge>:<displayName or empty>` (UTF-8). Already-registered keys are rejected (400); missing/invalid/stale/consumed proof is 401 (Issue #302) |
| GET | `/v1/identity/participants/:id` | Fetch a participant's profile |
| POST | `/v1/identity/challenge` | Issue an auth challenge |
| POST | `/v1/identity/authenticate` | Verify the signed challenge, issue session token |
| POST | `/v1/identity/ws-ticket` | Authenticated bearer request; issue a short-lived, single-use WebSocket ticket |

Legacy equivalents (pre-namespacing): `POST /identity/create`, `GET
/identity/:id`, `POST /identity/challenge`, `POST /identity/authenticate`,
`POST /identity/verify-signature` (dev utility), `GET /identity/keypair`
(⚠️ dev-only, generates test keypairs — must never be exposed in production).

---

## 3. Sails OpenLiquidity — `/v1/liquidity/`

| Method | Path | Description |
|---|---|---|
| GET | `/v1/liquidity/offers` | List offers, filterable by asset/side/paymentMethod/price range |
| POST | `/v1/liquidity/offers` | Publish a new offer. Refused with `409` and `code: 'RAIL_CLOSED'` for asset `LN_BTC` (closed for Day 0 in every environment); nothing is created. |
| GET | `/v1/liquidity/offers/id/:id` | Single offer, including the seller's public profile fields |
| GET | `/v1/liquidity/offers/:asset/book` | Order book: bids + asks + spread for one asset |
| GET | `/v1/liquidity/offers/mine` | *(new 2026-08-01)* The authenticated caller's own offers, including non-ACTIVE ones — never a query param, always derived from the session |
| PATCH | `/v1/liquidity/offers/:id/status` | Pause / activate / cancel an offer |
| POST | `/v1/liquidity/offers/:id/envelopes` | Requires auth; only the Offer's owner. Body: the OfferEnvelope signed by the owner's key (`logicalOfferId` = the Offer id, `expiresAt` at most 30 days ahead). `201 { id, contentDigest, equivocationDetected? }`. At most 32 revisions per Offer and 1000 per owner (`409 ENVELOPE_LIMIT`); 10 requests per minute per participant. A later `ACTIVE` revision replaces an earlier `CANCELLED` one. |
| GET | `/v1/liquidity/offers/:id/envelopes/latest` | Requires auth. `{ status: 'RESOLVED', envelopeId, contentDigest, envelope }` or `{ status: 'EQUIVOCATED', revision }`; `envelopeId` is the trade's `acceptedEnvelopeId`. |
| POST | `/v1/liquidity/match` | Find the best match for a given Intent |

Legacy equivalents: `POST /offers`, `GET /offers`, `GET
/offers/orderbook/:asset`, `PATCH /offers/:id/status`.

---

## 4. Sails OpenSettlement — `/v1/settlement/`

**Custody note (RFC-019):** the `WDK_USDT_EVM` `SettlementProvider`
these routes call into when active is a server-custodial reference
implementation, not the protocol's normative custody model — see
`CRYPTOGRAPHIC_MODEL.md` §5 for the full mechanics and
`rfcs/RFC-019-settlement-custody-reference-vs-normative.md` for the
registered migration plan.

**RFC-020 (`SAFE_GUARD_EVM`) — wired in, no new routes needed
(2026-07-28):** RFC-020 §4's own OpenAPI draft sketched new
`/v1/openp2p/escrows/:escrowId/evm/...` paths, but the real
implementation (`safe-guard-evm.provider.ts`) reuses the exact same
`initiate-release`/`initiate-refund`/`submit-transaction-signature`/
`pending-transaction` routes documented below — they're already generic
over `escrow.type` via `SIGNATURE_COLLECTION_PROVIDERS`, so `SAFE_GUARD_EVM`
picked them up automatically once registered. Its stored payload is a
JSON bundle (an unsigned `PackedUserOperation` + real `userOpHash`,
opaque to this service exactly like `LIGHTNING_HODL`'s own bundle), and
each `submit-transaction-signature` body is a bare 65-byte hex ECDSA
signature over that `userOpHash`, not a PSBT. **Still not callable
end-to-end:** `lockFunds`/`verifyLock`/the bundler-submission step of
`finalize` all throw a clear error — no live EVM RPC/bundler in this
environment. See `rfcs/RFC-020-non-custodial-evm-settlement.md` and
`CRYPTOGRAPHIC_MODEL.md` §5.1.

| Method | Path | Description |
|---|---|---|
| POST | `/v1/settlement/escrow` | Create an escrow for a trade. Refused with `409` and `code: 'RAIL_CLOSED'` for asset `LN_BTC` or `type: 'LIGHTNING_HODL'` (closed for Day 0 in every environment); nothing is created, and existing `LIGHTNING_HODL` escrows keep their dispatch, refund and recovery paths. New Gen-1 BTC escrows are closed: an explicit `type: 'MULTISIG'` is refused with `409` and `code: 'GEN1_CREATION_CLOSED'`, nothing created. Without `type`, a BTC escrow takes the rail of the trade's committed (signed) pair verbatim (other assets keep their previous resolution, and a `MOCK` pair is not followed): a `MULTISIG_TAPROOT` pair creates that escrow; a `MULTISIG` pair, or a BTC trade with no committed pair, gets the same `409 GEN1_CREATION_CLOSED` (it used to create a `MULTISIG` escrow). No type is ever switched for another. Existing `MULTISIG` escrows keep every step. |
| GET | `/v1/settlement/escrow/:id` | Escrow detail + event history. `data.disputes` (added 2026-08-03) — at most one entry in practice (`Dispute.@@unique([tradeId])`), the only way for a trade party who didn't open a dispute to ever learn its `disputeId` (previously only the opener's own `POST .../dispute` response carried it). `data.distributionPolicyFreezes[]` (added 2026-08-23, Missão 11 Fase 7.2) — one entry per confirmed fee-collection generation this escrow's `FeeObligation` has ever had (normally one; more than one only after a reorg + reconfirmation), each carrying the `DistributionPolicyVersion` (`id`, `label`, `publishedAt`, `recipients[]`: `recipientId`/`class`/`label`/`weightPct`) that was independently frozen for THAT generation at the moment it was confirmed — `null` `distributionPolicy` is a real, permanent outcome when zero policy was published at confirmation time, never backfilled. This is the historical-verification surface: it proves what governed a *specific past* generation, immune to a later policy rotation, unlike a "current live policy" lookup. No internal accounting data (`EntitlementLedgerEntry`) or `createdBy`/internal metadata is exposed. `data.custodyModel` (added 2026-08-24, Missão 11 Fase 9.1 §10) — this escrow type's own disclosed custody model, a real, distinctly-worded string per `SettlementProvider` implementation (e.g. `client-held-buyer-seller-keys-server-held-arbiter` for MULTISIG/LIGHTNING_HODL, `client-held-buyer-seller-keys-server-held-kms-arbiter` for SAFE_GUARD_EVM, `server-custodial-reference-implementation` for WDK_USDT_EVM) — `null` for MOCK and any provider that hasn't stated one; never a fabricated or marketing-only label. **Scope, not a completeness claim (2026-09-06):** `custodyModel` discloses key-custody topology only — MULTISIG and LIGHTNING_HODL sharing this exact string does not mean they share equivalent guard maturity. MULTISIG additionally has fail-closed capability-profile enforcement (`capability-profile.ts`) that LIGHTNING_HODL does not; see `docs/PROVIDER_SUBSTITUTION_INVARIANCE_EVIDENCE.md` for the current per-rail guard disclosure. |
| POST | `/v1/settlement/escrow/:id/submit-key` | `MULTISIG`/`LIGHTNING_HODL` only (2026-07-27 client-held-keys pass). Buyer or seller submits only their own public key (generated client-side, `@satsails/p2p-trading-sdk`'s `generateEscrowKeypair()`) — `403` if the caller isn't a counterparty. Once both have submitted, the real deposit address is derived and persisted onto `Escrow.multisigAddr` (null until then). Idempotent per role. `SAFE_GUARD_EVM` reuses this same route/mechanism for its own buyer/seller keys (the compressed secp256k1 pubkey is decompressed and turned into a real Ethereum address, see `safe-guard-evm.provider.ts`'s `ethereumAddressFromCompressedHex()`) — but `Escrow.multisigAddr` is never actually populated for it, since deploying the real Safe needs live EVM RPC infrastructure this environment doesn't have. |
| POST | `/v1/settlement/escrow/:id/lock` | `CREATED → FUNDS_LOCKED`. Optional body `{ outpoint: "txid:vout" }`, Bitcoin escrows only: the deposit the seller chooses. With several outputs of the exact amount (`409 FUNDING_AMBIGUOUS`) it names the one that funds the escrow. An output of another amount (`409 FUNDING_AMOUNT_MISMATCH`) never funds it: after the trade is cancelled, naming it records it at its real value, and it can only be refunded (`409 DEPOSIT_REFUND_ONLY` on a release or split). Refused with `409 FUNDING_EXACT_DEPOSIT_PRESENT` while an output of the exact amount is at the address, unconfirmed included, and `409 FUNDING_OUTPUT_NOT_FOUND` when the named output is not available to this escrow. |
| POST | `/v1/settlement/escrow/:id/payment-sent` | `FUNDS_LOCKED → PAYMENT_PENDING`. For a `MULTISIG_TAPROOT` escrow, both parties must first have authorized a payout address for the funded deposit; otherwise `409` `GEN2_PAYOUT_ADDRESSES_REQUIRED` and nothing is recorded (a dispute can still be opened). After the buyer signed the cooperative refund of that deposit: `409` `GEN2_REFUND_SIGNED_BY_BUYER`, nothing recorded. |
| POST | `/v1/settlement/escrow/:id/release` | `PAYMENT_PENDING → COMPLETED` (the `PENDING_BANK_SETTLEMENT` source state below is designed, not yet a real starting point — see the note below the table). Body: `{ toAddress? }` — **optional as of 2026-08-04**, falls back to the buyer's own registered `PayoutAddress` for this escrow's asset if omitted (see `POST /v1/settlement/payout-addresses` below), throwing a clear error only if neither exists. When `ENFORCE_CAPABILITIES=true` (RFC-014) and/or `REQUIRE_DUAL_APPROVAL_RELEASE=true` (RFC-015, both default `false`), `escrow.service.ts`'s `releaseFunds()` — the single real choke point this route, `executeSettlement()`, and arbitrated `resolveDispute()` all funnel through — checks a capability grant and/or (on the non-disputed path only) two recorded counterparty approvals before proceeding. **`MULTISIG`/`LIGHTNING_HODL`/`SAFE_GUARD_EVM` reject this route** (`EscrowError`, "not directly callable") — buyer/seller keys are client-held for all three, so release goes through `initiate-release`/`submit-transaction-signature` below instead. |
| POST | `/v1/settlement/escrow/:id/initiate-release` | `MULTISIG`/`LIGHTNING_HODL`/`SAFE_GUARD_EVM` only (Phase 2, 2026-07-27; `SAFE_GUARD_EVM` added 2026-07-28). Body: `{ toAddress? }` (a bech32 testnet address for `MULTISIG`, a raw script hex for `LIGHTNING_HODL`, a 0x-prefixed Ethereum address for `SAFE_GUARD_EVM`) — same optional/`PayoutAddress`-fallback behavior as `release` above. Runs the same authorization `release` above does, then builds and persists an unsigned release transaction (`EscrowPendingTransaction`) — does **not** transition the escrow or move funds yet. The stored payload is a bare PSBT for `MULTISIG`, a JSON bundle (`{arkTxPsbtBase64, checkpointsPsbtBase64[], expectedPubkeys[]}`) for `LIGHTNING_HODL`, or a JSON bundle (`{path, userOp, userOpHash, toAddress, preEmbeddedSignature?}`) for `SAFE_GUARD_EVM` — opaque to this service in every case. Response's `requiredSigners` lists which participant ids must each call `submit-transaction-signature` below (on a `DISPUTED` release, only one — the arbiter's own required signature is pre-embedded at build time; for `SAFE_GUARD_EVM` this pre-signing call needs a real `AWS_KMS_KEY_ID` configured, see `.env.example`). `409`-equivalent `EscrowError` if a signing round is already in flight. |
| POST | `/v1/settlement/escrow/:id/initiate-refund` | Mirror of `initiate-release` above, for refund. For `SAFE_GUARD_EVM`, `toAddress` in the response is derived automatically from the seller's own submitted pubkey — not supplied by the caller. |
| POST | `/v1/settlement/escrow/:id/submit-transaction-signature` | Body: `{ signedPsbtBase64, pendingTransactionId? }` (`pendingTransactionId`, Issue #239: refused unless it is the escrow's live round; for `MULTISIG` the PSBT must add exactly one `SIGHASH_ALL` signature, strict DER and low-S (a high-S signature is refused with `409`, never normalized), by the caller's registered key, valid over Sails' own copy of the round, and a cooperative round accepts no signature once the escrow is `DISPUTED`) — the caller's own independently-signed copy of the pending transaction's unsigned payload (sign client-side with `@satsails/p2p-trading-sdk`'s `signEscrowPsbt()` for `MULTISIG`, `signEscrowArkTx()` for `LIGHTNING_HODL`; for `SAFE_GUARD_EVM` this is a bare 0x-prefixed 65-byte ECDSA signature over the bundle's `userOpHash`, despite the field's PSBT-shaped name — genuinely opaque to this service). `403` if the caller isn't one of `requiredSigners`. Once every required signer has submitted, combines and finalizes for real — the response's `complete: true` means the escrow has actually transitioned (`COMPLETED`/`REFUNDED`) with a real `txReleaseId`; `complete: false` means still waiting on other signers. For `MULTISIG` (Issue #299), an error from the final broadcast (no answer, 5xx, 429, a rejection) is an UNKNOWN outcome: the escrow stays in its claimed status with no `txReleaseId`, a dispute is refused, and reconciliation re-sends the same transaction or converges from the chain (a rejection it cannot converge is listed for manual review); only a round that cannot be built returns the escrow to its prior status. For `SAFE_GUARD_EVM` (real as of 2026-08-01: CREATE2 address prediction, on-chain balance checks, real `eth_sendUserOperation` bundler submission), `complete: true` requires `SAFE_GUARD_EVM_BUNDLER_URL` configured — without it, combining succeeds but the final broadcast throws a clear config error rather than silently stalling. |
| GET | `/v1/settlement/escrow/:id/pending-transaction` | The in-flight signature-collection round for this escrow, if any (`404` otherwise). Trade parties and the assigned arbiter only. **No signature material is returned (Issue #239):** the response carries the round (`unsignedPsbtBase64`, `requiredSigners`, intent metadata) and `signedBy: [{ participantId, submittedAt }]`, never another participant's signed PSBT. Each signer signs the unsigned payload independently; Sails combines server-side. |
| GET | `/v1/settlement/escrow/:id/party-absence-signals` | F32 alternative A, `MULTISIG` only (other rails answer `status: NAO_APLICAVEL`). Trade parties and the assigned arbiter only. **Read-only operational evidence** while a dispute ruling waits for the required party's signature: signals S0, S1, S3, S4, S5, S7, S9, S10 (+ S6, S8 informative), each `OBSERVADO` / `NAO_OBSERVADO` / `DESCONHECIDO`, two separate intervals (`sinceRulingMs`, `sinceCurrentRoundMs`, application clock) and a `disclosure`. It **does not prove that a party is unavailable** and never authorizes any action on the funds. See `docs/F32_PARTY_ABSENCE_LIMITATION.md`. |
| POST | `/v1/settlement/escrow/:id/cancel-pending-transaction` | Issue #239, `MULTISIG` only (`LIGHTNING_HODL`/`SAFE_GUARD_EVM` are refused). Body: `{ pendingTransactionId }`, the exact round (`EscrowPendingTransaction.id`). Only the trade's **seller** may call it, only while the escrow is neither `DISPUTED` nor terminal, and only for a cooperative round that is not fully signed, has no execution evidence and whose funding outpoint is provably unspent (a spent or unreadable outpoint is refused). Response `{ outcome: 'CANCELLED', retirementId, note }` or `{ outcome: 'GONE' }` (the round no longer exists). **Retired, not revoked:** Sails stops collecting and executing the round and records it append-only, but signatures already handed out stay valid for that exact transaction until the funding outpoint is spent by another one; if that transaction is broadcast anyway, reconciliation reports it for manual review. In a dispute, only a valid ruling replaces a cooperative round. |
| POST | `/v1/settlement/escrow/:id/approve-release` | RFC-015 two-person control. Records the caller as having approved this escrow's release — only `Trade.buyerId`/`sellerId` may call it, `403` otherwise. Idempotent (calling twice is a no-op). Response includes `readyToRelease` (`true` once both counterparties have approved). Has no effect unless `REQUIRE_DUAL_APPROVAL_RELEASE=true`. |
| GET | `/v1/settlement/escrow/:id/release-approvals` | Lists recorded approvals for an escrow plus `readyToRelease`. |
| POST | `/v1/settlement/escrow/:id/dispute` | `→ DISPUTED`. Delegates to `dispute.service.ts`'s `raiseDispute()` (persists a `Dispute` row + assigns an arbiter), not `escrow.service.ts`'s `openDispute()` directly — that's the lower-level transition `raiseDispute()` calls as its first step. Body: `{ reason, evidence? }`. **`evidence` accepts at most 20 descriptors per request** (`MAX_INITIAL_DISPUTE_EVIDENCE`, added 2026-11-29): 21 or more are rejected with `400 VALIDATION_ERROR` (`too_big` on `evidence`) before any lookup or state change. This bounds the opening request only, not the dispute's total evidence; attach more with `POST /v1/settlement/disputes/:id/evidence`, one descriptor per call. |
| POST | `/v1/settlement/escrow/:id/refund` | `→ REFUNDED`. Same `MULTISIG`/`LIGHTNING_HODL`/`SAFE_GUARD_EVM`-rejects/use-`initiate-refund`-instead note as `release` above. |
| GET | `/v1/settlement/disputes` | UI-audit gap, closed 2026-08-03 — every dispute action below was already real and callable, but nothing let an arbiter discover which disputes are actually assigned to them. Requires auth; always scoped to the caller's own `arbiterId` (never a client-supplied filter — same "scoped to whoever is authenticated" rule `GET /v1/openp2p/trades`/`GET /v1/liquidity/offers/mine` already follow). Query: `limit`/`offset` (same 1-50/default-10 pagination convention). |
| GET | `/v1/settlement/disputes/:id` | Requires authentication and is scoped to the trade parties or assigned arbiter. `404` for an unknown id. |
| POST | `/v1/settlement/disputes/:id/resolve` | Only the assigned arbiter (RFC-007 D4) may call this. `ruling`: `RELEASE` (releases to `releaseToAddress`), `REFUND`, or `SPLIT` (RFC-021 D9, 2026-08-02 — also takes `refundToAddress`/`splitBuyerBps`; real for `MOCK`/`WDK_USDT_EVM`/`MULTISIG`, rejected with a specific error for `SAFE_GUARD_EVM`/`LIGHTNING_HODL` — see that RFC's own D9 section). **`releaseToAddress`/`refundToAddress` are optional as of 2026-08-04** — if omitted, `escrow.service.ts` falls back to the buyer's/seller's own registered `PayoutAddress` (`POST /v1/settlement/payout-addresses` below) for the escrow's asset, throwing a clear error only if neither an explicit address nor a registered one exists. `splitBuyerBps` has no such fallback and is still required up front for `SPLIT`. Requires `TRUSTED_ARBITRATORS` configured (`.env.example`) — returns a config error otherwise, not a boot failure. **`authoritySignature`/`authorityIssuedAt` are now REQUIRED (Missão 13 Fase 2, INV-12, 2026-08-29)** — an Ed25519 signature (hex) over the canonical decision (`disputeId`, `escrowId`, `appealRound`, the caller's own `authorityId`, `ruling`, the SPLIT `buyerBps` or `null`, and `authorityIssuedAt` itself), verified server-side against the caller's own registered `User.publicKey` before any settlement action runs — a request with a matching `arbiterId` but no valid signature is rejected (`403`), never falling back to trusting the request body alone. The SDK's `resolveDisputeWithWallet()` builds and signs this automatically; see `docs/API_STABLE.md` and `src/modules/open-settlement/arbitration-authority.ts` for the full construction. |
| POST | `/v1/settlement/disputes/:id/appeal` | RFC-021 D6. Either trade party may reopen a `RESOLVED` dispute for a larger, more reputation-weighted appeal panel — only meaningful under `ARBITRATION_MODE=market`. Response includes `appealFeeRequired` (real, collected — `DisputeAppealFee`, settled FORFEITED/REFUNDED once the appeal panel rules). |
| POST | `/v1/settlement/disputes/:id/evidence` | RFC-021 D8, added 2026-08-02. Either trade party attaches more evidence (`{ type, uri?, note? }`) to their own open dispute — `raiseDispute()`'s own initial `evidence` param only covers what existed at open time. Transitions `OPENED`/`EVIDENCE_SUBMITTED` → `EVIDENCE_SUBMITTED`. May trigger a QVAC advisory recommendation server-side (`QVAC_AUTO_RESOLUTION_ENABLED`, off by default; the recommendation never executes a settlement) — this call itself only ever returns the updated `Dispute` row, never a ruling. |
| POST | `/v1/settlement/disputes/:id/contest` | RFC-021 D8. Either trade party rejects a proposed QVAC recommendation (`status: AUTO_PROPOSED`; advisory only, never executed) before its `autoResolutionDeadline`, reverting to `EVIDENCE_SUBMITTED` (an uncontested proposal also returns there when the window expires) and falling back to the already-assigned human arbiter — no new arbiter assignment happens. `400` once the window has closed or if there is no pending automated resolution. |
| GET | `/v1/console/fee-statement` | Console session with a `WALLET_INTEGRATOR` or `NODE_OPERATOR` role; owner = the grant's `scopeId`, which must be an existing user. Body: `state: "OK"` plus the same fields as `/v1/settlement/fee-statement`, or `state: "NO_RECIPIENT"` with `entries: null` when no distribution recipient is registered for that user (unavailable, not zero). `503 FEE_STATEMENT_NOT_OPEN` on a production node until key possession is proven. Rehearsal only. |
| GET | `/v1/settlement/fee-statement` | Requires auth; returns only the caller's own fee entitlements (issue #888), newest first, `?limit` (max 50) and `?offset`. `state` is `OK`, or `NO_RECIPIENT` with `entries: null` when no distribution recipient is registered for the caller (unavailable, not zero). `status`: `RECEIVABLE`, `REVERSED` or `UNDER_REVIEW` (reorg not yet reconciled). `txid`, `confirmations.current` and `batch` are null until a payout exists. A failed read is an error, never an empty list. Recipients are bound to participants by `DistributionRecipient.identityKey`; nothing creates that binding yet. |
| POST | `/v1/settlement/payment-accounts/:accountHash/sign` | RFC-021 D5. Requires auth. Only the counterparty of a completed, undisputed trade with the account's owner can sign, when that trade used the account's payment method and was completed after the account was registered; otherwise `403`. An account already signed is returned unchanged. |
| POST | `/v1/settlement/payout-addresses` | BACKLOG.md's own "Participant payout address" gap, closed 2026-08-04. Body: `{ asset, address }` — registers/overwrites (idempotent upsert) the caller's own payout address for that asset. One row per (participant, asset); a BTC address and an EVM address are unrelated values, not one field. |
| GET | `/v1/settlement/payout-addresses/:participantId/:asset` | Requires auth, self-scoped — `403` unless the caller's own id matches `:participantId` (corrected 2026-09-13, F-06/System Coherence & Integration Audit; was public/no-session, which described no real caller). `404` if the caller has never registered an address for that asset. |

`PENDING_BANK_SETTLEMENT` (RFC-007 D3) is a *designed* additive status
between `PAYMENT_PENDING` and `COMPLETED` — no new route would be needed
once it lands, the existing `release`/`dispute` routes would handle it
as a valid source state. **Not yet migrated into the real `EscrowStatus`
enum** (`DATABASE.md`, noted 2026-07-19) — this paragraph previously
read as if it already were.

Legacy equivalents: `POST /escrow/create`, `GET /escrow/:id`, `GET
/escrow/trade/:tradeId`, `POST /escrow/lock`, `POST /escrow/payment-sent`,
`POST /escrow/release`, `POST /escrow/dispute`, `POST /escrow/refund`.

**Note:** these routes exist now (`modules/open-settlement/settlement.routes.ts`),
wrapping `escrow.service.ts`'s class methods (`createEscrow`, `lockFunds`,
`markPaymentSent`, `releaseFunds`, `refundFunds`, `getEscrow`,
`getEscrowByTrade`) and `dispute.service.ts`'s `raiseDispute()`/
`resolveDispute()` directly — this was previously the gap `TODO.md`
tracked; see that file's "Resolved Items" section.

**Client-side helper, no route (STG-001-C):** `decodeBitcoinAddressNetwork(address)` in the SDK returns the network
an address really belongs to (`'mainnet'`, `'testnet'`, `'regtest'`) by full decode, or `null` when it decodes on no
Bitcoin network. A wallet that may sign only on a test network treats both `null` and `'mainnet'` as a refusal. Base58
test addresses report `'testnet'`; only bech32 `bcrt1…` reports `'regtest'`.

---

## 5. Sails OpenP2P — `/v1/openp2p/`

| Method | Path | Description |
|---|---|---|
| GET | `/v1/openp2p/trades` | Requires auth; the caller's own trades, `?limit` (max 50) and `?offset`. Each trade carries `settlement` (`{ txid, confirmations, fee }` or null): `confirmations` is null when not read, never zero; only MULTISIG is read, at most 20 per page, and a reading (or its failure) is reused for 60 s. |
| POST | `/v1/openp2p/trades` | Start a trade from an offer. Refused with `409` and `code: 'RAIL_CLOSED'` when the offer's asset is `LN_BTC`; nothing is created. Optional `acceptedEnvelopeId` (the signed Offer envelope revision accepted): refused with `400` when it is not an acceptable revision of that Offer. |
| GET | `/v1/openp2p/trades/:id` | Trade detail with escrow + messages + originating offer. `offer.paymentDetails` is always returned to the Offer's owner; the other party reads it while the escrow is `FUNDS_LOCKED`, `PAYMENT_PENDING`, `DISPUTED` or `EXPIRED` and the trade is neither completed nor cancelled, and `null` otherwise. `offer.paymentMethod` is always returned. The by-intent route below follows the same rule. |
| GET | `/v1/openp2p/trades/by-intent/:intentId` | Resolve an `intentId` to the Trade it produced (RFC-018) — new, backs `@satsails/p2p-trading-sdk`'s `dispute()`, `releaseAsset()` and `openp2p.getTradeByIntent()`. Requires auth. **Caller-scoped, 2026-11-15 (E21 slice 1, PR #651):** a trade's own Intent (`tradeIntentId`) resolves to that trade for its buyer and seller; an Offer's Intent resolves to the caller's only trade on that Offer. Several of the caller's trades on it: `409 AMBIGUOUS_INTENT`, `details: { tradeIds }` (the caller's own trades only; before, one was picked arbitrarily). A non-party and an unknown Intent both get the same `404 NOT_FOUND` (a non-party got `403` before). |
| PATCH | `/v1/openp2p/trades/:id/status` | Update trade status (ACTIVE/DISPUTED/CANCELLED) |
| WS | `/v1/openp2p/chat` | WebSocket negotiation channel (see below) |
| GET | `/v1/openp2p/chat/:tradeId/messages` | Message history for a trade |

Legacy equivalents: `POST /trade/create`, `GET /trade/:id`, `PATCH
/trade/:id/status`, `WS /ws`, `GET /chat/:tradeId/messages`, `GET
/chat/online`.

### Trade admission and accepted offer revision (E21 R1)

`TradeService.createTrade()` supports an optional `acceptedEnvelopeId`
that is fixed at creation and references an append-only offer-envelope
row. Migration `20261121120000_trade_accepted_envelope` checks owner,
active status, database-clock expiry, absence of a locally known higher
or conflicting revision, asset, side, price, payment method and amount
bounds. The foreign key restricts deletion of the referenced row. The
trigger does not reverify signatures (repository ingestion performs
verification), compare network/rail semantics, or establish global
revision convergence. Its owner/terms checks do not independently prove
a logical-offer-to-legacy-Offer mapping.

This is a service/database capability: the current canonical HTTP trade
creation route does not expose or forward `acceptedEnvelopeId`. Omission
retains legacy Offer-only admission with a NULL reference. The service's
optional idempotency key binds the offer ID, amount and accepted envelope
ID when supplied; this is not cross-node inventory reservation or
bilateral signed acceptance. See `tests/integration/tradeAcceptedEnvelope.test.ts`
for the scoped database/admission test cases and Issue #105 for remaining
Day-0 evidence requirements.

### WebSocket authentication

Obtain a ticket from `POST /v1/identity/ws-ticket` using the HTTP bearer
session, then connect to `/v1/openp2p/chat?ticket=...` or
`/ws/relay?ticket=...`. Do not put the HTTP session token in the URL.
Both routes resolve the ticket through `atomicConsume()` in Redis
(Issue #301), binding the connection to the stored participant ID.
Corrected 2026-11-29 (Issue #312): a ticket is accepted only while the
session that issued it is live; an open connection is not closed when
the session ends.
Each connection attempt requires a fresh ticket. A leaked unused ticket
can still be consumed by another party before its expiry; single-use
consumption is not proof of possession of the original identity key.
The ticket is participant-bound, not route-bound. Its TTL governs
connection admission, not the lifetime of an established socket;
these handlers do not continuously revalidate the HTTP session.
Chat checks trade participation on JOIN_TRADE and SEND_MESSAGE and
assigns the sender from the authenticated connection. Ticket authentication
does not establish message-level signatures, replay protection, relay
confidentiality or economic authorization.

### WebSocket protocol (client → server)

```json
{ "type": "JOIN_TRADE", "payload": { "tradeId": "..." } }
{ "type": "SEND_MESSAGE", "payload": { "tradeId": "...", "content": "...", "msgType": "TEXT" } }
{ "type": "LEAVE_TRADE", "payload": { "tradeId": "..." } }
{ "type": "PING", "payload": {} }
```

`msgType` is one of `TEXT` (default), `IMAGE`, `FILE` or `ENCRYPTED_TEXT`; any other value is refused. For
`ENCRYPTED_TEXT`, `content` is the client's end-to-end ciphertext (at most 10000 characters): the server stores and
relays it as is and never decrypts or parses it.

### WebSocket protocol (server → client)

```
NEW_MESSAGE            — a new chat message in a joined trade room
TRADE_STATUS_UPDATE    — trade status changed
ESCROW_STATUS_UPDATE   — escrow status changed (auto-pushed via event bus)
RISK_WARNING           — SocialEngineeringAgent (RFC-007 D7 / RFC-017) flagged
                          a message; off by default (SOCIAL_ENGINEERING_DETECTION),
                          detection only — never blocks or alters the trade
USER_ONLINE / USER_OFFLINE
PONG
ERROR
```

---

## 6. Sails OpenReputation — `/v1/reputation/`

| Method | Path | Description |
|---|---|---|
| GET | `/v1/reputation/:participantId` | Full score breakdown |
| GET | `/v1/reputation/peer/:peerId` | Same score breakdown, looked up by the participant's current transport `peerId` (RFC-013) instead of internal `participantId` |
| GET | `/v1/reputation/leaderboard` | Top participants by score |
| POST | `/v1/reputation/rate` | Rate a completed trade (score 1-5) |
| POST | `/v1/reputation/vouch` | RFC-021 D7, added 2026-08-02. Body: `{ voucheeId }`. Not a KYC/identity check — a real protocol-native attestation with the caller's own reputation on the line. `400` if the caller doesn't meet the eligibility bar (`>= 3` completed trades, positive reputation) or has already vouched for this vouchee. Pre-signs the vouchee's first `PaymentAccount` once they register one. |

Legacy equivalents: `GET /reputation/:userId`, `GET
/reputation/leaderboard`, `POST /reputation/rate`.

**RFC-007 note:** `POST /rate` is informational feedback only as of
RFC-007 — it no longer feeds the score `GET /:participantId` returns.
`ReputationScore` is computed exclusively from `recordOutcome()` /
`SettlementOutcome` events (`PROTOCOL_SPECIFICATION.md` §1.6). A trade
cancelled by agreement always classifies Neutral and can never reduce the
counterparty's score, regardless of any `rate()` call made against it.

**RFC-013 note:** `GET /v1/reputation/peer/:peerId` resolves
`User.peerId` → `participantId`, then returns the exact same
`ReputationScore` shape — no new scoring logic. `peerId` is the Pears/HyperDHT transport key of the participant's node session.
**Corrected/Implemented 2026-11-27:** it is generated by the node (`PearNode.start()` takes no caller key) and is ephemeral per session, so it is a lookup key into this node's own records, not a portable economic identity. The link from `peerId` to the participant is mediated by this node (`User.peerId`), not a cryptographic binding. The score is computed and stored by this module on this node only: Today the score is computed and held by each node (reputation.service.ts); it is not independently verifiable evidence for other operators, and cross-operator portability is an objective that is not demonstrated.

---

## 7. P2P Transport (Infrastructure — Pears/HyperDHT) — `/v1/peers/`

| Method | Path | Description |
|---|---|---|
| POST | `/v1/peers/start` | Start a HyperDHT node for the caller's userId (via `PearNodeRegistry`). No body — the server generates its own ephemeral per-session Ed25519 identity (key-custody fix, 2026-08-09; used to take a caller-supplied secret key here, no longer does). |
| POST | `/v1/peers/stop` | Stop the caller's node |
| GET | `/v1/peers/status` | Connection status: peer count, active topics |
| POST | `/v1/peers/join-topic` | Announce on an asset-specific topic |
| POST | `/v1/peers/join-trade` | Open a private per-trade P2P channel |
| POST | `/v1/peers/broadcast-offer` | Broadcast an offer to connected peers |

**Implementation note:** these routes must call into `pearNodeRegistry`
(the `Map<userId, PearNode>` registry — see `NODE_ARCHITECTURE.md`), never
instantiate `PearNode` directly. This was a specific architectural fix
applied during code review to correctly support multiple concurrent users
in a single server process.

---

## 7B. Sails OpenAgents — Capability Registry — `/v1/capabilities/`

*(new — RFC-013, `rfcs/RFC-013-capability-registry-and-wallet-adapter.md`)*

| Method | Path | Description |
|---|---|---|
| POST | `/v1/capabilities/register` | Self-issued `CapabilityGrant` — the caller declares and grants themselves scope over their own capabilities. A `capabilityName` or scope entry over 100 characters, or more scopes than the largest canonical set (3), is refused with 400 before the registry runs |
| GET | `/v1/capabilities/:participantId` | List active (non-revoked) grants |
| POST | `/v1/capabilities/:grantId/revoke` | Revoke a grant |

**RFC-013 note:** this is the real implementation of RFC-005's
`CapabilityGrant` (`PROTOCOL_SPECIFICATION.md` §1.10). The Capability
Registry is a historical/reference coordination component
(`core/capability-registry.ts` in the legacy topology), not an
OpenAgents-owned resource and not an assertion that it belongs to the
modern Pure Sails Core. The routes live here because capability declaration
maps onto RFC-005's own `agent-delegation` capability, the closest existing
module owner. Only self-issued grants exist today — a real multi-party
issuance flow (a module operator granting scope to an agent it doesn't
control) is separate follow-up work, not claimed done here.

---

## 7C. Sails OpenProof — `/v1/proof/` (RFC-006, RFC-007, RFC-008)

Not previously documented here despite being real, working routes
(`proof.service.ts`/`proof.routes.ts`) — added alongside the RFC-007
D1/D2/D6 and RFC-008 D1 work (2026-08-04) that extended this surface,
rather than leaving the new routes documented next to nothing.

| Method | Path | Description |
|---|---|---|
| POST | `/v1/proof/claims` | `{ claimType, assertion, tradeId? }` — `tradeId` (added 2026-08-04, RFC-007 D6) scopes this Claim into `GET /v1/proof/trades/:tradeId/bundle` below; optional, not every Claim is trade-related. |
| POST | `/v1/proof/proofs` | `{ claimId, evidence, claimedHash? }` — `evidenceHash` is always this server's own `sha256(canonicalize(evidence))`, never `claimedHash` as-is (a mismatch is recorded via `proof.hash_mismatch_detected`, not rejected). Also runs RFC-007 D1's duplicate check (`proof-registry.ts`) — a real match from a *different* trade emits `proof.duplicate_detected`, never blocks. |
| POST | `/v1/proof/proofs/:id/verify-nonce` | Issues a single-use nonce required before `verify` below accepts a verdict. |
| POST | `/v1/proof/proofs/:id/verify` | `{ verdict, nonce, reason? }` |
| GET | `/v1/proof/claims/:id/bundle` | Per-claim evidence bundle (claim + its proofs + their verifications). |
| POST | `/v1/proof/proofs/:id/evidence` | *(new, 2026-08-04, RFC-007 D2)* `{ mediaBase64, mimeType, signatureHex }` — stores real media bytes via `EvidenceProvider` (local filesystem by default) and persists an `EvidenceReference`. `signatureHex` must verify (Ed25519) against the authenticated caller's own registered `User.publicKey`, over `sha256("SAILS_EVIDENCE_V2|" + proofId + "|" + sha256hex(media))` (exactly 128 lowercase hex; *updated 2026-12-08*: previously the bare media digest, which is no longer accepted for new evidence; stored rows record `signatureVersion`) — a caller cannot attach evidence "as" someone else. |
| POST | `/v1/proof/evidence/:id/anchor` | *(new, 2026-08-04, RFC-008 D1)* Submits the `EvidenceReference`'s hash to a real, live OpenTimestamps calendar server, persisting the resulting `AnchorProof`. A genuine network call/cost — not automatic on every `evidence` submission above; a caller (or a future real Policy Engine hook) decides when it's warranted. |
| GET | `/v1/proof/trades/:tradeId/bundle` | *(new, 2026-08-04, RFC-007 D6; corrected 2026-11-28)* Requires an authenticated trade participant. Earlier wording described public read with no session; the route requires authentication and the service enforces trade participation (Issue #264). The real per-trade `EvidenceBundle` — every Claim/Proof/Verification/EvidenceReference for a trade, plus its real hash-chained Timeline (RFC-008 D2). Distinct from `GET /v1/proof/claims/:id/bundle` above (per-claim, already has its own real SDK/React-hook surface — kept unchanged). |

---

## 7D. Sails OpenAgents — Agent routes — `/v1/agents/` *(new, 2026-08-09)*

First HTTP surface for `QvacAgentProvider`'s structured-generation/risk
capabilities (`qvac-agent.provider.ts`) — real local LLM inference
(LLAMA_3_2_1B_INST_Q4_0, llama.cpp, no cloud dependency), previously
only reachable from the reference `BuyerAgent`/`SellerAgent`
implementations and `src/demo/pix-to-usdt-flow.ts`. Unblocked
`packages/sails-ui`'s "AI Negotiator" panel and `AgentRiskCard`, which
used to run a client-side simulation of these exact three calls
(disclosed as such in the UI) before this route existed — now call it
for real. **Scope note (Missão 07.3):** these three calls
(`generate-trade-intent`/`generate-offer-intent`/`assess-intent-risk`)
are the entire QVAC surface — a real LLM drafts a structured Intent/Offer
or assesses risk, once, given a goal/text. The subsequent offer search
(`POST /v1/intents/:id/propose`, `rfcs/RFC-023-qvac-negotiated-trade-proposal.md`)
that the "AI Negotiator" panel also drives is deterministic
price/reputation/amount matching against the Intent's own declared
limits — not a QVAC call. See that RFC for the real matching logic.

| Method | Path | Description |
|---|---|---|
| POST | `/v1/agents/generate-trade-intent` | `{ goal }` → `GeneratedTradeIntent` (`{ asset, side, maxValue, minValue, currency, fiatMethod }`). Acts for a buyer. |
| POST | `/v1/agents/generate-offer-intent` | `{ goal }` → `GeneratedOfferIntent` (`{ asset, side, minAmount, maxAmount, paymentMethod }`). Acts for a seller. |
| POST | `/v1/agents/assess-intent-risk` | `{ asset, side, maxValue?, minValue?, currency?, fiatMethod? }` (same restricted enums `POST /v1/intents`'s payload already validates, Fase 1 Red Team-hardened) → `IntentRiskAssessment` (`{ risk, reasoning, recommendation }`). |

All three require an active session (`requireAuth`) and share
`capability.routes.ts`'s revoke-route rate-limit tier
(`RATE_LIMIT_CRITICAL_MAX`/`_WINDOW`) — not because these calls carry
real authority or persist anything (they don't), but because each one
runs genuine local inference, a meaningfully more expensive operation
than a typical read or write even with no cloud cost involved.

---

## 7E. Sails Console access — `/v1/console/`

Operator access to the Sails Console. It is separate from participant authentication: no console role signs, moves funds, rules on a dispute or replaces a participant's key. Sign-in is by invitation and passkey only (no password, no e-mail): a passkey proves control of the Console account, never a wallet key, and losing or revoking Console access changes no wallet or fund.

| Sign-in route (public, rate limited) | Purpose |
|---|---|
| `POST /v1/console/register/options` `{ token, displayName }` | Start registration with an invitation; returns `{ challengeId, options }` for `navigator.credentials.create` |
| `POST /v1/console/register/verify` `{ token, challengeId, response }` | Store the passkey, spend the invitation and open a session (one transaction) |
| `POST /v1/console/login/options` | Returns `{ challengeId, options }` for `navigator.credentials.get` (discoverable credential, user verification required) |
| `POST /v1/console/login/verify` `{ challengeId, response, grantId? }` | Opens a session in the chosen role (default: the earliest). A fresh login is also how `TREASURY_VIEW` and `ADMIN` are entered |

A challenge works once and for 5 minutes. Every login failure answers `401 Login failed`. The first administrator's invitation is created offline with `npm run console:bootstrap-admin -- --created-by <label> --confirm-bootstrap`; the token is printed once.

All other routes require `Authorization: Bearer <console session token>`. A session holds one role and one scope at a time; account status and the grant are re-read on every request.

| Route | Role | Purpose |
|---|---|---|
| `GET /v1/console/me` | any | The account, the active role and scope, and the roles held |
| `POST /v1/console/session/role` | any | Switch to another held role (new token, old one ends). `TREASURY_VIEW` and `ADMIN` answer `403 REAUTH_REQUIRED` |
| `DELETE /v1/console/session` | any | End the session |
| `POST /v1/console/invites/accept` | any | Add the invited role to the signed-in account |
| `POST /v1/console/invites` | `ADMIN` | Create a single-use invitation; the token is returned once and only its hash is stored. For a scoped role (`WALLET_INTEGRATOR`, `ARBITER`, `NODE_OPERATOR`) `scopeId` must be the `id` of an existing `User` (`400 scopeId is not a registered participant` otherwise) |
| `POST /v1/console/accounts/:id/suspend` | `ADMIN` | Suspend an account (not your own) |
| `POST /v1/console/grants/:id/revoke` | `ADMIN` | Revoke a role grant (not your own) |

Roles: `WALLET_INTEGRATOR`, `ARBITER`, `NODE_OPERATOR` (each bound to one `scopeId`), `TREASURY_VIEW`, `ADMIN` (no scope). In production the Console routes answer `503 CONSOLE_UNCONFIGURED` unless `CONSOLE_RP_ID` and `CONSOLE_ORIGIN` are set (HTTPS origin whose host is the RP ID or a subdomain of it). Outside production they default to `localhost` and `http://localhost:5173`.

---

## 7F. Sails Console wallet link — `/v1/console/wallet/`

Lets a `WALLET_INTEGRATOR`, `ARBITER` or `NODE_OPERATOR` (each only for its own scope) link the receiving address that will be paid. The proof is a message signed with the address's own key; the server stores only the public address, the message and the signature, and never asks for a seed or key. `TREASURY_VIEW` and `ADMIN` cannot link, and the link is for receiving, not an arbitral signing key.

| Route | Purpose |
|---|---|
| `GET /v1/console/wallet/options` | `{ asset, network, addressType }` the node accepts (v1: `BTC`, the node's network, `P2WPKH`) |
| `POST /v1/console/wallet/challenge` `{ asset, network, address }` | One-use challenge (5 min) bound to the operation (`LINK` or `REPLACE`), account, grant, asset, network and address; returns `{ challengeId, message, expiresAt }` |
| `POST /v1/console/wallet/binding` `{ challengeId, address, signature }` | Verifies the BIP-137 signature of `message` (what `account.sign()` of the WDK BTC account produces) and records the link |
| `GET /v1/console/wallet/bindings` | The scope's links, `ACTIVE` and `REPLACED` |

Every link, the first included, and every replacement needs a passkey presented in the last 5 minutes (`403 REAUTH_REQUIRED` otherwise; switching role does not renew it) and a new proof; the old link is kept as `REPLACED`. One live address per scope, asset and network, and an address live under one scope cannot be linked under another. Every verification failure answers `403 Wallet link refused`. Revoking a grant ends its live link in the same transaction (the row stays as `REPLACED`, so past payouts keep their address). Treasury, admin and unscoped grants, and the node's own collection address, cannot be linked: refused in the service, not only by the route roles.

---

## 8. Event Catalog (internal — mirrors `common/events/event-bus.ts`)

These are not HTTP endpoints — they are the internal typed events every
module emits/listens to. Documented here because API consumers using
webhooks will see these same names.

```
# Sails OpenP2P
openp2p.trade.created
openp2p.trade.status_changed
openp2p.trade.completed
openp2p.trade.disputed
openp2p.trade.cancelled
openp2p.message.sent

# Sails OpenSettlement
settlement.escrow.created
settlement.escrow.locked
settlement.escrow.payment_pending
settlement.escrow.pending_bank_settlement  # RFC-007 D3
settlement.escrow.released
settlement.escrow.disputed
settlement.escrow.refunded

# Sails OpenReputation
reputation.score.updated

# Sails OpenLiquidity
liquidity.offer.created
liquidity.offer.status_changed

# Sails OpenProof (RFC-007 addition; claim.*/proof.*/verification.*
# already exist per RFC-003/BACKLOG.md P0 but are not yet listed in this
# catalog — a pre-existing gap in this doc, not introduced by RFC-007)
proof.duplicate_detected  # RFC-007 D1 — real, closed 2026-08-04
                           # (proof-registry.ts). ProofRegistry found the
                           # same evidence fingerprint on a different
                           # tradeId (not this section's literal intentId
                           # — see core/timeline.ts's own header comment
                           # for the same real-world correction); a flag
                           # for Dispute/Policy Engine, not an auto-block

# Cross-module (P2P transport)
peer.connected
peer.disconnected
```

**Naming rule:** `{module}.{entity}.{action}`. This replaced an earlier,
unnamespaced convention (`trade.created`, `escrow.created`, etc.) found
during code review — the old names are dead, do not reintroduce them.

---

## 9. Error Response Shape

```json
{
  "success": false,
  "error": "VALIDATION_ERROR",
  "message": "Human-readable description",
  "details": [],
  "requestId": "req-1",
  "docsUrl": "https://github.com/sails-protocol/Sails-Protocol/blob/main/docs/API_REFERENCE.md#9-error-response-shape"
}
```

`requestId` is Fastify's own real per-request id (the same one in every
log line) — added 2026-08-08 so a caller can point support at "the
request that failed" with a matchable id instead of grepping logs by
timestamp. `docsUrl` — added 2026-08-10 — always points here; there's
no per-`error` code anchor since this table isn't independently
addressable on GitHub, so the caller lands on the full taxonomy below
rather than a fabricated deep link.

| `error` | HTTP status | Meaning |
|---|---|---|
| `VALIDATION_ERROR` | 400 | Request body/query failed schema validation (`ZodError`, or a hand-thrown `ValidationError`) |
| `NOT_FOUND` | 404 | The referenced resource doesn't exist |
| `AUTH_ERROR` | 401 | Missing or invalid session |
| `FORBIDDEN` | 403 | Authenticated, but not authorized for this specific action |
| `ESCROW_ERROR` | 409 | An escrow/settlement action was attempted from an invalid state |
| `TRADE_CANCELLED` | 409 | The trade is cancelled: its escrow takes no key, no deposit address and no payment mark |
| `ROLE_CONFLICT` | 409 | The trade's buyer and seller, the holder of its ruling key and its escrow operators must be different participants; asked before a deposit address exists |
| `TRADE_DEPOSIT_FOUND` | 409 | The trade cannot be cancelled: a deposit of the exact amount is already at its address |
| `TRADE_DEPOSIT_UNREADABLE` | 503 | The trade was not cancelled: its deposit address could not be read; try again later |
| `FUNDING_OUTPOINT_CHANGED` | 409 | Another funding output is already recorded for the escrow; it is not replaced |
| `DISPUTE_RULING_REQUIRED` | 409 | A dispute round needs a recorded ruling, and there is none in force |
| `DISPUTE_ROUND_MISMATCH` | 409 | The settlement transaction does not match the recorded ruling; nothing was stored |
| `RATE_LIMIT_EXCEEDED` | 429 | Too many requests — see `@fastify/rate-limit`'s response headers for retry timing |
| `REQUEST_ERROR` | 4xx | A well-behaved Fastify plugin rejected the request for a reason not covered above |
| `INTERNAL_ERROR` | 500 | Unexpected server error — `message` is redacted outside development mode |

`ZodError` → HTTP 400 with `VALIDATION_ERROR`. Custom `AppError` subclasses
(`NotFoundError`, `EscrowError`, etc.) → their own `statusCode`. Anything
else → HTTP 500, message redacted outside development mode.

For `VALIDATION_ERROR`, `details` lists the zod issues (`code`, `path`,
bounds, `message`). Since zod 4.6 (DEP-058, 2026-12-05), **an array over its
maximum returns only the array's `too_big` issue** (for example `path:
["evidence"]`, `maximum: 20`), without one issue per invalid item; before,
both were listed. Within the maximum, every invalid item still gets its own
issue and path. Status, `error`, `message` and the `too_big` issue are
unchanged.

---

## 10. Health / Meta Endpoints

```
GET /health   → { status, timestamp, version, protocol: "Sails Protocol",
                   module: "Sails OpenP2P", referenceImplementation: "Satsails Wallet",
                   features: { mockEscrow, mockSettlement } }   // `features` only outside production
GET /         → { name, protocol, referenceImplementation, docs, ws, version }
```

Contract notes (observability disclosure, CTO 429):

- `/health` stays public; in production it omits the internal `features` object.
- `/health/live` is a process-only liveness probe (no PostgreSQL/Redis access); unchanged.
- `/health/ready` keeps its status codes (200 `ready` / 503 `not_ready`) and per-dependency `ok` and `latencyMs`; the `error` field is the fixed text `Dependency unavailable`, never the raw exception.
- `GET /metrics` is enabled outside production and **disabled by default in production**. `METRICS_ENABLED=true|false` (exact values; anything else refuses to boot) overrides the default. Enabling it does not protect it: the route is unauthenticated, so in production it still requires network isolation (security group / private scrape path / reverse-proxy allowlist) or an equivalent control.
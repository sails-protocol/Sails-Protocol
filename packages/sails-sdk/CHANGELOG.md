# Changelog

All notable changes to `@satsails/p2p-trading-sdk` are documented here. Format loosely
follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/).

Release mechanics, release authority, tag policy, and partial-failure recovery are
owned by [`docs/SDK_RELEASE.md`](../../docs/SDK_RELEASE.md). This changelog owns the
SDK change history, not the release process or API compatibility contract.

**Note on versioning:** published to npm 2026-08-10 as
`@satsails/p2p-trading-sdk@0.1.0` (public, under the `@satsails` org
scope — corrected/updated 2026-08-11, superseding the "not published"
note that used to sit here). `v1.0.0-rc1` below is a **release
candidate**, not a final `1.0.0` — by SemVer, `1.0.0-rc1` has *lower*
precedence than `1.0.0` itself. `docs/API_STABLE.md`'s freeze
commitment ("0.1 becomes 1.0 once this SDK has had real external
usage") is not contradicted by tagging an RC: an RC is exactly "this is
what we believe 1.0.0 will be, pending a real consumer proving it out"
— the actual `1.0.0` tag still waits for that.

**Historical RC-checkpoint context (2026-07-20):** the paragraph below records
a real failure observed while preparing the `v1.0.0-rc1` Git checkpoint. At
that time, moving the workspace package version outside the local consumer's
`^0.1.0` range made npm try the registry and the required package was not
available there, producing the recorded 404. The phrase "nothing is published"
is therefore preserved as a statement about that historical checkpoint, **not**
as a claim about current registry state. Later repository history records
0.1.x npm publications. Current live npm versions/dist-tags must be verified
against the registry when needed; this changelog does not infer them.

**A real gotcha found trying to bump `package.json`'s own `"version"`
field to match** (`0.1.0` → `1.0.0-rc1`): `packages/sails-ui/package.json`
declares `"@satsails/p2p-trading-sdk": "^0.1.0"`. The moment the local package's version
moved outside that range, `npm install` stopped treating it as a
workspace-local symlink and tried to satisfy the range from the real
npm registry instead — which 404s, since nothing is published. Reverted
immediately (confirmed `npm install` clean again after). **Consequence:**
the git tag `v1.0.0-rc1` and this changelog heading are intentionally
decoupled from `package.json`'s `"version"` field, which stays `0.1.0`
until either a real publish happens or every workspace consumer's
declared range is widened at the same time — not something to do
silently as a side effect of tagging a release candidate.

## [0.1.2] - 2026-08-11

### Fixed
- `custody/kms-signer.ts`'s lazy `import('@aws-sdk/client-kms')` is now
  built inside a `Function` constructor body, making the specifier
  genuinely invisible to every bundler's static analysis (the same
  established trick real packages use for optional native addons, e.g.
  `ws`'s bufferutil/utf-8-validate loading). This is a **correction to
  0.1.1**, not just an addition — 0.1.1's `webpackIgnore`/
  `turbopackIgnore` magic-comment fix solved Next.js/Turbopack but broke
  a second real target the same day: Hermes (React Native/Metro) doesn't
  parse a comment inside `import()` at all and hard-fails to bundle.
  A follow-up attempt (hiding the specifier behind a plain `const`)
  fixed Hermes's parser but Metro still statically resolved the import —
  Metro does constant-folding on top-level string literals before its
  import scan, unlike Turbopack/webpack. Confirmed green against both a
  real `expo export --platform android` and `next build` this time, not
  assumed from one bundler generalizing to the others. No API or
  Node.js runtime behavior change in either release.

## [0.1.1] - 2026-08-11 (superseded by 0.1.2 — see above)

### Fixed
- `custody/kms-signer.ts`'s lazy `import('@aws-sdk/client-kms')` now
  carries `webpackIgnore`/`turbopackIgnore` magic comments. Found via
  an actual standalone Next.js/Turbopack build of `0.1.0` pulled fresh
  from npm (not `tsc`/`jest`, which both erase this to a plain runtime
  call and never catch it): browser bundlers statically resolve every
  `import()` at build time regardless of whether it's ever reached, so
  any client-side consumer without `@aws-sdk/client-kms` installed hit
  a hard build failure — even one that never instantiates
  `SailsSignerService`. No API or Node.js runtime behavior change.

## [Unreleased]

### Added
- `ReputationScore` (`reputation.get()`, `getScoreByPeerId()`) and `PublicOfferSeller` (`liquidity.getOffer()`) gain three optional fields that count each trade once: `disputedTrades` (trades that had a dispute), `disputeBase` (trades completed, by release or split, or disputed; 0 means no history) and `disputeRateByTrade` (`disputedTrades / disputeBase`, 0 when the base is 0, always between 0 and 1). A dispute over a deposit recorded after the trade was cancelled is not counted. Optional because an older node does not send them. `disputeRate` is unchanged in value and meaning (`disputeCount / totalTrades`, a ratio of counters that can exceed 1, because a disputed and refunded trade adds only to the first); its documentation now says so.

### Security
- Offer capacity declaration V2: `signOfferCapacity()` / `offerCapacityDigest()` sign `sails-offer-capacity-v2` when the declaration carries `offerEnvelopeDigest` and `offerRevision` (both or neither; `OFFER_CAPACITY_V2_DOMAIN_TAG`). The commitment pair flow requires V2, made for the revision the pair accepts, with `capacityTotal` exactly its `maxAmount`. Without the two fields the bytes are unchanged (V1).
- `Escrow.payoutDestinations[]` gains optional `signature` (present for the trade's parties, absent for the assigned arbiter), so a co-signer can check each record with `verifyPayoutDestination()` before signing. On escrows with signed destinations the server now pays exactly those records in release, refund and split, and refuses a different `toAddress`.
- `verifySigningIntent()` (and so `verifyAndSignEscrowPsbt()`) now refuses a miner fee above its own ceiling, computed
  from the PSBT alone (mismatch `minerFeeCeiling`): min(200 sat/vB x (121 + 43 per output), 20% of the input), at least
  10 000 sats, never more than half of the input; a negative fee is refused too. A server configured with higher
  `MULTISIG_MAX_FEE_*` limits than the defaults will have such transactions refused by the wallet. No option loosens it.

### Added
- `settlement.gen2.policyConfirmationRequest()` and `possessionRequest()` answers carry `tradeCancelled` (type `PolicyConfirmationRequest`): when true, do not show the escrow address as a place to deposit. Absent on older nodes.
- SDK: the escrow signing envelope adds two operations, `KEY_POSSESSION` and `PAYOUT_DESTINATION`, for the proofs a party signs while setting up an escrow (control of its escrow key; the payout address it authorizes). They move no funds, neither stands for the other, and neither authorizes a spend. `ESCROW_SPEND_OPERATIONS` and `ESCROW_PROOF_OPERATIONS` name the two groups; `ESCROW_OPERATIONS` now lists all five. This is an additive change to a public list: code that treats `ESCROW_OPERATIONS` (or `EscrowOperation`) as a closed set, for example an exhaustive switch, may need to handle the two new values. `checkEscrowSigningReturn()` checks a response arriving back on the Market page: the request's return destination must be the page's own origin and trade path, and the request must be for the escrow, round and operation the page is waiting for.
- SDK: two more envelope operations, `POLICY_CONFIRMATION` and `DEPOSIT_RECORD`, for the records a party's signer keeps while an escrow is set up (the escrow address built from its own keys; the deposit that funds it). Neither proves a key, authorizes a payout or moves funds, and the node checks both again. `ESCROW_SETUP_OPERATIONS` names the group; `ESCROW_OPERATIONS` now lists seven. `EscrowType` adds `MULTISIG_TAPROOT`. Both are additive changes to public unions: code that treats `EscrowOperation`, `ESCROW_OPERATIONS` or `EscrowType` as a closed set, for example an exhaustive switch, may need to handle the new values.
- `SailsSettlementModule.getSteps(escrowId)` reads `GET /v1/settlement/gen2/escrows/:id/steps`: where each of the caller's roles stands and its next action (types `EscrowStepsView`, `EscrowStepPlan`, `EscrowNextStep`), with `depositChain` (the deposit's confirmations) and `release` (one field: state, transaction, confirmations, required), both read from the chain; a null count means no reading. Read-only; needs a session.
- `SailsSettlementModule.gen2` (`SailsSettlementGen2Calls`), names provisional and subject to change: typed calls for a policy escrow's set-up and spend over the existing routes: `keyRound`, `answerKeyRound`, `possessionRequest`, `proveKeyPossession`, `policyConfirmationRequest`, `confirmPolicy`, `depositRecordRequest`, `depositTransaction`, `destinationRequest`, `authorizeDestination`, `spendRequest`, `submitSpend`. A proof or spend goes back as the signer's answer (the signing response's payload); `SpendRequest.request` is the signer's request, null until the payee has signed its payout address. Each needs a session; the node builds every signer request and these calls only fetch it and send back the signer's answer unread (`SignerAnswer`): `answerKeyRound(escrowId, round, answer)`, `confirmPolicy(escrowId, role, answer)`, `proveKeyPossession(escrowId, proof, answer)`, `authorizeDestination(escrowId, destination, answer)`, `submitSpend(escrowId, answer, selection?)`. Chain fields (transaction, outputs, amounts, fees) arrive as `ChainFields`, read by the chain's own module and the signer, never by the common flow. The package entry exports no policy or PSBT builder, no escrow key derivation and no request/response return helper; a test holds it to that. Additive; no existing method changes.
- `settlement.gen2.recordRecoveryFile(escrowId, role, answer)`: sends the signer's answer to the deposit record request once it generated the recovery file; the node records only that it was generated. `EscrowStepsView.roles[].recoveryFile` (`'not-generated' | 'generated'`, parties only); not an `EscrowNextStep`. Additive; names provisional like the rest of `settlement.gen2`.
- `EscrowStepsView.depositCheckUnavailable` (optional): true when the node could not read the deposit address before a deposit is bound, so an empty `depositObserved` means "not known". Absent on older nodes.
- `EscrowStepsView.deposit` (`{ address, amount, asset } | null`) and four more `EscrowNextStep` values: `bind-deposit`, `wait-for-other-destination`, `mark-payment`, `wait-for-payment`. Additive to a public union: an exhaustive switch over `EscrowNextStep` may need the new values.
- `openp2p.getCommitmentTerms(tradeId, rail?)`: asks for a rail by name (`?rail=`); omitted, the asset's default as before. `settlement.create()` accepts `type: 'MULTISIG_TAPROOT'`, asked for by name; the node's creation guard decides. The shared `CreateEscrowInput` type does not change. Additive.
- SDK (Bitcoin module): request builders for the escrow set-up round trip, `gen2KeyRoundSigningRequest()`, `gen2PossessionSigningRequest()`, `gen2DestinationSigningRequest()`, `gen2PolicyConfirmationSigningRequest()` and `gen2DepositRecordSigningRequest()`, and the matching reference-signer methods. A key round (`KEY_POSSESSION`, payload version 3) carries a role and two node challenges, never a key: the signer answers with its own two public leaf keys and a proof for each, nothing else. Before writing its recovery file, the signer checks the deposit transaction itself (exactly one output paying the escrow's script); a transaction alone does not show that the deposit is confirmed. `gen2DepositOutpoint()` and `gen2KeyProofSignatureValid()` are exported for the node's own checks.
- Cookie session mode, opt-in (`new SailsClient({ ..., session: 'cookie' })`, or `SailsTransportOptions.session`), for a web page on the node's own origin. No token is held or sent: login asks for the session as a protected cookie (`X-Sails-Session: cookie`), requests carry `credentials: 'same-origin'`, every state-changing request is JSON (a body-less one sends `{}`), and `identity.me()` tells whether the session is live. A 401 still fires `onSessionExpired`; a 403 refusal does not. In this mode `authenticate()` returns `sessionToken: ''`. The default token mode does not change.
- `identity.logout()`: ends the session on the node now (`POST /v1/identity/logout`, Bearer or cookie) and drops a token held by the client.
- Commitment pair (E25/E26, regtest rehearsal): `openp2p.getArbitrationPolicy()`, `getCommitmentTerms()`, `proposeCommitmentPair()`, `getCommitmentPairs()`, `signCommitmentPair()`, `withdrawCommitmentPair()`; `prepareCommitmentPair()` checks the node's terms and completes them with the payment destination digest, `signCommitmentDigest()` signs a digest with the participant's identity key (never a Bitcoin key), `withdrawProofDigest()`. Contract: `docs/E25_COMMITMENT_PAIR_API.md`.
- `sealPaymentDestination()` / `openPaymentDestination()`: the seller's salt and payment instruction (`payment-destination-v1`) on the trade's encrypted chat, signed by the seller's identity key and bound to the trade and the accepted Offer revision. The buyer refuses it with `PaymentDestinationRefused` (`UNREADABLE`, `MALFORMED`, `OTHER_TRADE`, `OLD_REVISION`, `NOT_FROM_SELLER`). Nothing is sent to the node in clear.
- `signOfferCapacity()` / `offerCapacityDigest()` and `liquidity.declareOfferCapacity()`: the owner's capacity declaration (`sails-offer-capacity-v1`) a pair needs to reach COMMITTED; `networkId` is the node's MULTISIG network.
- `signPayoutDestination()` / `verifyPayoutDestination()` / `payoutDestinationDigest()`: the party-signed payout destination record (`sails-payout-destination-v1`), signed with the private key of the party's 2-of-3 escrow key over a tagged hash of { commitmentDigest, escrowId, role, destination, network }; compact low-S ECDSA, hex. `settlement.submitKey()` takes it as an optional 4th parameter `payoutDestination`; MULTISIG escrows created with signed payout destinations require it and get no deposit address until both parties sent theirs. `Escrow` gains optional `payoutRecordsRequired`, `payoutDestinations` and `commitmentPair.commitmentDigest`.
- Authority decision version 2: `canonicalizeAuthorityDecision()` / `hashAuthorityDecision()` accept optional `version: 2` and `outpoint` ("txid:vout", the escrow's funding outpoint; issuedAt must be canonical). `resolveDispute()` takes an optional trailing `authorityDecisionVersion`; `resolveDisputeWithWallet()` takes an optional trailing `fundingOutpoint` and then signs and sends a version 2 decision. Escrows with signed payout destinations accept only version 2; every other escrow is unchanged.
- `agreeChainReadings()`: the reference fee rate from the wallet's own Bitcoin Core node and an Esplora indexer (3-block target), refusing stale, diverging, lagging or unconfirmed readings. It reads nothing itself.
- `verifyAndSignWithinNetworkConditions()`: signs only while the miner fee is within `max(2 x reference rate, 5)` sat/vB (and, except for a refund, the committed cap), with the reference read by the wallet from its own chain source; otherwise returns `waitingForNetworkConditions`. A fee above 10% of the input needs a confirmation bound to that exact PSBT. `verifyAndSignEscrowPsbt()` is unchanged and does not apply this.
- `peers.connectRelay(options?)`: opens the server's blind WebSocket relay with a single-use ticket and resolves only
  after the server's `{"type":"READY"}` frame. Rejects with `SailsTransportError`, closing the socket, on any other first
  frame, on close or error before READY, after `timeoutMs` (default 10 s) or when `signal` aborts (#307). The server does
  not deliver participant-to-participant messages yet. Not in any published version before this one.
- `settlement.getDeposits(escrowId)` → `EscrowDeposits`: the read-only deposits view of a MULTISIG escrow
  (`GET /v1/settlement/escrow/:id/deposits`, session required, trade parties and the assigned arbiter). `expectedSats`
  comes from the server; `source.available: false` means the explorer could not be read, never "no deposits".
- `decodeBitcoinAddressNetwork(address)` → `'mainnet' | 'testnet' | 'regtest' | null` and the type `DecodedBitcoinNetwork`
  (STG-001-C). The network comes from a full bitcoinjs decode (checksum, bech32 HRP or base58 version), never
  from the prefix; `null` for an address that decodes on no Bitcoin network. Base58 test addresses report `'testnet'`
  (regtest shares their version bytes); only bech32 `bcrt1…` reports `'regtest'`.
- `signOfferEnvelope()`, `canonicalizeOfferEnvelope()`, `liquidity.publishOfferEnvelope()` and `liquidity.getOfferEnvelope()`.
- `verifyOfferEnvelope()`: the taker's check of an Offer's signed envelope (offer, owner key, signature, ACTIVE, not expired), returning the content digest and the signed fields.
- `openp2p.trade()` accepts an optional trailing `acceptedEnvelopeId` (the signed Offer envelope revision being accepted); `Trade` gains optional `tradeIntentId` and `acceptedEnvelopeId`.
- TradeCommitmentV2 (`docs/TRADE_COMMITMENT_V2.md`): `checkCommitmentVersionPolicy`, `verifyPaymentDestination`,
  `validatePaymentInstruction`, `paymentDestinationDigestV1` and `newPaymentDestinationSalt`. V1 commitments are unchanged.
- `settlement.cancelPendingTransaction(escrowId, pendingTransactionId)` (Issue #239): the seller withdraws a
  cooperative MULTISIG signing round that is not fully signed. Retired, not revoked: signatures already handed out
  stay valid for that exact transaction until the funding outpoint is spent by another one.
- `settlement.submitTransactionSignature()` takes an optional third argument, `pendingTransactionId`, which binds
  the signature to that exact round. Existing two-argument calls send the same body as before.
- `EscrowPendingTransaction.signedBy?: { participantId, submittedAt }[]`.

### Changed
- `getPendingTransaction()` no longer returns `signatures` (the server stopped exposing other participants' signed
  PSBTs). The field stays in the type as optional and `@deprecated`; read `signedBy` instead. Code that counted
  `signatures.length` should count `signedBy.length`.
- Dependency floor: `bitcoinjs-lib` is now `^7.0.5` (was `^7.0.1`), resolving GHSA-8vv3-6qpc-gpw6 (merkle node
  duplication in block root computation, fixed in 7.0.2). The SDK does not call that code path (`Block`, merkle roots,
  proof-of-work checks); the new floor keeps consumers from resolving the vulnerable 7.0.1. 7.0.4 also makes PSBT
  signing and fee accounting resolve each input UTXO consistently: a `nonWitnessUtxo` that disagrees with the
  `witnessUtxo` is rejected, and an input with no UTXO now fails fee accounting instead of counting as zero. The PSBTs
  the SDK signs carry `witnessUtxo` only (built by the Sails server; wallet-verification requires it), so they are
  unaffected.

### Fixed
- `registerEscrowChain()`: a chain registered as a class instance now keeps its `checkPayload`, `payloadDigest` and `verifySigned` (they live on the prototype and were lost when the verifier was copied, so valid requests read as malformed and the digest threw). The methods are called on the original verifier, so `this` works; they are still fixed at registration, the registration object is frozen (its networks and payload-version lists are copies, not frozen), and the contract, the reserved names and "never replaced" are unchanged.
- `openp2p.reconcileTrade()` was typed as returning `Message[]`, but the route has always returned an object,
  `{ tradeId, currentTradeStatus, currentEscrowStatus, missedMessages }`, and the SDK hands it back unchanged. It is now
  typed as the exported `ReconciliationResult` (its items as `ReconciledMessage`, which has no `tradeId`/`readAt`). No
  runtime change. Code that compiled against `Message[]` will now fail to compile - and was already reading the wrong shape
  at runtime (`.length`, iteration and `.map` never worked on the result). The method is not part of the frozen
  `API_STABLE` contract.

## [0.2.0] - 2026-09-17

### Added
- Added deterministic escrow key recovery support.
- Added SDK surfaces introduced since 0.1.3 for settlement, dispute, trade-proposal, and recovery flows.
- Added SDK support for the current QVAC-negotiated trade proposal flow.

### Changed
- Reconciled SDK authentication behavior with the current server/session contract.
- Reconciled escrow creation and SDK-facing settlement/dispute contracts, including SPLIT and payout-destination handling.
- Migrated SDK offer-detail consumption to the current public offer-detail contract.
- Updated the `@satsails/p2p-schemas` dependency range to `^0.2.0`.
- Aligned package identity with the independently versioned `0.2.0` release.

### Fixed
- Fixed SDK authentication regressions and discovery pagination behavior.
- Corrected SPLIT-related representation and payout-destination handling across the SDK-facing contract.
- Corrected SDK-facing shared type mismatches identified during cross-layer reconciliation.


## [0.1.3] - 2026-08-16

**Missão 07.5 finding, the main reason for this release:** `0.1.2`
(published 2026-08-11) predates a 2026-08-15 security fix
(`openp2p.ts`) that migrated `chat()`'s WebSocket auth from a raw,
reusable `?token=<session token>` query param to a short-lived,
single-use `?ticket=` (minted via `POST /v1/identity/ws-ticket`
immediately before every connection attempt, including every
reconnect). The backend (`chat.routes.ts`) only accepts `?ticket=` —
there is no fallback — so every `0.1.2` client's chat connection opened
successfully at the WebSocket-handshake level and was then immediately
rejected by the server, which the client's own reconnect-with-backoff
logic (correctly) interpreted as a dropped connection and kept retrying
forever. Confirmed via a raw-socket diagnostic against the real local
backend: `0.1.2`'s exact connection shape gets an `ERROR` frame +
close within single-digit milliseconds; the current `?ticket=` shape
connects cleanly. This was a **stale-publish problem, not a source
defect** — `packages/sails-sdk/src`'s `WebSocketChannel`/`chat()` were
already correct; `0.1.2`'s `dist/` simply predated that fix and nobody
bumped the version to ship it. Verified fixed: built current source,
`npm pack`'d it, installed the tarball into a directory with zero
monorepo access, and ran the full 10-step canonical golden path —
chat opened cleanly on both sides with no reconnect loop, message
delivered, escrow released, reputation rated.

### Fixed
- `openp2p.chat()`'s WebSocket auth (see above) — now actually shipped
  to npm, not just present in source. No API change: `chat()`'s own
  signature was already unchanged when this landed in source on
  2026-08-15.
- `settlement.get(escrowId)` / `settlement.getDispute(disputeId)` sent
  no `Authorization` header, so both 401'd against the backend's
  Missão 06.8 auth requirement (party-scoped reads) — every consumer
  of a completed trade's own escrow/dispute record was broken. Now
  sends `Authorization` like every other authenticated call.
- `proof.getTradeEvidenceBundle(tradeId)` — same missing-auth bug,
  same fix (Missão 06.6 made this route participant-scoped).
- `liquidity.discover()`'s pagination/aggregation — `getAggregatedOffers()`
  now requests enough rows from each provider to actually satisfy
  `offset + limit` (previously capped at a fixed 10 regardless of what
  was asked for) and computes `total`/`hasMore` from a real count
  across providers run in parallel, instead of an arbitrary provider-local
  slice. Found via a full 13-stage Golden Path Matrix audit exercising a
  marketplace with more than 10 real offers.
- `src/modules/open-liquidity/liquidity.routes.ts` (backend) — `asset`
  query/body param now validated against the real `AssetType` enum
  instead of accepting any non-empty string, closing a stack-trace-leak
  path found during a real npm-install cold-start dogfooding pass.

### Added
- Test coverage for all of the above at both the SDK level
  (`packages/sails-sdk/tests/modules.test.ts` — `Authorization` header
  assertions for the three fixed calls, plus a new test proving
  `chat()` mints a fresh single-use ticket on the initial connection
  AND again on every reconnect, never reusing one) and the backend
  level (`tests/liquidityDiscoverPagination.test.ts`).
- `examples/simple-wallet` — the canonical golden-path reference now
  completes all 10 real steps end to end, including both sides rating
  the trade via `reputation.rate()` and reading back
  `reputation.get()`. Wired to a real `typecheck` npm script so this
  example is continuously verified, not just runnable.
- `WebSocketChannel` now sends a real heartbeat (`PING` every 30s by default,
  force-closes if no `PONG` arrives within 60s) to catch "zombie
  connections" — a socket object that's still open but whose underlying
  network path silently died, with no `close` event ever firing on its own
  (CTO_DUE_DILIGENCE_REPORT.md A-STA-03, closed 2026-08-08). The force-close
  feeds into the exact same reconnect-with-backoff path a real network drop
  already uses. New `WebSocketChannelOptions` fields: `heartbeat` (default
  `true`), `heartbeatIntervalMs` (default `30000`), `heartbeatTimeoutMs`
  (default `60000`) — all additive, no existing caller's code needs to
  change. The server side (`chat.routes.ts`) already answered `PING` with
  `PONG`; only the client side was silent.
- `SailsClient.proof` — now exposes the `SailsProofModule` (RFC-006, RFC-007) as
  `client.proof`, with `assertClaim()`, `submitProof()`, `issueVerificationNonce()`,
  `verifyProof()`, and `getEvidenceBundle()`. Previously the module existed as a
  standalone export but was never wired onto `SailsClient`.
- `Proof` and `Verification` types exported from the package root (both were
  already defined in `types.ts` but not re-exported from `index.ts`).
- `useSailsProof()` React hook in `@satsails/sdk-react` — wraps all five
  `SailsProofModule` methods with TanStack Query (`getEvidenceBundle` query,
  `assertClaim`/`submitProof`/`issueVerificationNonce`/`verifyProof` mutations).
  10 tests (5 success-path + 5 error-state) added to `tests/useSailsProof.test.tsx`.

### Changed
- `liquidity.discover()` (and the underlying backend
  `LiquidityRouter.getAggregatedOffers()`) now returns `{ offers, sources,
  total, hasMore }` instead of `{ offers, sources }`. The backend now applies
  global pagination (sort-then-slice across all aggregated providers) rather
  than per-provider pagination, and returns the total count and `hasMore`
  flag directly (Missão 07.1 closed the remaining gap: providers were still
  being asked for a fixed 10 rows regardless of what `offset+limit` actually
  needed — see Fixed above). `getOrderBook()` is unaffected — it only reads
  `.offers` from each side's result.
- `docs/SDK_GUIDE.md` section 2 updated to document `discove()`'s new
  `DiscoverResult` shape (with `total`/`hasMore`), plus the previously-undocumented
  `approveRelease()`, `getReleaseApprovals()`, `registerArbiter()`,
  `getArbiterProfile()`, `reconcileTrade()`, `getScoreByPeerId()`, and the
  full `proof:` namespace.

### Process change (Missão 07.5 CTO decision)
- No future SDK version will be published from a `dist/` that wasn't
  freshly rebuilt from the exact source it's tagged against. Missão
  07.6 adds an explicit `source → clean build → npm pack → external
  smoke test → publish` gate to the release process so the registry is
  part of the release test, not a disconnected manual step.

## [1.0.0-rc1] - 2026-07-20

Release-candidate audit pass (docs/TODO.md §28) — a final check for
internal implementation details leaked onto the public surface, before
handoff to ongoing maintenance. No new features; only real problems
found and fixed.

### Fixed (this audit)
- `SailsTransport`/`SailsTransportOptions` were re-exported from the
  public package root despite zero documented use case and zero real
  external usage — removed from the public surface (still exported
  from `transport.ts` itself for this package's own internal use).
- `SailsIntentFacade` (the class) was re-exported from the public
  package root despite `SailsClient.intents` being deliberately
  `private` specifically to prevent exactly this — a caller could
  construct one directly against a raw transport, bypassing
  `SailsClient`'s session management entirely. Removed from the public
  surface; the two payload types it also exports (`NegotiationEvent`,
  `ProofSubmission`) stayed, since `negotiate()`/`submitProof()`
  callers genuinely need them.
- One internal `as unknown as typeof fetch` cast in `transport.ts`'s
  constructor removed via restructuring (resolve → validate → assign,
  instead of assign-with-cast → validate).
- `docs/SDK_GUIDE.md` section 2's interface listing — despite its own
  banner claiming "verified route-by-route" — had drifted from the
  real implementation across `identity`/`liquidity`/`settlement`/
  `reputation` (wrong method names and signatures throughout;
  `liquidity.cancel()` was documented but never built — the real
  equivalent is `updateStatus()`). Rewritten to match the real code.

### Added

Everything below was already on `main` before this audit pass — folded
into this first tagged version rather than re-listed as a separate
entry.
- Initial SDK: `SailsClient`, the Transport layer, and six Protocol SDK
  modules — `identity`, `reputation`, `liquidity`, `openp2p`,
  `settlement`, `peers` — plus the Intent-oriented six-verb facade
  (`createIntent`/`cancelIntent`/`negotiate`/`submitProof`/
  `releaseAsset`/`dispute`).
- `capabilities` module and `WalletAdapter` (RFC-013: Capability
  Registry + portable identity via `peerId`).
- `openp2p.getTradeByIntent(intentId)` — RFC-018's Intent→Trade link,
  exposed directly.
- Friendly aliases on `SailsClient`: `auth`/`offers`/`trades`/`escrow`/
  `trustScore`, each the exact same instance as its protocol-name
  counterpart (`identity`/`liquidity`/`openp2p`/`settlement`/
  `reputation`) — not a rename, both frozen together. See
  `docs/API_STABLE.md`.
- `liquidity.discover()` gained optional `limit`/`offset` (default 10,
  max 50) — see Fixed below for why.
- `examples/simple-wallet` — a real, mock-free integration example
  using only this package's public API, proving the full golden path
  (register → publish → discover → trade → chat → escrow → release)
  works end to end.
- TypeDoc config (`npm run docs` from this package) generates browsable
  API docs from source + JSDoc directly.

### Fixed
- `dispute(intentId, reason)` — was a hardcoded `SailsNotImplementedError`
  stub; now resolves the real Trade/Escrow behind an `intentId` and
  performs a real dispute. `negotiate()`/`submitProof()`/`releaseAsset()`
  remain honest stubs (their server-side primitives don't exist yet) —
  their thrown messages were corrected to name the real, specific
  blocker instead of a generic "not implemented."
- `liquidity.discover()`/`liquidity.book()` were typed as returning the
  persisted `Offer` shape; the real route
  (`GET /v1/liquidity/offers`) returns a materially different
  aggregation shape (`LiquidityOfferSummary` — `paymentMethods[]` not
  `paymentMethod`, no `userId`/`status`, an aggregation-only `source`).
  Corrected to match the real response, found wiring the first real
  caller (`packages/sails-ui`).
- `openp2p.chat()`'s delivered message events were typed with the
  persisted `Message` row's field names (`id`, `createdAt`); the real
  WS `NEW_MESSAGE` frame payload uses different names (`messageId`,
  `timestamp`, no `readAt`). Corrected, same root cause as above — a
  live WS round trip was never exercised by this package's own tests
  until a real caller existed.
- `intent-facade.ts`'s `createIntent()` had an authorization gap
  (accepted a caller-supplied identity in the request body instead of
  deriving it from the authenticated session) — closed as part of a
  broader gap audit across the reference implementation.
- `Trade`'s type didn't expose the seller's payment details
  (`paymentDetails`, e.g. a PIX key) — added, so a buyer can actually
  see how to pay.
- `liquidity.discover()`'s hard `take: 10` cap (no pagination) meant a
  normally-priced new offer could be silently invisible on any
  sufficiently active marketplace — the exact failure a dogfooding pass
  (`examples/simple-wallet`) hit on its first real run. Fixed with the
  `limit`/`offset` params above (backend: `liquidity.service.ts`,
  `liquidity.routes.ts`). The same default-limit gap was also live in
  `packages/sails-ui`'s actual Marketplace screen
  (`realOffers.ts` calling `discover()` with no `limit`) — fixed there
  too, a real user-facing bug, not just a test artifact.

### Changed
- `reputation` intentionally has **no** `profile` alias — that module
  only returns a numeric trust score (`get`/`leaderboard`/`rate`), never
  displayName/avatar/trade history (that's `identity`), so `profile`
  would have promised more than it returns. Named `trustScore` instead.
- Dependency versions bumped across a Dependabot major-version sweep
  (TypeScript intentionally held back to avoid unrelated breakage).

### Verified, not changed
- **Package footprint:** `npm pack` → 22.3 kB packed / 77.4 kB unpacked,
  31 files (2026-07-20).
- **Standalone install:** installed the packed tarball into a folder
  with zero relation to this monorepo (no workspace symlinks, no shared
  `node_modules`) and ran a smoke script exercising every module, every
  alias, `generateKeypair()`, and the error classes — all worked
  identically to running inside the workspace.
- **Tree-shaking: does not apply today.** `package.json` only declares
  `main` (CommonJS) — no `module`/`exports`/`sideEffects` fields, no ESM
  build. Real tree-shaking requires static ESM analysis; a CJS-only
  package like this one cannot be meaningfully tree-shaken by any
  bundler regardless of how imports are written at the call site. Not
  fixed here — a dual CJS/ESM build is new packaging infrastructure,
  out of scope for this hardening pass (docs/TODO.md §15's freeze:
  verify and hold the line, don't add).
- **Node version:** verified against Node 24.16.0 only (this
  environment's only available runtime — no `nvm`/`fnm` present to test
  Node 20/22 LTS). Registered as an open verification gap, not silently
  claimed.

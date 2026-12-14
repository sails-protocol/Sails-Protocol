# Changelog

All notable changes to this project will be documented in this file.

> **Current-truth note (2026-09-19):** This changelog is a historical change record, not an architecture or production-readiness authority. For current system truth, start with `README.md`, `docs/PROJECT_CONTEXT.md`, `docs/SYSTEM_DESIGN.md`, governing ADR/RFC/specification documents, and live GitHub Issues/Project state. Older entries below may describe implementation states that were true when recorded but have since evolved.

### September 2026 — current development highlights

- Policy escrow steps: `deposit` (`address`, `amount` as a decimal string, `asset`) by the deposit rule itself (every role proved its key and both parties confirmed this policy's checksum); new next steps `bind-deposit` (the seller, once a confirmed output pays the address; binding still checks the exact amount, script and depth), `wait-for-other-destination` (a party whose payout address is recorded while the other's is not), then `mark-payment` (the buyer, once both payout addresses are recorded and the escrow is `FUNDS_LOCKED`) and `wait-for-payment` (the seller). A spend asked for still comes first. Read-only.
- Policy escrow steps: `release.required` and the `confirmed` state follow the spend's own rule (3 confirmations, the count at which the escrow closes) instead of the deposit's; `depositChain.required` keeps the deposit rule.
- Policy escrow creation through the public API: `POST /v1/settlement/escrow` accepts `type: 'MULTISIG_TAPROOT'` asked for by name (the route's own list; the shared schema package does not change). The creation guard still decides: closed, the request is refused and never created as `MULTISIG`. The SDK's `openp2p.getCommitmentTerms(tradeId, rail?)` passes the rail the route already accepts.
- Added `release-image.yml` (disabled by default): manual, main-only publication of the tested distroless images to private GHCR packages, by digest. Nothing is published yet.
- Signed offers and payout destinations: consistency checks on the offer and trade screens, and a retry when the signed version cannot be read.
- Web sign-in: a new browser password needs at least 8 characters and shows an informative strength bar; existing passwords keep working.
- Trade screen: a closed MULTISIG escrow without a recorded payout transaction reads as not recorded yet instead of finished, and the seller of an expired escrow can request expiry recovery (opens a dispute).
- Current pre-v1 SDK source/package line is **0.2.0** for `@satsails/p2p-schemas`, `@satsails/p2p-trading-sdk`, and `@satsails/sdk-react`; publication/release claims remain governed by release evidence rather than this changelog alone.
- Added `docs/SYSTEM_DESIGN.md` as the consolidated current system-level technical map and aligned the repository entry path around it.
- Reconciled the canonical Protocol Whitepaper, Technical Paper, and P2P Trading SDK Paper with current institutional truth.
- Froze the current Capability Authority and Economic Disposition Authority architecture through ADR-004 / ADR-005 and continued path-specific hardening.
- Hardened production eligibility so protocol-representable settlement mechanisms do not silently become deployment-eligible.
- Hardened OpenProof/evidence authorization boundaries and direct trade-evidence bundle access.
- Gen-2 spend request (`POST /v1/settlement/gen2/escrows/:id/spend-request`): `destination` now also carries `signature`, the payee's signed payout address for the funded outpoint, so a signer can check who the spend pays without relying on the node. It is only the destination proof of that spend's payee, returned only to a participant already allowed to read the spend request, and it is `null` when the payee has not signed a destination; a signer that gets `null`, an invalid proof, or a proof that does not match the party, the address and the funded outpoint offers no confirmation. This adds a field to the response: clients that validate this response strictly (for example, rejecting unknown fields) may need adjusting. A signing request for a spend is refused when its operation does not match its payee (RELEASE pays the buyer, REFUND the seller) or when the transaction pays anything other than the address that party signed.
- SDK: the escrow signing envelope adds two operations, `KEY_POSSESSION` and `PAYOUT_DESTINATION`, for the proofs a party signs while setting up an escrow (control of its escrow key; the payout address it authorizes). They move no funds, neither stands for the other, and neither authorizes a spend. `ESCROW_SPEND_OPERATIONS` and `ESCROW_PROOF_OPERATIONS` name the two groups; `ESCROW_OPERATIONS` now lists all five. This is an additive change to a public list: code that treats `ESCROW_OPERATIONS` (or `EscrowOperation`) as a closed set, for example an exhaustive switch, may need to handle the two new values. `checkEscrowSigningReturn()` checks a response arriving back on the Market page: the request's return destination must be the page's own origin and trade path, and the request must be for the escrow, round and operation the page is waiting for.
- Gen-2 key registration round (regtest candidate): `POST /v1/settlement/gen2/escrows/:id/leaf-key-round` opens a round for one role (two single-use challenges bound to the network, escrow and role, expiring after 10 minutes; the request carries no key), and `POST …/leaf-key-round/answer` records the role's two leaf keys once both proofs verify. Of two answers to the same round, only one is recorded. `GET …/deposit-tx` gives a party the recorded deposit's transaction, checked to pay the escrow at the recorded output, for its signer's recovery file; it is not a confirmation proof.
- Gen-2 set-up requests (regtest candidate, read-only, parties only, escrows built from leaf keys): `GET /v1/settlement/gen2/escrows/:id/policy-confirmation-request` and `GET …/deposit-record-request` return the signing request a party's signer answers to confirm the escrow address and to record the deposit (with the deposit transaction inside). The requests carry no key and no return address; they expire after 10 minutes.
- Gen-2 proof and spend requests (regtest candidate, additive): `POST …/possession-challenge`, `POST …/destination-request` and `POST …/spend-request` also return `request`, the same proof or spend as a signing request for the participant's signer (public policy only, no key, no return address; 10 minutes). `POST …/possession` and `POST …/destination` accept the signer's signed proof as `psbt` instead of `signature` (exactly one); its one signature is verified exactly as before. The spend's `request` is null until the payee has signed its payout address. No field removed; signing and dispute rules unchanged.
- Gen-2 steps (`GET /v1/settlement/gen2/escrows/:id/steps`) add `depositChain` and `release` {state, txid, confirmations, required}, read from the chain explorer. A transaction the explorer does not know, or an explorer failure, gives a null count instead of 0, and the steps still answer. The payment between the parties stays with the trade.
- Market labels: the Gen-2 Taproot escrow type (`MULTISIG_TAPROOT`) is named in all five languages, as a test-network rail that is not available.
- SDK: two more envelope operations, `POLICY_CONFIRMATION` and `DEPOSIT_RECORD`, for the records a party's signer keeps while an escrow is set up (the escrow address built from its own keys; the deposit that funds it). Neither proves a key, authorizes a payout or moves funds, and the node checks both again. `ESCROW_SETUP_OPERATIONS` names the group; `ESCROW_OPERATIONS` now lists seven. `EscrowType` adds `MULTISIG_TAPROOT`. Both are additive changes to public unions: code that treats `EscrowOperation`, `ESCROW_OPERATIONS` or `EscrowType` as a closed set, for example an exhaustive switch, may need to handle the new values.
- SDK (Bitcoin module): request builders for the escrow set-up round trip, `gen2KeyRoundSigningRequest()`, `gen2PossessionSigningRequest()`, `gen2DestinationSigningRequest()`, `gen2PolicyConfirmationSigningRequest()` and `gen2DepositRecordSigningRequest()`, and the matching reference-signer methods. A key round (`KEY_POSSESSION`, payload version 3) carries a role and two node challenges, never a key: the signer answers with its own two public leaf keys and a proof for each, nothing else. Before writing its recovery file, the signer checks the deposit transaction itself (exactly one output paying the escrow's script); a transaction alone does not show that the deposit is confirmed. `gen2DepositOutpoint()` and `gen2KeyProofSignatureValid()` are exported for the node's own checks.
- SDK: a chain-neutral escrow signing envelope (`EscrowSigningRequest` / `EscrowSigningResponse`). Each chain registers its own payload verifier with `registerEscrowChain`; registration only adds and never replaces a chain, and the name `bitcoin` is reserved for the SDK's own module. `checkEscrowSigningRequest` checks the envelope and then the chain's payload; `escrowSigningRequestDigest` binds the envelope version, chain, network, escrow, round, operation, payload version, payload digest, return destination and expiry; `verifyEscrowSigningResponse` accepts only a signed answer to that exact request; `cancelEscrowSigningRequest` builds a cancellation, which carries no signature and is never accepted as one. Not used by the node yet.
- Evidence signatures use their own domain (V2): `POST /v1/proof/proofs/:id/evidence` verifies `signatureHex` (exactly 128 lowercase hex) over `sha256("SAILS_EVIDENCE_V2|" + proofId + "|" + sha256hex(media))`, never over the bare media digest; there is no fallback to the earlier form for new evidence. Existing evidence rows keep `signatureVersion = 1` and new rows are stored with `2` (migration `20261208120000_evidence_signature_version`, additive). The SDK's `proof.attachEvidence()` signs the V2 message and exports `evidenceSignatureMessageV2` and `EVIDENCE_SIGNATURE_DOMAIN_V2` for external signers. The SDK's `identity.authenticate()` and `authenticateWithWallet()` sign a login challenge only when it is exactly 64 lowercase hex characters (the server's format) and refuse anything else before signing.
- Participant public keys are now validated as real compressed secp256k1 curve points at registration and before a new deposit address or funding, and a key that is not a point is treated as a non-matching key (never an error) when signatures are checked.
- sails-ui: the pre-sign check of a fee-aware MULTISIG release computes the protocol fee on the trade amount, as the node does, not on the deposit (trade amount plus fee reserve). The deposit stays the expected input, so a deposit other than the trade amount plus its fee reserve is still refused.
- sails-ui: Settings > Help is clearer: the dangling "Help" placeholder is gone, Support says what it will be (e-mail; disputes stay in the trade) and shows the address only when VITE_SUPPORT_EMAIL is set, the tour has its own icon, and the Notifications and Security sections show one "coming soon" line each outside the demo.
- sails-ui: Settings > Network and nodes shows only the network and the connection by default (node address, operator, manual node and hosting options moved under Advanced); Settings > Identity uses plain words ("Link my identity", "Linked / Not linked") in the five languages and hides the long "portable social data" block outside the demo.
- A MULTISIG escrow is funded, rescanned, spent and reconciled only from the script that pays its recorded deposit address: an escrow whose keys do not derive that address, or that has none, is refused before any explorer call (`409 ESCROW_ADDRESS_MISMATCH`; reconciliation reports an anomaly). A lock that reports another address than the recorded one records nothing.
- MULTISIG can co-sign ruling rounds through an external arbiter signer (`scripts/arbiter-signer`): the node holds only `MULTISIG_ARBITER_XPUB` and `MULTISIG_ARBITER_SIGNER_URL`, never the arbiter key. The signer checks, on its own chain view and its own trusted authority keys, the signed decision, the outpoint, the 2-of-3 script, the amount and the miner fee, and records each outpoint it signs: the same round is signed again on request, a different spend of that outpoint never. An unavailable signer leaves the round waiting (`503 ARBITER_SIGNER_UNAVAILABLE`).
- New MULTISIG escrows require party-signed payout destinations (`escrows.payoutRecordsRequired`, fixed at creation; existing escrows keep today's flow): each party submits, with its key (`POST /v1/settlement/escrow/:id/submit-key`, `payoutDestination`), where its share is paid, signed with that key over the escrow's commitment digest, id, role, destination and network. No deposit address until both records exist (`400 PAYOUT_DESTINATION_REQUIRED`, `400 PAYOUT_NETWORK_MISMATCH`, `400 PAYOUT_DESTINATION_INVALID`); a record never changes (`409 PAYOUT_DESTINATION_ALREADY_RECORDED`). A ruling on such an escrow pays the signed destination, not the registered PayoutAddress, and resolves only with an authority decision version 2 (`authorityDecisionVersion: 2`) that names the escrow's funding outpoint and a canonical issuedAt; version 1 is refused there, with no fallback, and remains the decision of every other escrow. The external arbiter signer now requires the version 2 decision and both records, and signs only rounds paying exactly the signed destinations (RELEASE: buyer; REFUND: seller; SPLIT: both, with the shared split); rounds with any other output, including a protocol fee output, are not signed by it.
- A BTC trade must accept an owner-signed Offer envelope revision: `POST /v1/openp2p/trades` without `acceptedEnvelopeId` on a BTC Offer is refused (`400 SIGNED_OFFER_REQUIRED`), and a revision of another Offer is refused. Offers of other assets keep the current admission. Always on in production; `REQUIRE_SIGNED_OFFER=false` turns it off elsewhere (the existing test lanes).
- MULTISIG takes the miner fee rate from Esplora's `GET /fee-estimates` (3-block target) on `MULTISIG_EXPLORER_API_URL`, replacing the mempool.space-only `/v1/fees/recommended`. No floor and no fallback: an absent, invalid or unavailable estimate refuses the release/refund/split.
- MULTISIG asks `GET /tx/{txid}/hex` whether a transaction is known (`/status` only says whether it is confirmed: Esplora answers 200 `{"confirmed":false}` for a txid it never saw). A rejected broadcast is no longer taken as sent, recovery rebroadcasts the same transaction, and a release that disappears goes back to reconciliation; an invalid answer is indeterminate. Esplora keeps serving a transaction a reorg removed, so an unconfirmed one also has to still spend its input on that source.
- On a MULTISIG escrow with party-signed payout destinations, release, refund and split rounds pay each party's signed record, re-verified at use, never the registered PayoutAddress. A missing or invalid record (`409 PAYOUT_DESTINATION_INVALID`/`PAYOUT_DESTINATION_REQUIRED`) or a different destination (`409 PAYOUT_DESTINATION_MISMATCH`) is refused, with no fallback. Escrows without signed records are unchanged. The escrow view's `payoutDestinations` now include each record's `signature` for the trade's parties only, so a co-signer can verify it on the device; the assigned arbiter reads the records without it.
- Commitment pair routes for BTC MULTISIG (regtest only, draft): the trade's parties read the node's canonical terms, propose and sign the V2 trade commitment and its arbitration commitment (`/v1/openp2p/trades/:id/commitment-terms`, `/commitment-pairs`), with a public versioned arbitration policy (`/v1/openp2p/arbitration-policies/:rail`). `ARBITER_RULING_PUBLIC_KEY` is required in production when the flow is on. A database CHECK now binds V1 to the v1 domain tag and V2 to the v2 tag. On an escrow bound to a V2 pair, only the arbiter whose key is the pair's `arbiterRef` can rule. A V2 pair concludes only against a V2 Offer capacity declaration (`sails-offer-capacity-v2`) made for the accepted revision and envelope digest, for exactly that revision's `maxAmount` (`409 E25_OFFER_CAPACITY_UNBOUND`); V1 declarations keep working outside this flow. Contract: `docs/E25_COMMITMENT_PAIR_API.md`.
- `POST /v1/openp2p/trades` accepts an optional `acceptedEnvelopeId` (the signed Offer envelope revision the trade accepts); the SDK `openp2p.trade()` exposes it.
- Established explicit distinctions between participant/economic identity, transport/communication identity, wallet funds authority, and optional external identity interoperability.
- Institutionalized the Day-0 multi-operator/shared-market target and the distinction between open/public and private/permissioned market contexts without redefining protocol semantics.
- Completed repository current-truth reconciliation across primary and specialized documentation.
- Production EvidenceProvider durability/provenance, cross-evidence integrity, upload controls, and remaining Day-0 production owners remain active under dedicated Issues; this changelog does not round active work up to completed readiness.


### Added

- **Fee statement in the Console** (#888). `GET /v1/console/fee-statement` returns the same lines to a `WALLET_INTEGRATOR` or `NODE_OPERATOR` grant, for the grant's own scope. A production node answers `503` until possession of the participant's key is proven.
- **Fee statement for recipients** (#888, step 1). New `GET /v1/settlement/fee-statement` and SDK `settlement.getFeeStatement()`: the caller's own entitlement lines with network, status and confirmations required. No payout exists yet, so TXID, current confirmations and batch are null. A caller with no distribution recipient gets `state: "NO_RECIPIENT"` and `entries: null`, never an empty statement.
- **Confirmations in the trade list.** `GET /v1/openp2p/trades` adds `settlement` to each trade: the release/refund TXID, its confirmations (null when not read) and, when the Protocol Fee is an output of that transaction, the confirmations it requires. At most 20 explorer status reads and one tip read per page, each shared for 60 s.
- **Payout batch planning** (#887(c), S1). New `payout_batches`/`payout_batch_items`/`payout_batch_entries`/`payout_carries` and `planPayoutBatch()`: groups unpaid ledger entries of recipients with a proven destination into one output each (floor of the recorded sum; the sub-satoshi remainder stays owed as a carry and is paid in that recipient's next batch once the first is confirmed). The network fee is a separate treasury line: if the reserve does not cover it the batch waits, it never discounts or partially pays. Below the per-recipient minimum or 20x the estimated fee, value carries to the next plan. The database refuses a second active batch entry for the same ledger entry; plans are serialized by an advisory lock; an unsigned batch is voided when an entry is reversed or the destination changes or is revoked. No signing, keys or transmission yet.
- **Console invitations bind a scoped role to a registered participant (#885).** `POST /v1/console/invites` now refuses a `scopeId` that is not an existing `User.id` for `WALLET_INTEGRATOR`, `ARBITER` and `NODE_OPERATOR` (`400`), so a wallet link and a statement are always keyed by the participant that payouts use (`DistributionRecipient.identityKey`). `ADMIN` and `TREASURY_VIEW` keep an empty scope.
- **Sails Console wallet link (#885, J1).** `/v1/console/wallet/{options,challenge,binding,bindings}`: a receiving address is linked only after its own key signs a one-use message bound to operation, account, grant, asset, network and address (BIP-137 P2WPKH, the format of the WDK BTC `account.sign()`, verified with `@noble` and `bitcoinjs-lib` already in the project; new `src/common/bitcoin-message.ts`). Replacing a live link needs a passkey from the last 5 minutes, and a role switch now keeps the real login time. Table `console_wallet_bindings` (migration `20261206140000`). `activeBinding()` and `bindingAt()` serve the payout side by scope.
- **Sails Console sign-in by invitation and passkey (#885).** New `/v1/console/register/*` and `/v1/console/login/*` routes (WebAuthn through `@simplewebauthn/server` 13.3.3, user verification required, one-use challenges, counter compare-and-set, one refusal for every login failure); registration stores the passkey and spends the invitation in one transaction; `console_passkeys` table (migration `20261206120000_console_passkeys`); `npm run console:bootstrap-admin` creates the first administrator's invitation offline. `CONSOLE_RP_ID`/`CONSOLE_ORIGIN` default to localhost outside production.
- **Sails Console sign-in by invitation and passkey (#885).** New `/v1/console/register/*` and `/v1/console/login/*` routes (WebAuthn through `@simplewebauthn/server` 13.3.3, user verification required, one-use challenges, counter compare-and-set, one refusal for every login failure); registration stores the passkey and spends the invitation in one transaction; `console_passkeys` table (migration `20261206121000_console_passkeys`); `npm run console:bootstrap-admin` creates the first administrator's invitation offline. `CONSOLE_RP_ID`/`CONSOLE_ORIGIN` default to localhost outside production.
- **Sails Console access, first part (#885).** New `/v1/console/*` routes with their own accounts, single-use expiring invitations, role grants bound to a scope, suspension, revocation and an audit trail; migration `20261206100000_console_access` adds four tables. No login route exists yet, so no session can be opened over HTTP. In production the routes need `CONSOLE_RP_ID` and `CONSOLE_ORIGIN`.
- The owner of an Offer can publish its signed OfferEnvelope (`POST /v1/liquidity/offers/:id/envelopes`) and any authenticated participant can read the current one; SDK `liquidity.publishOfferEnvelope()` / `getOfferEnvelope()` and `signOfferEnvelope()`.
- **Fee entitlements are now recorded by a running sweep** (#887, step 1). With `MULTISIG_FEE_CONFIRMATION_SWEEPER` or `MULTISIG_FEE_REORG_SWEEPER` on, a collected Protocol Fee is split under the distribution policy frozen at confirmation, and the split is reversed if a reorg un-collects it. Accounting only: nothing is paid, and without a published distribution policy nothing is recorded.
- **Read-only deposits view of a MULTISIG escrow.** New `GET /v1/settlement/escrow/:id/deposits`, for the same readers as `GET /v1/settlement/escrow/:id` (the two parties and the assigned arbiter; others 403, unknown escrow 404); other escrow types answer 409 `DEPOSITS_NOT_SUPPORTED`. It changes nothing.
  - Lists every UTXO at the escrow's stored deposit address in `txid:vout` order, with `sats`, `confirmations` (0 = mempool) and a `classification`: `BOUND` (the recorded outpoint), `EXACT_CANDIDATE`, `AMOUNT_MISMATCH` or `CLAIMED_BY_OTHER_ESCROW` (no data of the other escrow is returned).
  - `expectedSats` is the value `lockFunds()` itself requires (trade amount plus the maximum Protocol Fee reserve), so clients never recalculate it. Only the escrow status `FUNDS_LOCKED` means funded.
  - An explorer failure, a non-list reply or a confirmed UTXO without its block height answers `source.available: false` with no deposits, never "no deposits".
  - `returnable` is `NOT_APPLICABLE` for the recorded outpoint, another escrow's outpoint and the sole exact candidate of a `CREATED` escrow; otherwise `RESOLUTION_ONLY` until an automatic deposit return exists.
  - SDK: `settlement.getDeposits(escrowId)` and the type `EscrowDeposits`.

### Documentation

- **F32 alternative A (CTO Despacho 012, P46) — read-only party-absence signals and the documented limitation.** New `GET /v1/settlement/escrow/:id/party-absence-signals` (buyer, seller or assigned arbiter) and `docs/F32_PARTY_ABSENCE_LIMITATION.md`. Derived on read from existing tables and explorer GETs; **no migration, no write, no change to signatures, authority, escrow, settlement, funding or arbitration.** The indicator uses the application clock the operator controls and **does not prove a party is unavailable**; the arbiter key belongs to the node operator.
- **CTO 433/434 — E26 decision reconciliation (documentation, no code change).** `docs/BACKLOG.md` gains a dated entry that records the CTO decisions already taken for E26 (CTO 104/110/112), the approved declaration of evidence hosting and the absence of liveness, the conditions for any bootstrap use of `MULTISIG_SEED`, and the status of blockers B1–B9 (all open). `docs/rfcs/RFC-021-market-based-arbitration-and-payment-trust.md` gains a dated correction note under D1 (the MULTISIG arbiter key is a spending key; collusion; no independence claim).
  - **Not claimed:** E26 is not homologated; no design is accepted; B9 is not resolved (F1 is recorded as closed by #674, Gatekeeper-confirmed, with two caveats: the #642 W2 liveness assertion and the ADR-005 broadcast-guard cases 2b–2d are not preserved; ADR-005 at the POST point stays open); ADR-003 and Draft #580 are untouched.

- **CTO 316 — Technical Debt #57 closed under the A2 criterion only (documentation, no code change).** `docs/TECHNICAL_DEBT_AUDIT.md` item 57 gains a dated closing note; its history is unchanged.
  - **Criterion:** the CI operating standard homologated for A2 (Issue #105, CTO 234): the suite does not fail on app start-up timeouts under the CI's parallelism and cold Jest cache.
  - **Not claimed:** the historical root cause is not fully demonstrated, and `buildApp()` contention under parallel load is not declared solved in general.
  - **Limits kept open:** 10 or more workers unproven; the unreachable PostgreSQL/Redis explanation unproven; four suites do not mock Redis; the CI worker count is inferred from runner documentation; real PostgreSQL/Redis unavailability is outside A2.
  - **Evidence date:** commit `1e8b52d1`, before the #654 merge; the cold-cache battery was not re-run afterwards.

### Tests

- Regtest proof of the SDK's operational miner-fee ceiling: a refund waits through a simulated fee peak without spending and is spent once when the fee falls, including a 12,000 sats escrow that needs a confirmation.
- BTC regtest harness (`tests/regtest/`, workflow "Regtest harness", not a required check): bitcoind regtest and Esplora pinned by digest, a depositor wallet outside the product, and a smoke test in which the real MULTISIG provider reads and locks on that deposit.

### Fixed

- **Encrypted chat messages are accepted.** The UI sends chat messages as `msgType: 'ENCRYPTED_TEXT'` (`packages/sails-ui/src/pages/Trade.tsx`), but the WebSocket `SEND_MESSAGE` schema (`src/modules/open-p2p/chat.routes.ts`) only allowed `TEXT`, `IMAGE` and `FILE`, so every encrypted message was refused. `ENCRYPTED_TEXT` is now accepted. The ciphertext is stored and relayed as is (same 10000-character limit); the server never decrypts or parses it. `Message.msgType` is already a free string, so there is no migration. Any other type is still refused. Documented in `docs/API_REFERENCE.md`. Tests: `tests/routes.test.ts` ("open-p2p — chat WS message types").
- An escrow's participant keys can no longer change once its deposit address exists (an identical resubmission is accepted and writes nothing; before, it was an update), and buyer, seller and arbiter keys must be different.

- **Despacho 064: LN_BTC and LIGHTNING_HODL (Arkade) are closed for Day 0, in every environment (Gatekeeper criteria H1-H5).**
  - **Why:** the LIGHTNING_HODL provider is under review (Despacho 064). Before this change, only a production process refused the rail (#220); elsewhere, LN_BTC routed to it, and `type: 'LIGHTNING_HODL'` was accepted for any asset without a settlement scope.
  - **Change:** one source of truth, `src/common/day0-closed-rails.ts` (no NODE_ENV, config or env var, no flag to reopen), checked before any write at offer creation, TradeIntent creation, trade admission, escrow creation (the asset before resolving, the resolved type after) and the Pear offer announcement. Refusal: HTTP 409 `RAIL_CLOSED`.
  - **Changed test expectations (declared):** three `escrowProviderWiring.test.ts` cases that expected LN_BTC to resolve to LIGHTNING_HODL now expect `RAIL_CLOSED`; the #220 production gate stays proven for LIGHTNING_HODL, SAFE_GUARD_EVM and WDK_USDT_EVM.
  - **Not changed:** no migration (both enum values remain); existing escrows keep their dispatch, refund and recovery rules; `PRODUCTION_INELIGIBLE_TYPES` is untouched; the provider review is a separate change.
- **#748: integration suites that simulate a restart now get a new database client (tests only).**
  - **Cause:** `src/common/database/index.ts` reuses `global.__prisma` across `jest.resetModules()`. The restarted modules paired a new `@prisma/client` (their `Prisma.sql` fragments) with the old client, which sent the D13 `SWEEP_KEY` fragment as a value (PG 22007). The ruling-recovery sweep failed in `postBroadcastFeeRecovery`, and the failure was hidden because the suite filtered `report.failed` by the case's own escrow.
  - **Change:** `postBroadcastFeeRecovery`, `economicDispositionAuthorityConcurrency`, `escrowFundingConcurrency` and `escrowFundingUncertainty` disconnect and clear `global.__prisma` before each `jest.resetModules()`, and close the restarted client in `afterAll`.
  - **Assertions:** `postBroadcastFeeRecovery` fails on any sweep-level failure (`dispute:*`, `dispute:<id>`, `…:*`) and on any failure of an escrow it created; failures of other suites' escrows are printed.
  - **Not changed:** production code, including `SWEEP_KEY`.
- **CTO Despacho 046: two real-PostgreSQL suites leave the unit lane, which no longer reaches a database.** Tests and lanes only, no production code.
  - `disputedDispositionProductionPath` and `wdkTransferAttemptConcurrency` ran in the unit lane (parallel, against the shared database). They now run in the PostgreSQL lane (`--runInBand`).
  - `wdkTransferAttemptConcurrency` moved to `tests/integration/`, adopted the integration harness (fail-closed database check) and uses a fresh id per test with no deletes. It also runs in the CI restricted step as `sails_runtime`. Its 8 tests and their assertions are unchanged.
  - `test:unit` runs through `scripts/test-unit-lane.js`, which forces `DATABASE_URL` to an unroutable sentinel (no localhost fallback), so any unit-lane suite that touches PostgreSQL fails loudly. `tests/unitLaneNoDatabase.test.ts` proves it.

- **UX-048: the TradeIntent reputation threshold is a canonical score, not a 0-5 rating (CTO decision; GK review).**
  - **Contract (additive):** `minReputationScore?: number` in the server payload type, the intent route and the SDK `TradeIntentPayload`. It accepts any finite number with `|value| <= 1e9`, negative included. NaN, ±Infinity, strings and booleans are refused with 400.
  - **Deprecated alias:** `minReputationRating` stays accepted forever: the same number against the same score, never rescaled, still validated as 0-5. Both fields sent with different values ⇒ 400.
  - **Behavior change (fail closed, new field only):** with `minReputationScore`, `proposeForIntent()` excludes an offer whose trader reputation is unknown, instead of counting it as 0. The deprecated alias is unchanged (unknown = 0). With no threshold, nothing changes: the historical floor of 0 still applies, so an offer with a negative score is still not proposed.
  - **Scope:** the threshold filters only the offers the Sails Agent proposes (`POST /v1/intents/:id/propose`). Trade creation, escrow and policy do not read it. A proposal is executed only by the client's explicit `POST /v1/openp2p/trades`.
  - **Not changed:** the reputation formula, stored scores and their history. The UI panel (`AgentIntentionPanel`) stays on HOLD until the contract is approved.
- **CTO 239/245/246 — "latest" fee collection evidence follows record order (real PostgreSQL).** Local commits, pending review.
  - **Cause:** readers used `ORDER BY "recordedAt" DESC LIMIT 1`. `recordedAt` is `timestamp(3)`, so rows of one obligation often tie within a millisecond (200-run probe: 79 ties, 2 misses; CI run 43748566359). It is also not commit order: a DB-default insert carries its transaction's start, so a writer that begins first, waits for the obligation's row lock and commits last has the smaller `recordedAt` (CTO 246 lock-wait inversion, reproduced on fee evidence; a `(recordedAt, seq)` order still picked the wrong row). Prisma Client fills `@default(now())` itself, with the app clock at insert time.
  - **Fix:** migration `20261116120000_fee_collection_evidence_seq` adds `seq` (`SERIAL`, nextval at insert) and every reader orders by `seq` alone: the four fee reconciliation checks, `listForObligation()` (last BROADCAST for `recognizeConfirmation()` and the confirmation job, last CONFIRMED for the reorg sweep), `allocate()`, `findCollectedNotYetAllocated()`, `findReorgedGenerationsNotReversed()` ("recorded after" = higher `seq`) and the escrow detail reads. `recordedAt` is informational.
  - **Semantics:** latest = greatest `seq` among committed rows; a rolled-back insert leaves a gap and changes nothing; a later-committed row with a lower `seq` never becomes latest. BROADCAST and CONFIRMED writers are serialized per obligation by the `collectionStatus` CAS (BROADCAST takes `seq` after the claim; CONFIRMED before it, but only the claim winner commits). REPLACED and DROPPED (no production caller) are bare autocommit inserts, ordered by insertion. REORGED_OUT (CTO 261) now runs in one transaction, claim `COLLECTED -> IN_PROGRESS` first and insert after, and is refused with nothing written when its txid is no longer the latest CONFIRMED (a stale sweep observation can no longer revert a newer generation). The money-bearing reader (`allocate()`) reads only CONFIRMED rows, which are causally ordered per obligation.
  - **Immutability:** a `BEFORE UPDATE` trigger refuses any change of `seq`, and a `BEFORE INSERT` trigger assigns `seq` from the sequence whatever the client sent (CTO 255 G3 / 261: `sails_runtime` could otherwise pin an obligation's latest row with a huge explicit value); the existing `distributionPolicyVersionId` guard is unchanged.
  - **Historical rows:** keep the `seq` that `ADD COLUMN` assigns (physical order); no automatic renumbering (CTO 249). Their order is not economic evidence: the old `recordedAt` order and the new `seq` order can disagree on the latest row. A read-only inventory and the operator handling are in `docs/DEPLOYMENT.md` §6.5. A historical tie between two CONFIRMED rows can change who is entitled and, if the other row was already allocated, lets `allocate()` allocate the same revenue again (characterized by a test; CTO decision). Economic policy is unchanged.

### Security

- **A-8: the asset to escrow-type map cannot drift between server, SDK and UI.** `tests/escrowTypeMapParity.test.ts` reads the three existing copies (server `RECOMMENDED_ESCROW_TYPE` and `PRODUCTION_INELIGIBLE_TYPES` in `escrow-providers.ts`, SDK `recommendedEscrowType()`, UI `assetCatalog.ts` availability) and fails on any divergence: for every `AssetType` the SDK must recommend the same escrow type as the server, or none; a UI pair is available only when the server has a production-eligible rail for it that is not closed for Day 0. It adds no fourth copy. Test only; no `src/` or package change.
- **DEP-058 058-2: zod 4.6.7 (validation errors for arrays over their maximum).** `zod` goes from 4.4.3 to 4.6.7 (`package.json` `^4.6.7`; `package-lock.json` regenerated in CI, only `node_modules/zod` changes). One accepted contract difference (CTO 31, 2026-12-05): an array over its maximum that also has invalid items now returns only the array's `too_big` issue in `details`, not the per-item issues as well. Example: 1000 empty `scope` entries on `POST /v1/capabilities/register` (max 3) went from 1001 issues to 1; 1000 evidence descriptors with an empty `type` on `POST /v1/settlement/escrow/:id/dispute` (max 20), the same. Status 400, `VALIDATION_ERROR`, the message and the `too_big` issue with the same maximum are unchanged, and within the maximum every invalid item still gets its own issue. The SDK passes `details` through untouched (`SailsValidationError.details`), and neither the SDK, `sdk-react` nor the UI reads per-item validation details. `tests/zodContractDifferential.test.ts` pins these two cases to their exact new output; the other 82 cases must still match the zod 4.4.3 snapshot exactly, and a new test checks that arrays within their maximum keep one issue per item. Documented in `docs/API_REFERENCE.md` (§9).
- **DEP-058 058-1: differential baseline of the validation contract (zod 4.4.3).** `tests/zodContractDifferential.test.ts` sends 84 valid and invalid requests through the real routes and records, per case, the status, the error envelope and each validation issue's structure and meaning, plus the messages separately. `tests/fixtures/zod-contract-4.4.3.json` is the snapshot written in CI on main with zod 4.4.3 (twice, byte-identical; sha256 `afbe0d51…`). The test compares against it and ends with `ZOD-DIFF-VERDICT: PASS` or `FAIL`; any structural difference fails. It is the guard for the zod upgrade (058-2). Test only; no `src/` or dependency change.
- **Funding is closed by default (`FUNDING_OPEN`). Behaviour change for existing deployments.** Draft.
  - **Closed** unless `FUNDING_OPEN=true` (the literal `true` only; `TRUE`, `1`, `yes` or unset keep it closed). While closed, 409 `FUNDING_CLOSED` and nothing is written:
    - `createEscrow()`: no new escrow of any type;
    - `submitParticipantKey()`: no participant key is recorded and no deposit address is derived or shown;
    - `lockFunds()` for custodial types (whose lock moves funds itself).
  - **Still available:** reading an escrow and `GET /v1/settlement/escrow/:id/deposits` for an address already recorded; a non-custodial `lockFunds()` that records a deposit already sent; rescan, reconciliation and the existing exits (release, refund, dispute).
  - **Paths reviewed:** escrow creation has one entry (`escrowService.createEscrow`, used by the route and the settlement orchestrator). Address derivation has one entry (`submitParticipantKey` → `NON_CUSTODIAL_PROVIDERS[type].getDepositAddress`, which covers MULTISIG, LIGHTNING_HODL and SAFE_GUARD_EVM). The SDK does not derive a deposit address, and the UI only shows the one the server returns.
  - **Operators:** a deployment that must accept funds sets `FUNDING_OPEN=true` (`.env.example`, docs/DEPLOYMENT.md). The test lanes open it explicitly (`tests/setup/funding-open.js`). `tests/fundingGate.test.ts` covers the closed default, the preserved reads and the literal-only value.

- **effect 3.22.5 under `@prisma/config` (GHSA-7589-6fvf-x4pw).** `@prisma/config` (7.10.x, the loader of `prisma.config.ts` used by the `prisma` CLI in the migration image) pins `effect` to exactly 3.20.0, which has a ReDoS in `Schema.TemplateLiteral` (vulnerable up to 3.22.0). No stable Prisma release moves it: 7.10.1 still pins 3.20.0 and 8.x is a release candidate. A scoped override in `package.json` gives `@prisma/config` effect 3.22.5 (a minor release; 3.22.5 is the newest fixed release that meets the 7-day age rule). The Prisma engines (`@prisma/engines`, which run `migrate deploy`) do not change. `package-lock.json` is regenerated over main in CI; no other version changes.
- **MULTISIG funding binding: one address per escrow, outpoint-precise funding, round input binding (real PostgreSQL).** Draft.
  - **One address per escrow:** migration `20261205120000_escrow_client_key_addr_unique` adds the partial unique index `escrows_client_key_addr_key` over every client-key escrow type (`MULTISIG`, `LIGHTNING_HODL`, `SAFE_GUARD_EVM`). `submitParticipantKey()` answers 409 `MULTISIG_ADDRESS_ALREADY_COMMITTED` when the derived address is already committed to another escrow; the submitted key stays recorded and a fresh key retries. Integrators must use a fresh key per escrow (the SDK already does). The migration refuses, listing them, when a database already holds two such escrows on one address. It also refuses, listing them, while any MULTISIG escrow holds funds (`FUNDS_LOCKED`, `PAYMENT_PENDING`, `DISPUTED`, `EXPIRED`) or has a pending round: their `fundedAmount` was recorded before this change and their rounds would be refused. `scripts/db/predeploy-multisig-funds-check.js` checks the same, plus any UTXO at the address of any MULTISIG escrow (explorer; an explorer error fails) and that the application is stopped; the cutover order is in docs/DEPLOYMENT.md 6.1.1.1.
  - **Exact funding:** every MULTISIG escrow, with or without a fee policy, locks only on a confirmed deposit of exactly the expected value (`lockedAmount` plus the maximum Protocol Fee reserve, which is 0 without a policy or when waived before funding). A confirmed deposit of any other value answers 409 `FUNDING_AMOUNT_MISMATCH` (`address`, `expectedSats`, `outpoints`); two eligible deposits answer 409 `FUNDING_AMBIGUOUS` (`address`, `outpoints`). Nothing is written in either case; both are for manual review. Previously an escrow without a fee policy locked on any deposit of at least `lockedAmount`.
  - **Exact BTC to sats:** `lockedAmount` is converted with `btcDecimalToSats()` (plain decimal strings only, at most 8 decimals, never rounded). The round input check refuses a recorded funded amount that is not a whole number of sats.
  - **Funding selection and reconciliation:** `lockFunds()` skips outpoints recorded by other escrows and refuses more than one eligible UTXO instead of taking the first listed. Funding checks the registered outpoint first.
  - **Round input binding:** every MULTISIG round must spend exactly the recorded outpoint, with this escrow's P2WSH script and the recorded funded value; checked at creation and before execution (409 `ROUND_INPUT_MISMATCH`, nothing written, no broadcast).
  - **Reconciliation:** the same binding applies when reconciliation rebuilds a round (PASS 0, PASS 1, completion-effects catch-up). A round that does not bind is reported `ANOMALY` (`ROUND_INPUT_MISMATCH`) for manual review before any network call: no authorization, claim, txid write, effects or broadcast, and the round and its signatures are kept.
  - **`fundedAmount`:** recorded for every MULTISIG lock, in BTC. It was written in sats into the BTC column for policy-aware escrows. Escrows locked earlier (NULL, or the sats value) have their rounds refused.

- **Image vulnerability gate, exceptions schema 2 (CTO 31 DEP-022-TRIVY-04 D1).** `scripts/trivy-image-gate.js` and `security/trivy-exceptions.json` move to schema 2: an exception applies to one finding only when the id (case-insensitive), package, installed version, image (`server`/`migrate`), architecture and the exact ImageID of the scanned image (one of `digests`) all match, inside a window of at most 14 days (`approved <= now < expires`, UTC). Each entry carries its evidence, owner, decision reference and the URL of the GK-1 review. The only accepted evidence is `component-absent`, and the gate enforces it: every `absentPaths` entry must be missing from the file listing of the exact image. An entry for another digest or architecture, an expired entry, or a present "absent" path makes the finding block. The gate exits 2 in both modes when it cannot decide (unreadable report, report without ImageID/architecture, ImageID different from the image the job built, missing listing, malformed exceptions file); before, an unreadable scan exited 0 in observe mode. `scripts/trivy-scan-image.sh` keeps its signature and now passes the built ImageID (`docker image inspect`) and the file listing (`docker export | tar -t`) to the gate. The gate also exits 2 on a vacuous report (no detected OS or no OS-package result, as Trivy produces on an undetected OS) and on a partial scan (it requires exactly `server` and `migrate`, each with scan, ImageID and listing); the mode comes only from `security/trivy-gate.json` (no `--mode` override; unknown flags are refused). The exceptions list stays empty and the committed mode stays `observe`; no workflow changes. Tests: `tests/trivyImageGate.test.ts`.
- **DEP-022-SEC-02: `ws` 8.23.0 for GHSA-37g9-w4hg-h9qr (memory exhaustion through unbounded automatic pongs).** `ws` is pinned globally to 8.23.0 in the root `overrides`, including for any future dependency that asks for another `ws` line; `artillery` (dev load testing) keeps the 7 line at the fixed 7.5.14, and `engine.io-client` inside it stays on 8.23.0. The production copies were the hoisted `ws` 8.21.3 (used by `@fastify/websocket` for the chat and relay, `ws-electrumx-client` and `isomorphic-ws`) and the `ws` 8.21.0 pinned by `ethers` 6.17.0, which now dedupes onto 8.23.0.
  - **Accepted risk:** `ethers` (declares `ws` 8.21.0 exactly) and `engine.io-client` (declares `~8.21.0`) now run on `ws` 8.23.0, outside their declared ranges. The coverage is the full CI, including the chat, relay and `ethers` suites.
  - `package-lock.json` was regenerated in CI from these overrides, never edited by hand: only `ws` entries change, no downgrade, integrity equal to the registry.

- **cross-spawn 7.1.1 (GHSA-ghv9-86vm-4v8m, GHSA-m6qr-m48x-3xhh, GHSA-w3gc-668g-rf8f).** A global override in `package.json` moves every `cross-spawn` from 7.0.6 to 7.1.1, the first release that fixes all three advisories (each a Windows-only command or argument injection). It ships in the server and migration images through `foreground-child`; artillery, execa and redis-memory-server (dev) take the same version. 7.0 to 7.1 is a minor release and every dependent asks for `^7`. `package-lock.json` is regenerated over main in CI with `npm install --package-lock-only`; no other version changes.
- **WebSocket relay ingress limits (`/ws/relay`, PR A).** Frames are bounded (64 KiB; 60 messages and 256 KiB per minute per participant, counted atomically in Redis; a bounded pending queue), frames sent before authentication close the socket, a participant keeps one socket per instance (a new one replaces the old) and the server sends `{"type":"READY"}` once the socket is registered. A Redis failure closes the sender with `1011`. The relay uses its own Redis connection with a 2 s command timeout; the shared client is unchanged. The relay still delivers no participant-to-participant message. SDK: `peers.connectRelay()`.
- **R7: the runtime reads the migration bookkeeping only through `public.sails_migration_state()` (CTO 31 CP079 D3, option b).** Additive migration `20261129120000_migration_state_reader`; `scripts/db/runtime-grants.sql` revokes PUBLIC and grants `EXECUTE` to `sails_runtime` alone; direct access to `_prisma_migrations` stays forbidden (`tests/integration/runtimePrivileges.test.ts` unchanged). The production boot check verifies the function from the catalog (SECURITY DEFINER, fixed `search_path`, STABLE, exact four fields, non-elevated owner that is not the runtime, no PUBLIC execute). Not a contract migration. The consumer, the production migration gate, is in the DEP-022 chain (#827). Tests: `tests/integration/migrationStateReader.test.ts`.
- **Initial dispute evidence bound (CTO 31 CP081 D1, 2026-11-29).** The request that opens a dispute (`POST /v1/settlement/escrow/:id/dispute`) now accepts at most 20 evidence descriptors (`MAX_INITIAL_DISPUTE_EVIDENCE`, `src/modules/open-settlement/dispute-limits.ts`). The bound is enforced in the route schema and again at the start of `DisputeService.raiseDispute()` for every caller, before any OpenProof or database lookup and before any state change; 21 or more are rejected with `400 VALIDATION_ERROR`. It bounds the opening request only: further evidence is still attached one per call through `POST /v1/settlement/disputes/:id/evidence`. Documented in `docs/API_REFERENCE.md` and RFC-021 (Specification).
- **DEP-022: production configuration and TLS proofs in the self-host test (2026-12-07).** The installed image must refuse the unsafe mainnet settings and boot with the safe set (placeholders only); in the distroless job the `tls` profile must answer over HTTPS with Caddy's local CA. A public certificate is not exercised.
- **DEP-022: `20261207120000_commitment_pairs_v2_tag` reviewed in the migration lint extension (2026-12-07).** Classified potentially-destructive and added to `contract-migrations.list`: `sails-node rollback` refuses to restart the previous server after an update that applied it.
- **DEP-022 candidate gates (2026-12-07).** The distroless server and migration images are now blocked by the shipped-package audit and by Trivy in `enforce` (`security/trivy-gate.final.json`; the Alpine CI images stay in `observe`). Install, update, rollback, backup and restore run on those same images (`SAILS_SELF_HOST_TEST_TAG`), and the job records source SHA, run, platform and ImageID. The distroless base moves to a newer digest (Node 24.22.1 to 24.23.0, patched Debian libraries).
- **DEP-022 chain ported onto `main` as one candidate (2026-12-05).** Supersedes #541, #547 and #827. The entries of this chain are further down. Not merged, not deployed.
- **D030: `escrows.type` has no default (CTO 28 Despacho 030).** Draft, pending Gatekeeper VERIFY; no route or API change.
  - `Escrow.type` loses `@default(MOCK)`. An INSERT that omits the rail is refused by the database (NOT NULL, SQLSTATE `23502`) instead of silently becoming a MOCK escrow. Every writer in `src/` already passes `type` (`CreateEscrowData.type` is required).
  - **Migration** `20261122120000_escrow_type_drop_default`: `ALTER COLUMN type DROP DEFAULT` (catalog only, existing rows untouched), `lock_timeout` 5 s; reversal (`SET DEFAULT 'MOCK'`) in its header.
  - **Test** `escrowTypeNoDefault.test.ts`: `pg_attrdef` shows no default; a direct INSERT without type fails with 23502 and writes nothing, also as `sails_runtime` in the CI restricted step; the explicit type passes.

- **E21 R1 — a trade binds the exact offer-envelope revision it accepted (CTO 28 Despacho 029).** Draft, pending Gatekeeper VERIFY; no route change.
  - **Column** `trades.acceptedEnvelopeId`: FOREIGN KEY to `offer_envelopes.id` (append-only, write-once) `ON DELETE RESTRICT`, written by `createTrade({ acceptedEnvelopeId })` in the admission transaction and never after. Legacy trades stay NULL, no backfill.
  - **Guard** `trades_accepted_envelope_guard`: at the INSERT the revision must belong to the Offer owner, be resolved (no equivocating row at its revision, no later revision), `ACTIVE` and unexpired on the database clock, and carry the trade terms (asset, side, priceUsd as numeric, paymentMethod, amount within its inclusive limits, all numeric; stricter than the admission's `Number()` bounds check only in refusing). A refused revision fails the whole admission with `VALIDATION_ERROR`; callers that omit the field keep their exact idempotency request hash.
  - **Migration** `20261121120000_trade_accepted_envelope`: additive, `lock_timeout` 5 s; reversal in its header.

- **E21 slice 1 — transactional, idempotent trade admission with a Trade Intent per trade (real PostgreSQL).** Draft, pending CTO and Gatekeeper review. Does not close E21/F28.
  - **One transaction:** the idempotency claim (written `COMPLETED`), the Offer re-validated under `SELECT ... FOR SHARE` (active, not your own, amount bounds, price and total), the trade's own Intent (`TradeIntent`, child of the Offer Intent, born `NEGOTIATING`), the Trade, `openp2p.trade.created` and the negotiation opening (`negotiation.opened`, `openp2p.trade.status_changed`) commit together or not at all. Lock order: claim, Offer row, event-store advisory lock.
  - **Contracts:** `POST /v1/openp2p/trades` answers 201 for every admitted trade (the second trade on an offer used to fail after being saved) and never fails for a post-commit dispatch error; the body gains read-only `tradeIntentId`. A legacy claim with no recorded outcome answers 409 `IDEMPOTENCY_OUTCOME_UNKNOWN` (non-authoritative hints, caller's own trades only). `GET /v1/openp2p/trades/by-intent/:intentId` is caller-scoped (409 `AMBIGUOUS_INTENT`, one 404 for strangers and unknown Intents). `DELETE /v1/intents/:id` answers 403 to a non-owner, then 409 `INTENT_BOUND` for an Intent an Offer or Trade references.
  - **Isolation:** a trade's cancellation, escrow lock, settlement or refund moves only its own Intent; the Offer Intent is never transitioned by a trade. Legacy trades (`tradeIntentId` NULL, never back-filled) keep their behaviour, except that cancelling one leaves a shared Intent intact (audited `openp2p.trade.intent_unchanged`) when a sibling trade is live or the Intent is already terminal.
  - **Operations (R-a):** a lost `openp2p.trade.created` dispatch is not redelivered automatically; its durable row stays and `eventBus.redeliver(eventId)` redelivers it (only consumer: `autoSettleOnMatch`, off by default). The owed `intent.created` of a Trade Intent is recovered by `recoverUnpublishedIntentEvents()`. Operator runbook for this and for the 409 `IDEMPOTENCY_OUTCOME_UNKNOWN` reconciliation: `docs/DEPLOYMENT.md` §6.4.
  - **Migration** `20261115120000_trade_admission_trade_intent`: additive, no backfill; reversal in its header.
  - **Pending (3b, E22):** the seller's payment-account binding and economic authorization are not checked at admission.

- **C9 — stored signed offers are append-only and re-verified on read (real PostgreSQL).** Draft, pending the Gatekeeper batch audit.
  - **Write-once:** migration `20261111120000_offer_envelopes_write_once` refuses `UPDATE`, `DELETE` and `TRUNCATE` on `offer_envelopes`. `INSERT` and idempotent ingestion are unchanged. Before this, deleting a `CANCELLED` tombstone resurrected the `ACTIVE` revision under it.
  - **Read-time re-verification:** `getLatest()` re-verifies the signature and recomputes the content digest of every row at the identity's highest revision. One altered or forged row throws `OfferEnvelopeIntegrityError`. It is never skipped, so the read never falls back to an older revision, and it is never reported as owner equivocation.
  - **Limit:** a role that owns the table (or a superuser) can disable the trigger. Tampering by such a role is caught on read; deleting a row is not. That needs a non-owner runtime role (`SELECT`/`INSERT`), a deployment decision. `CANCELLED` semantics, ADR-001 and `LatestOfferState` are unchanged.

- **Issue #299 — a MULTISIG broadcast is never treated as failed once it was sent (real PostgreSQL, real PSBTs).** Draft, pending Gatekeeper audit. MULTISIG only.
  - **UNKNOWN after the POST:** a single explorer cannot prove a transaction never propagated, so every broadcast error (no answer, 5xx, 429, 3xx, a 400 with or without an RPC rejection) keeps the claim: no dispute, no new economic decision. Recovery re-sends the same deterministic transaction or converges from the chain. The live final signature used to release the claim on any error, including a lost answer after the network accepted; with a rollback racing PASS 1 that could end as a non-terminal escrow with a recorded transaction.
  - **Manual review instead of a silent loop:** a rejection (400 + RPC error, not visible on the explorer) or a round that cannot be built is listed by PASS 1 as `BROADCAST_REJECTED` / `ROUND_UNBUILDABLE` with the escrow, round and txid. PASS 0's terminal claim after a rejection, which used to fail every tick with no trace, now surfaces there.
  - **A 400 for a transaction the explorer already has** converges in place.
  - **Definite failure:** only a round that cannot be built (nothing was sent) releases the claim, with one conditional statement; a database error during that release is logged and reported, and the claim stays.
  - **Release and PASS 1 never interleave (Gatekeeper S1):** the release runs under the escrow lock, and PASS 1 re-checks the claimed status under that lock before recording a result. If a signer re-submitted a usable signature and PASS 1 already sent the rebuilt round, either the release wins (PASS 1 records nothing and emits nothing; PASS 0 converges the fully signed round from the chain) or PASS 1 wins (result recorded, the release reverts nothing). Never a non-terminal escrow with a recorded transaction.
  - **Bounded and visible:** an explorer error body is cut at 500 characters in errors, manual-review reasons and logs; the reconciler's findings warning lists the failing escrow ids (`failedEscrowIds`).

- **Issue #239 — a cooperative MULTISIG signing round can no longer lock an escrow forever (real PostgreSQL, real PSBTs).** Draft, pending Gatekeeper audit.
  - **Seller cancellation:** the seller can cancel a cooperative round that is not fully signed (`POST /v1/settlement/escrow/:id/cancel-pending-transaction`).
  - **Ruling supersession:** a valid ruling's own dispatch supersedes such a round. It holds an internal grant that no route can pass, re-validated under the escrow lock.
  - **Append-only retirement record:** every retirement lands in `escrow_pending_round_retirements` (migration `20261110120000`, additive): CHECKs, RESTRICT FKs, a per-escrow hash chain, and UPDATE/DELETE/TRUNCATE guards.
  - **Retired, not revoked:** a round is never retired while it is fully signed, has execution evidence, or has a spent or unreadable funding outpoint.
  - **Signature checks:** a MULTISIG signature must add exactly one SIGHASH_ALL partial signature by the signer's registered key, valid over Sails' own copy of the round. It must be low-S: a high-S signature is consensus-valid but never relayed, so accepting it let a co-signer turn a cancellable round into a fully signed one that can never be broadcast (Gatekeeper B1); it is refused, never normalized. Malformed DER is a domain refusal (409), not a 500. Status, round and signature set are read under the lock.
  - **Observability:** the reconciler tick logs held rounds, manual-review entries (escrow id and reason code only) and what the external-spend watch could not read or confirm.
  - **No exposed signatures:** `GET …/pending-transaction` no longer returns any signed PSBT (`signedBy` instead).
  - **External spend watch:** a bounded watch on the funding outpoint converges a round completed outside Sails, but only when all four hold: confirmed, byte-identical, signed by exactly its required signers, cooperative origin provable. It goes through the existing primitives (claim + write-once result in one locked transaction, then the usual completion effects, with a true event note). Everything else is reported for manual review, never FAILED.
  - **Held rounds:** a fully signed cooperative round on a disputed escrow is reported as held, never superseded.
  - LIGHTNING_HODL and SAFE_GUARD_EVM fail closed.
- **Issue #244 — stale dispute-pending cleanup can no longer delete a signing round that has a signature (real PostgreSQL).** `reconcileStalePendingDisputeTranslations()` decided from a zero-signature snapshot, then deleted the round by id, unconditionally and with its errors swallowed; a signature written in between was cascade-deleted with it. `submitTransactionSignature()` now reads the round and writes the signature under the escrow lock (`withEscrowFundingLock()`), released before any economic gate. The cleanup deletes under the same lock, only that exact round and only if it still has no signature; otherwise it reports the round as having signatures (or nothing, if it is already gone). A failed delete now lands in `failed` instead of being reported as reconciled. No migration, no event or API change. New suite `tests/integration/staleDisputeCleanupSignatureRace.test.ts`.
- **Issue #238 — dispute opening is atomic with the escrow freeze (real PostgreSQL).** `raiseDispute()` claimed `Escrow -> DISPUTED`, then wrote the transition, then created the Dispute row, each on its own, so a crash in between left a frozen escrow with no Dispute: no arbiter, no ruling, and ADR-005 refusing every cooperative exit. `escrowService.openDispute()` now commits the status claim, the hash-chained transition with its pending-publication marker, and the Dispute row in one transaction under the escrow's funding lock; the `settlement.escrow.disputed` and `dispute.opened` contracts are unchanged and published after the commit (PASS 3 re-drives a lost publication). A script-committed (MULTISIG) arbiter is written with the row; otherwise the provider's pick is persisted only while the dispute is still unassigned, and the settlement reconciler's new `recoverUnassignedDisputes()` finishes an opening that died before assignment, fail-closed meanwhile (no ruling or DISPUTED-escrow movement without an assigned arbiter) and when no arbiter is eligible. No migration. New suite `tests/integration/atomicDisputeOpening.test.ts`.
- ADR-005 gate: a pending operation with no recorded ruling generation no longer executes on an escrow that is or was DISPUTED. C8 recovery claims the escrow before its first broadcast, so a dispute opened meanwhile either stops the broadcast or is refused. A missing Dispute row was taken as proof of a cooperative origin, but `openDispute()` marks the escrow DISPUTED before the row exists, and a row can be deleted.
- Dispute reputation provenance (Issues #254, #341), arbiter collateral (#255) and production rails (#220): a settlement keeps its disputed meaning after an appeal, including when the reconciler recovers it after a crash (the transition claim now records the disputeId); a settlement is cooperative only when the escrow's hash-chained transitions prove it never entered DISPUTED, and a settlement with neither proof is never classified from the Dispute row: its reputation outcomes are held, reported by the reconciler, and released only by a recorded human decision (`scripts/resolve-held-settlement-provenance.ts`); ruling recovery after an appeal is bound to round 0, to an escrow that settled as that ruling, and never reopens a held ruling (migration `20261103120000` holds rulings appealed before the claim existed); production refuses `ARBITRATION_MODE=market` and the `LIGHTNING_HODL`, `SAFE_GUARD_EVM` and `WDK_USDT_EVM` rails.
- Dispute and Trade consistency (Codex findings on #570): a ruling is kept once its settlement executed externally, rulings finalized before the claim existed are not finalized again (only a settled appeal fee proves it; ambiguous rulings are held for review), a local signature failure no longer blocks the retry, and a terminal escrow status reaches the Trade only with its settlement result.
- **D-308 — a pending dispute transition can no longer be deleted with its dispute.** The `dispute_transition_outbox` foreign key is `ON DELETE RESTRICT` instead of `CASCADE`, through a follow-up migration: a pending row is an event still owed, and a direct `DELETE` of the dispute would have erased it silently.
- **Issue #253 — economic effects are keyed on the source transition, not the durable eventId (CTO decision 2026-10-31).** PASS 3 could republish while a live publish was in flight, producing two durable events for one escrow transition; each had its own eventId, so `totalTrades`, volume, fee floor, reputation, vouch burn, `disputeCount` and the derived notifications were applied twice. `effectIdentity()` now claims every effect under `payload.transitionId` (falling back to eventId for an event with no transition), reusing `event_projection_claims`; both durable events stay in the stream. Data migration `20261031110000_projection_claims_source_transition` re-keys existing claims so a redelivery after deploy repeats nothing; it does not correct a counter already applied twice. RED then GREEN in `tests/integration/projectionSourceTransitionIdentity.test.ts`.
- **Issue #253 — Intent transitions are atomic and their publication is recoverable (real PostgreSQL).** A crash between `claimTransition` and the `IntentEvent` insert left an Intent in its new status with no history, and the retry was rejected as an invalid transition (`COMMITTED -> COMMITTED`), so the history and the `intent.*` event were lost for good. `IntentRepository.applyTransition` now commits the status CAS and the hash-chained `IntentEvent` in ONE database transaction; the `IntentEvent` also records the domain event it owes (`eventName`/`eventPayload`, `publishedAt` NULL until published - additive migration `20261031120000_intent_event_outbox`, no backfill). The event bus is not part of that transaction, so the event is published after the commit and, if the process dies first, `recoverUnpublishedIntentEvents()` (`src/core/intent-publication-recovery.ts`, run by the settlement reconciler tick) publishes it from the durable record under a per-event advisory lock, marking instead of re-emitting when the durable event already exists. Published `intent.*` payloads gain an additive `transitionId`. Removed the now-unused non-atomic `IntentRepository.claimTransition`. Proven RED then GREEN in `tests/integration/intentTransitionAtomicity.test.ts` (crash between CAS and event, crash before publication, retry, concurrent instances, concurrent recovery workers, invalid transition).
- **Issue #253 — projection recovery gaps found by a crash-at-every-boundary matrix (real PostgreSQL).** Derived reputation/arbiter notifications (`reputation.score.updated`, `reputation.vouch.burned`, `arbiter.slashed`) were published after their claim committed, so a crash in between lost them for good and `transition.projected` then masked the loss; they are now published inside their claim transaction (one event per claim unit, vouch burn keyed per `vouchId`). `recoverMissingRulingFinalization()` had no caller; the settlement reconciler tick now runs it. `Trade.escrowId`, written only by the non-durable `settlement.escrow.created` consumer, is converged from the authoritative Escrow row by the durable Trade projection. New suite `tests/integration/projectionCrashMatrix.test.ts`. Not changed: Intent claim/IntentEvent/emit atomicity (needs a CTO scope decision).
- **Issues #291 / #294 / #298 — settlement result integrity, authoritative projection, replay
  safety.** `Escrow.txReleaseId`/`releasedAt` are now write-once (one `persistSettlementResult()`
  primitive for every writer + a database trigger); a provider-success/local-failure no longer
  reverts the escrow; Trade status is projected monotonically from the persisted Escrow (manual
  transitions are CAS-guarded); downstream event effects are idempotent per
  `(eventId, projectionKey, subjectId)` (`event_projection_claims`), with recovery of claimed-but-
  unprojected transitions (PASS 3). Two migrations. See `PROTOCOL_INVARIANTS.md` INV-OP-12.
- **Role bootstrap for the migration image, DEP-022 work B part 1 (CTO 31 amendment 05, 2026-11-29).** The migration image (root Dockerfile stages `migrate-deps`/`migrate` and the distroless `migrate`)
  now also carries main's `scripts/db/bootstrap-roles.js`, `scripts/db/runtime-grants.sql` and the `pg` driver; the base image, its digest, the Node version and the serving image are untouched.
  Both migration entrypoints (`scripts/migrate-deploy.sh`, `deploy/self-host/distroless/migrate-deploy.mjs`) apply the runtime privilege matrix after the migrations when `MIGRATION_DATABASE_URL`
  is set (without it nothing changes). `scripts/docker-migrate-test.sh` bootstraps the roles first (idempotent) and migrates as `sails_migrator`; `scripts/docker-runtime-test.sh` boots the production
  image as `sails_runtime` and keeps a regression case that the same image still refuses a superuser connection. The kit itself (credentials, update flow, rollback) follows in part 2.
- **Image identity recorded in CI, DEP-022 (2026-12-05).** The image jobs print each built image's ImageID (its identity) and the sha256 of its `docker save` stream (varies with the Docker version). Nothing is uploaded or published.
- **Runtime image dependency check honours root `overrides`, DEP-022 (2026-12-05).** A copy forced by an override (`ws` 8.23.0 over the 8.21.0 `ethers` declares) is no longer reported invalid; it must now satisfy the override instead, and without an override the declared range applies as before.
- **Migration lint extension: 26th reviewed entry, DEP-022 (2026-12-05).** `20261205120000_escrow_client_key_addr_unique` reached `main`: no rows altered; it refuses funded or pending-round MULTISIG escrows and duplicate client-key
  addresses and creates a partial unique index. Added to the self-host contract list, so a rollback below it is refused (the previous server writes `fundedAmount` in sats).
- **Migration lint reconciled with main and hardened, DEP-022 work A (CTO 31 amendments 04/05, 2026-11-29).** The chain's baseline predates 25 migrations of `main`; they are reconciled by a
  reviewed extension (`scripts/migration-lint.extension-20261129.json`: exact SHA-256 from `main` b323fb2a, mechanical class and an individual review each) instead of annotating applied
  SQL, which would change its checksum. The one historical duplicate timestamp is tolerated only as the identified pair bound to names and hashes; any other collision is blocked. The lint no
  longer lets an apostrophe in a `--` comment hide SQL, looks inside `DO` blocks and CTEs, and the compatibility probe still tests every reconciled migration. See `docs/MIGRATIONS.md`.
- **Distroless candidate gates, DEP-022 / CTO 31 (2026-11-29, draft chain, nothing promoted).** The distroless candidate chain now carries
  `.github/workflows/distroless-native-validation.yml`, with `scripts/qvac-model-completion-check.mjs` and `scripts/image-fs-scan.js` (first proven
  in the validation PR #554): a **native** amd64 and arm64 build (no QEMU), a real QVAC model load + chat completion + unload with the model
  size and SHA-256 verified before use, sandbox assertions that print the values they read (uid, capabilities, `NoNewPrivs`, read-only root
  filesystem, no network), and a scan for setuid/setgid files, shells and package managers that exits non-zero on any finding. A skipped, cancelled or
  never-started job (for example no arm64 runner) is **not** a pass. This does not make distroless the default image and does not authorize production use.
  The distroless workflows also run on every PR that touches their paths, whatever its base (the chain PRs are stacked), one run per PR; the amd64 image
  is built by both workflows (accepted cost). The Node version expected of the distroless image no longer comes from the root Dockerfile: it is
  pinned next to the base digest in `deploy/self-host/distroless/node-base.pin`, checked fail-closed by `scripts/distroless-expected-node.sh`
  (pin matches the Dockerfile base, the tested image is built on that exact base pulled by digest, and the pin equals the version the base declares in
  its metadata when it declares one), and compared EXACTLY with `process.version` by `runtime-image-checks.js`. The root Dockerfile and the production
  image version policy are unchanged.
  The production-image tests (`scripts/docker-runtime-test.sh`, `scripts/docker-migrate-test.sh`) no longer require the root Dockerfile to pin an exact `X.Y.Z`:
  each stage is validated against ITS OWN base digest through `security/node-base-attestation.list` and `scripts/production-expected-node.sh` (same
  fail-closed checks, and the base MUST declare a matching `NODE_VERSION`), and the version the container really runs is still compared EXACTLY.
  The attestation is never updated automatically. The two bases differ today (main production `dc26…` = 24.22.3, chain/migrate/distroless `55fb…`
  = 24.22.1); aligning them is DEP-032 and is NOT done here.
- **Image hardening, P3-R2 (2026-10-24).** `npm` and `corepack` (shipped by the Node base image, with HIGH
  advisories in their vendored `brace-expansion`, `undici` and `http-cache-semantics`) are removed from the final
  `runtime` and `migrate` stages; `scripts/runtime-image-checks.js` no longer needs `npm ls` (it walks the
  manifests from `/app`, fails on a missing or out-of-range dependency, and asserts npm/corepack are gone).
  `fast-uri` 3.1.8 -> 3.1.9 (two copies) and 4.1.5 -> 4.2.3 (four moderate/low advisories). Debian OS findings
  are not remediated by this change; see `docs/SELF_HOSTING.md`.
- **Continuous image security and migration controls (2026-10-24, P3-R3, draft).** Trivy now scans the server and migration
  images in CI (scanner pinned by digest, OS and Node packages, report uploaded as an artifact, plus a weekly independent
  re-scan). The gate starts in **observe** mode: it reports exactly what would fail (125 blocking findings on the #521 images)
  and exits 0; **no exception is registered** for any current finding. Prisma migrations are now linted and frozen by SHA-256,
  require a reasoned annotation when not additive, and are probed for compatibility with the previous server version on a
  throwaway database (`docs/MIGRATIONS.md`). Decision record: `docs/adr/ADR-006-self-host-image-security-and-migration-governance.md`;
  open items: `docs/SELF_HOST_ACCEPTANCE.md`. Self-hosting is still not approved for production.
- **Known HIGH/critical advisories removed from the shipped images (2026-10-23).** The server
  image carried `fastify 5.12.1` (authentication bypass via malformed URLs and three validation
  bypasses), `zod 4.4.3` (memory exhaustion on oversized constrained collections),
  `brace-expansion 5.0.9` and `source-map-js 1.2.1`; the migration image carried the Prisma CLI chain
  (`prisma`/`@prisma/config` 7.10.0, `mysql2 3.15.3`, `deepmerge-ts 7.1.5`).
  > **Corrigido 2026-12-05:** the upgrades first listed here belong to #521, which was never merged. This candidate has
  > `fastify 5.12.6` and `zod 4.4.3` (unchanged from `main`), `brace-expansion 5.1.0`, `source-map-js 1.2.4` and
  > Prisma 7.10.1 (`mysql2 3.24.4`, `deepmerge-ts 8.0.2`). The image audit is **not** clean (`zod`, `ws` and others).
  The CI image audit now also covers the migration image and `scripts/production-image-audit.exceptions.json` is empty
  (no advisory is excepted).

- **Issue #303 - Capability Authority is a production-eligibility invariant.** A
  `NODE_ENV=production` process now refuses to boot unless
  `ENFORCE_CAPABILITIES=true` exactly (dev/test/reference unchanged). Only canonical
  `(capabilityName, scope)` pairs (`trade-coordination`: `intent.created`,
  `intent.discovering`; `settlement`: `settlement.escrow.{released,refunded,split}`)
  can be registered; anything else is 400. SDK `capabilities.ensureCanonicalGrants()`
  added (run by the reference UI on login); `registerFromWallet()` deprecated
  (its old grant shape matched no gate). Self-issued grants remain the participant's
  own consent, not independent authorization. ADR-004/INV-08 amended.

- **Issue #302 — registration now requires proof of possession.** `POST
  /v1/identity/participants` requires `signature`: an Ed25519 signature over
  `sails-registration-proof-of-possession:v1:<challenge>:<displayName>` for a
  challenge from the new `POST /v1/identity/register-challenge`. Knowledge of a
  public key no longer allows squatting its canonical `User` row. Verification
  precedes consumption; the exact verified challenge is consumed atomically
  (reusing #301's `atomicCompareAndConsume`); `User.publicKey @unique` remains
  the independent final barrier. SDK: `create()` signs transparently;
  `createWithWallet()` and `registerChallenge()` added; `createWithPublicKey()`
  deprecated (cannot produce a proof). React: `useSailsIdentity().createWithWallet`.

### Added
- `docs/PRODUCTION_READINESS_FIXES.md` — a complete document with 22 fixes
  organized by priority (P0/P1/P2), each with file, exact line, and
  before/after code.
- `docs/TECHNICAL_DEBT_AUDIT.md` — an audit of invisible technical debt with
  45 items organized by impact (Critical/High/Medium/Low) and area
  (maintenance, scalability, onboarding, SDK, tests, modularization).
- `.github/workflows/ci.yml` — CI/CD with typecheck, tests, and build (Node 22).
- `SECURITY.md` — security policy and vulnerability reporting.
- `CODE_OF_CONDUCT.md` — community code of conduct.
- `SUPPORT.md` — support guide and communication channels.
- `.gitignore` updated — added `graphify-out/`, `GITHUB_ORGANIZATION.md`, `*.txt`.
- `CLAUDE.md` updated with Production Readiness audit status.
- `SailsClient.proof` module (`SailsProofModule`) with `assertClaim()`,
  `submitProof()`, `issueVerificationNonce()`, `verifyProof()`, and
  `getEvidenceBundle()` — now wired onto `SailsClient` as `client.proof`
  and exported from the public API.
- `Proof` and `Verification` types exported from `@satsails/p2p-trading-sdk`'s public API.
- `useSailsProof()` React hook in `@satsails/sdk-react` — TanStack Query-backed
  wrapper for all `SailsProofModule` methods (10 tests incl. error paths).
- `useSailsIdentity`, `useSailsLiquidity`, `useSailsReputation`,
  `useSailsCapabilities` React hooks.
- `useSailsLiquidityDiscover` React hook with customizable filter params.
- Expanded `useSailsLiquidity` hook — `book` and `match` now accept custom
  parameters via `UseSailsLiquidityOptions`.
- Settlement RFC-021 gap closures: `approveRelease()`, `getReleaseApprovals()`,
  `registerArbiter()`, `getArbiterProfile()` with `ArbiterProfile`,
  `ReleaseApproval`, `ReleaseApprovalsResult` types.
- `openp2p.reconcileTrade()` — RFC-011 client-side reconciliation.
- `reputation.getScoreByPeerId()` — RFC-021 peer-based score lookup.
- Prisma migrations: `20260807_init` (schema completo) e `20260807_add_indices`
  (Dispute.arbiterId+status, User.reputationScore).
- React hook tests: `useSailsTrade` (3 tests) and `useSailsTrades` (4 tests).
- Pagination on `GET /v1/reputation/leaderboard` (limit/offset).
- Pagination on `GET /v1/openp2p/chat/:tradeId/messages` (limit/offset).
- `CLAUDE.md` — document defining Claude Code's engineering role for this project.
- `config/index.ts`: `requiredInt()` helper for numeric env var validation
  (throws instead of silently returning NaN).
- `config/index.ts`: production guard for `mockSettlement` (warns when
  `mockEscrow=false` but `mockSettlement=true`).

### Changed
- `liquidity.discover()` and backend `getAggregatedOffers()` now return
  `{ offers, sources, total, hasMore }` with proper global pagination applied
  after aggregating and sorting across all providers.
- `docs/SDK_GUIDE.md` section 2 updated with all new method signatures.
- `package.json` scripts: `db:migrate` now uses `prisma migrate deploy`;
  added `db:migrate:dev` for development.
- `docker-compose.yml`: migrate service uses `prisma migrate deploy`.
- `GET /v1/reputation/leaderboard` response: now returns
  `{ items, total, hasMore, nextOffset }` instead of a bare array.
- `GET /v1/openp2p/chat/:tradeId/messages` response: now returns
  `{ items, total, hasMore, nextOffset }` instead of a bare array.
- `identity.routes.ts`: `publicKey` now validates 64-character hex via regex.
- `trade.routes.ts`: `listTradesSchema` now has `limit` (1-100) and `offset` (>=0) bounds.
- `chat.routes.ts`: `sendMessageSchema` now has `content.max(10000)` and `msgType` as an enum.
- `settlement.routes.ts`: `createEscrowSchema.asset` now uses `z.enum(...)` instead of `z.string()`.
- `settlement.routes.ts`: `disputeSchema.evidence` now validates against a typed schema.
- `liquidity.service.ts`: removed 3 unnecessary `as any` casts (input was already typed).
- `config/index.ts`: `mockEscrow`/`mockSettlement` now case-insensitive.
- `config/index.ts`: removed duplicate `config.server` (identical to `config.app`).
- `proof.service.ts`: removed redundant `as any` on `verdict` (already typed as `'ACCEPTED' | 'REJECTED'`).
- `proof.service.ts`: replaced `as any` with `as unknown as Prisma.InputJsonValue` for JSON fields.
- `liquidity.routes.ts`: replaced `as any` with `as AssetType` in 3 places.
- `dispute.service.ts`: replaced `dispute.status as any` with `as DisputeStatus`.
- `settlement.routes.ts`: removed redundant `as any` on `body.paymentMethod` (already typed by the Zod schema).
- `routes.test.ts`: fixed 14 pre-existing reputation tests (publicKeys now valid hex, pagination limits respected, assets use a valid enum).
- `escrow.service.ts`: extracted `initiateSignatureCollection()` — eliminates ~180 lines of duplication across `initiateRelease/Refund/Split`.
- `auth.ts`: added `AuthenticatedRequest` interface — eliminates 25 `(request as any).participantId` casts across 9 route files.
- `client.ts` (SDK): extraído `requireWallet()` — elimina boilerplate repetido em 5 métodos.

### Fixed
- `trade.mock.ts` `ReputationScore` missing `total`/`tradeScore`/`volumeScore`/
  `settlementScore`/`disputeRate`/`cumulativeFeesObserved` fields caused
  TypeScript errors in dependent tests.
- `StatusBadge.tsx` missing `SPLIT` escrow status.
- `liquidity.service.ts`'s `getAggregatedOffers()` had the sort comparator
  reversed for both BUY and SELL sides — BUY offers were sorted ascending
  (lowest bid first) instead of descending (highest bid first); SELL offers
  were sorted descending (highest ask first) instead of ascending (lowest
  ask first). Corrected to standard order-book convention.
- `routes.test.ts` dispute config-error tests expected 400 (ValidationError
  from `getDisputeService()` with empty `TRUSTED_ARBITRATORS`) but got 404
  due to `.env`'s `TRUSTED_ARBITRATORS=k6-test-arbiter` setting. Fixed by
  clearing `process.env.TRUSTED_ARBITRATORS` before config import — dotenv
  does not override existing env vars.
- **CRITICAL**: `event-bus.ts` `SocialEngineeringRiskDetectedEvent.pattern`
  union tinha `| string` que colapsava todo o mapa de eventos tipados para
  `string` genérico — removido.
- `escrow.service.ts`: adicionado null check antes de chamar `provider.finalizeSplit!`.

### Security
- **`escrow.service.ts`'s `createEscrow()` had no membership check at
  all** — any authenticated participant could create an escrow against
  ANY trade, with attacker-chosen `type`/`lockedAmount`/`asset`. Since
  `Trade.escrowId` is set on the first successful call and a trade can
  only ever have one escrow, this let a stranger permanently block the
  real parties from ever settling a trade they could merely
  guess/observe the id of. Fixed: requires `participantId`, checked
  against `trade.buyerId`/`trade.sellerId`.
- **`GET /v1/openp2p/trades/:id` and `.../trades/by-intent/:intentId`
  had no auth at all** — both include the trade's full message history
  and the seller's real payment details (`Offer.paymentDetails`).
  Anyone who merely guessed or leaked a trade UUID could read a
  stranger's negotiation and payment instructions. Fixed: `requireAuth`
  + buyer/seller check, same as every other trade-detail route.

### Fixed (2026-08-08, verify-then-fix sweep of accumulated uncommitted work)
- `packages/sails-sdk/src/client.ts` had literal dead code: an orphaned
  `if (!this.wallet) {...}` block floating in the class body right
  after `signMessage()`'s closing brace, left over from an old
  `getAddresses()` implementation. Never caught because
  `packages/sails-sdk` isn't covered by the root `tsconfig`'s
  `include` — `npx tsc --noEmit -p packages/sails-sdk` is a distinct
  check the root `npm run build` doesn't run. Consolidated into
  `getWalletAddresses()` + a shared `requireWallet()` helper.
- `Dockerfile` and `docker-compose.yml` both had a UTF-8 BOM and every
  apostrophe in every comment doubled (`''` instead of `'`) — an
  encoding-roundtrip artifact. Not cosmetic: the same corruption hit
  the `HEALTHCHECK`'s embedded JS one-liner in both files, turning
  `require('http')` into `require(''http'')` — invalid syntax that
  would have made the container's own health check fail permanently in
  production. Rewrote both files clean.
- `reputation.leaderboard()` and `openp2p.getMessages()` in
  `@satsails/p2p-trading-sdk` still typed their return as a bare array
  (`ReputationScore[]`/`Message[]`) after their backend routes had
  already moved to `{items, total, hasMore, nextOffset}` pagination —
  would have shipped broken against the real response shape. Fixed
  both, added `LeaderboardEntry`/`LeaderboardResult`/`PaginatedMessages`
  types.
- `tests/useSailsCapabilities.test.tsx` and
  `tests/useSailsLiquidity.test.tsx` (sdk-react) were written against
  an imagined API shape that doesn't match the real types
  (`granteeId`/string `scope` instead of `CapabilityGrant`'s real
  `grantedTo`/`scope: string[]`/`capabilityName`; `assetSell`/
  `assetBuy`/`amountSell` instead of `Offer`'s real `asset`/`side`/
  `priceUsd`/`minAmount`/`maxAmount`). Neither ever ran under
  `packages/sdk-react`'s own `tsc` for the same "not in root tsconfig"
  reason as `client.ts` above.
- `scripts/sdk-pressure-test.ts` (a real end-to-end SDK-level load
  script) had 5 type errors that would have blocked `ts-node` from
  ever running it. Fixed; wired as `npm run loadtest:sdk`.

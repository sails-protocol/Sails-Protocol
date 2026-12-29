# SECURITY_MODEL.md
### Sails Protocol — Security Architecture & Current Controls

> Where `THREAT_MODEL.md` catalogs *what could go wrong*, this document
> describes the *trust mechanisms* that make the protocol usable between
> two strangers in the first place, and what happens when something does
> go wrong (dispute resolution). Two companion documents narrow further:
> `TRUST_BOUNDARY.md` maps *where* in the request flow each mechanism
> below sits, and `CRYPTOGRAPHIC_MODEL.md` covers the actual cryptographic
> mechanics (signature scheme, replay protection, encryption) this
> document only names in passing (e.g. "Ed25519 keypair" in §1.3).

---

## 0. Coordination, Custody, and Evaluation Boundaries

Security reviews MUST distinguish the protocol's coordination role from the
custody/signing authority of a concrete wallet or settlement rail.

- **Sails coordinates economic actions; it does not make every integrated
  wallet or provider custodially equivalent.** Wallet/adapters bridge Sails
  semantics to a wallet stack or settlement provider. In non-custodial rails,
  user signing authority remains with the participant's wallet/key material;
  the adapter coordinates construction, verification, authorization,
  evidence, and submission without turning Sails into the user's custodian.
- **SDK cryptographic code is not, by itself, evidence of server custody.**
  Client-side key generation, transaction verification, and signing helpers
  belong in a consumer-facing SDK when the participant is expected to sign
  locally. A security finding must identify which principal actually controls
  the signing key and which signatures/authorities can move funds.
- **Reference/test implementations do not define the normative custody
  model.** Evaluate each rail independently and preserve its explicit
  production-eligibility classification. In particular,
  `WDK_USDT_EVM` is a server-custodial reference implementation and
  production-ineligible under RFC-019; that fact MUST NOT be generalized to
  non-custodial rails such as participant-key multisig or to the protocol
  architecture as a whole.
- **Test fixtures are not production credentials.** Seeds, private keys, and
  deterministic material intentionally used by tests, demos, local
  rehearsals, or published vectors must be classified as such before being
  reported as credential exposure. Conversely, anything that was ever a real
  operational credential MUST be treated as compromised if committed to
  public history, regardless of whether it was later removed from HEAD.
- **Production eligibility requires evidence.** Implemented, registered,
  executable, reference-only/test-only, and production-eligible are distinct
  states. No rail inherits production eligibility merely because its adapter,
  SDK primitives, or provider implementation exists.

For audits, the minimum classification question is therefore:

> **Who holds the signing authority, which rail/provider is being evaluated,
> is the material test-only or operational, and is that exact implementation
> production-eligible?**

This boundary does not reduce supply-chain risk. Client signing code and
dependencies remain part of the adversarial surface and must be evaluated
under the security audit; the point is to assess the authority they can
actually exercise rather than infer custody from code location alone.

## 0.1 Scope note: security guarantees are rail- and implementation-specific

This document describes both architectural security goals and reference-implementation controls. A statement about one settlement rail must not be generalized to every rail, nor treated as evidence of production deployment. In particular:

- The Bitcoin multisig/PSBT flow described below and the WDK USDT EVM reference path have different signing and custody boundaries (classification in §0). Application-level two-party approval (RFC-015) is **not** on-chain multisig or independently held signing keys.
- RFC-015 is a feature-flagged application-layer maker-checker gate for ordinary release. The flag `REQUIRE_DUAL_APPROVAL_RELEASE` defaults to disabled (`src/config/index.ts`, symbol `requireDualApprovalForRelease`; `docs/rfcs/00-INDEX.md:23`), so the deployed flag state and its effectiveness require environment-specific evidence. Arbitrated release follows a distinct authority path.
- ADR-005 is an accepted/frozen requirement for ruling-generation-bound economic disposition authority. Its own implementation note describes scoped code-level controls (`economic-disposition-authority.ts`), "not independent evidence of all acceptance tests passing, universal provider recovery or production homologation". A passing isolated test or a green CI check must not be presented as production-homologated protection.
- ADR-003 (rail-scoped arbitration policy) carries the file status "Proposed for CTO Gate" (2026-09-18), while the CTO gate recorded in issue #207 states "IMPLEMENTED / FROZEN" for its first implementation (PR #214, merge `deb4537`). Both records exist and this note changes neither. It does not show that per-rail arbitration is enabled in any production environment; production eligibility per rail is a separate evidence question (issue #220).
- RFC-022 (arbiterless, decentralized reputation on a Lightning substrate) is a **Draft** open for discussion: it is neither accepted nor implemented, and `docs/rfcs/00-INDEX.md:30` records it as such. The reputation mechanisms described in this document are those of the reference implementation's OpenReputation module. Do not read this document as describing the RFC-022 model as an available feature.
- Where a provider side effect has an uncertain outcome, **UNKNOWN is not FAILED**. Retry and recovery claims must be checked against durable authorization and idempotency evidence; do not imply that uncertainty permits a fresh economic decision. For `LIGHTNING_HODL` / `SAFE_GUARD_EVM`, provider-specific UNKNOWN-outcome and restart semantics are not claimed (`docs/PROTOCOL_INVARIANTS.md:1318`).

This scope note clarifies how to read existing claims; it does not change any ADR, rail design, feature flag, or deployment status. For normative requirements consult accepted ADRs and protocol invariants; for actual coverage consult the current integrated implementation and Gatekeeper evidence.

---

## 1. Trust Without a Trusted Third Party

The central question any evaluator will ask: **why would a participant
trust an unknown counterparty in a non-custodial system?** Four concrete
mechanisms answer this — "non-custodial" alone is not a sufficient answer.

### 1.1 Non-Custodial Escrow

Funds are locked in a smart contract or multisig *before* fiat is sent.

**Normative requirement:** no single party may be able to access the funds alone; release requires bilateral or arbitrated action. This is a requirement of the protocol, not a property that every implementation demonstrates. What each rail demonstrates today:

| Rail | Demonstrated property | Limits |
| --- | --- | --- |
| Bitcoin Gen-1 (`MULTISIG`, P2WSH 2-of-3) | Any spend needs 2 of 3 signatures; buyer and seller keys are client-held. | The arbiter key may be node-held (`MULTISIG_SEED`) or held by an external signer (`MULTISIG_ARBITER_XPUB` and `MULTISIG_ARBITER_SIGNER_URL`). In external mode the node derives public keys from the xpub and requests signatures without receiving the arbiter private key. The arbiter key plus either participant's key satisfies the script. A single micro-value Bitcoin mainnet rehearsal is recorded in `docs/MAINNET_MULTISIG_PROOF.md`; it is a historical record, not a production authorization. This Gen-1 policy does not establish independent execution operators. |
| `WDK_USDT_EVM` (server-seed reference) | None: a single server-held seed can unilaterally move escrowed funds. | Production-ineligible (RFC-019). The node refuses to boot when `NODE_ENV=production`, `MOCK_ESCROW=false`, and `WDK_SEED_PHRASE` is non-empty. Production deployment eligibility is enforced separately. |
| `LIGHTNING_HODL`, `SAFE_GUARD_EVM` | Testnet implementations of the 2-of-3 model. | Not production-eligible. `LIGHTNING_HODL` is also closed to new admissions for Day 0 (`RAIL_CLOSED`) and derives its arbiter key on the node; `SAFE_GUARD_EVM` is a candidate that is not production-activated and is not homologated infrastructure (RFC-020). |
| Bitcoin Gen-2 (policy escrow, `MULTISIG_TAPROOT`) | Integrated source with scoped regtest evidence, including the separate signer and Market rehearsal paths ([#1013](https://github.com/sails-protocol/Sails-Protocol/pull/1013), [#1016](https://github.com/sails-protocol/Sails-Protocol/pull/1016)). | Not production-authorized. The Market rehearsal build is distinct from its release build; no universal wallet, operator independence, or real-funds claim follows. The historical proposed Signing Federation and RFC-024 must not be treated as the implemented policy or as evidence of MuSig2. |

See Principles 1 and 2 in Section 2 and `docs/architecture/SAILS_SIGNING_FEDERATION/README.md`. (Corrected/Implemented 2026-11-27: this subsection previously stated the requirement without the per-rail status.)

- **Multisig 2-of-3:** Buyer + Seller + Arbiter — real as of 2026-07-27
  (`multisig.provider.ts`). Buyer/seller each hold their own client-side
  key as of the same day's follow-up pass (`@satsails/p2p-trading-sdk`'s
  `generateEscrowKeypair()` + `POST /v1/settlement/escrow/:id/submit-key`)
  — the server only ever derives the arbiter's own key, the same split
  HodlHodl's real design uses. Release/refund go through a real
  client-signature-collection flow (Phase 2, same day): the server builds
  an unsigned PSBT (`POST .../initiate-release`/`initiate-refund`), each
  required party signs their own copy client-side (`@satsails/p2p-trading-sdk`'s
  `signEscrowPsbt()`) and submits it
  (`POST .../submit-transaction-signature`); once every required
  signature has arrived, the server combines and finalizes for real
  (verified end-to-end against the live server + real Postgres —
  `TODO.md` §4 has the full disclosure, including what's still deferred:
  `LIGHTNING_HODL`'s equivalent Phase 2)
- **Lightning HODL HTLC:** time-locked — real as of 2026-07-27, via Arkade
  (Ark protocol) rather than a literal LND hold-invoice
  (`lightning-hodl.provider.ts`) — plain Lightning HTLCs genuinely have no
  multi-party escrow primitive (confirmed from HodlHodl's own docs), but
  Arkade does, and HodlHodl/Lendasat both already build on it in
  production. Same client-held-keys upgrade as Multisig above, and — as
  of the same day's second follow-up pass — the same real
  client-signature-collection Phase 2 too: `@arkade-os/sdk`'s `SingleKey`
  (a raw-private-key signer, no ASP/wallet machinery needed) was verified
  to bundle cleanly for a browser target before this was built. Release/
  refund go through `POST .../initiate-release`/`initiate-refund` +
  `.../submit-transaction-signature`, same routes MULTISIG uses — the
  server never inspects the signed-payload format, so both providers
  share one generic orchestration layer (`TODO.md` §4 has the full
  disclosure, including what's still unverified: a live run against a
  real funded mutinynet VTXO, which this environment cannot originate).
  **Corrected/Implemented 2026-11-27:** the production use mentioned above
  describes the Arkade protocol, not this provider: `LIGHTNING_HODL` is
  testnet only and not production-eligible, and it is closed to new
  admissions for Day 0 (`RAIL_CLOSED`)
- **Liquid Covenant:** script-enforced — not implemented at all yet, same
  live-infrastructure blocker as Lightning above

### 1.2 Reputation (portability is an objective)

**Corrected/Implemented 2026-11-27:** the score is tied to the participant's key, not to a platform account, but it is computed and held by each node. A node-local score is not independently verifiable evidence for another operator, and cross-operator portability is an objective that is not demonstrated (`docs/CRYPTOGRAPHIC_MODEL.md`; `docs/SYSTEM_DESIGN.md` section 14.4). The `peerId` is a transport key, not an economic identity or an authority over funds.

Score tied to the Ed25519 key. The score is a single number that moves in fixed steps (`reputation.service.ts`): a positive settlement outcome adds 2, a negative one subtracts 5, a neutral one changes nothing, and a burned vouch costs the voucher 5. The API breakdown computes only `total` and `disputeRate` (disputes over total trades); `tradeScore`, `volumeScore` and `settlementScore` are returned as 0 (not tracked), and settlement speed and volume are not score components.

- **Trade ratings (1–5)** — informational feedback; `rate()` does not mutate `ReputationScore` (RFC-007).
- **Settlement outcomes** — the inputs that move the score, through `recordOutcome()` / `recordOutcomeOnce()`; the party that loses a dispute receives a negative outcome and the winner a positive one. Volume is not a score input, and BTC-equivalent volume is not independently verified.
- **Dispute history** — reported as `disputeRate`, a risk signal, not automatic proof of bad faith; its only effect on the score is through the dispute outcome above. `disputeRate` is a ratio of counters (a disputed and refunded trade adds to the disputes and not to the completions, which count only a release or split), so it can exceed 1 and reads 0 when every trade was disputed and refunded. **Added 2026-12-20:** `disputedTrades` / `disputeBase` / `disputeRateByTrade` count each trade once (base = trades completed or disputed; a dispute over a deposit recorded after the trade was cancelled is not counted), so the rate stays between 0 and 1; they expose counts only, never a trade, escrow or dispute id.

### 1.3 Verifiable Identity

Canonical participant registration requires Ed25519 proof of possession
(Issue #302), not merely knowledge of a public key. The registration
challenge uses a separate Redis namespace and signed-message domain from
login, binds the submitted `displayName`, and is atomically consumed only
after successful signature verification. `IdentityService.register()`
rejects an existing public-key value and handles database uniqueness
conflicts independently of challenge consumption. These are separate
Redis and database steps, not one atomic registration transaction.
Proof of possession establishes key control, not real-world identity,
unique human identity, or protection against a compromised key. No email
or phone number is required at the base level; the following verification
tiers are policy concepts, not evidence of enforced higher trust limits.

- **Level 0:** keypair only
- **Level 1:** phone verified
- **Level 2:** optional documents + on-chain history

### 1.4 Trade Limits by Trust

The following tiers describe a **proposed trust-limit policy**, not verified
protocol-wide enforcement. Applications and settlement providers must
separately demonstrate actual limits, scoring inputs, and bypass resistance;
reputation alone does not establish a safe trade size.

| Illustrative reputation tier | Proposed maximum trade size |
|---|---|
| New peer (score 0-20) | 0.001 BTC |
| Score 21-50 | 0.01 BTC |
| Score 51-89 | 0.05 BTC |
| Score 90+ (verified) | No limit in this illustrative policy; not a production safety guarantee |

---

**Reading the custody boundary (rail-specific explanatory view):**

```mermaid
flowchart TD
    A["Bitcoin Gen-1 buyer and seller keys"] --> C["P2WSH 2-of-3 spending policy"]
    B["Arbiter key: node-held or external signer"] --> C
    J["External signer mode: node uses arbiter xpub"] -.-> B
    C --> D["Two valid signatures required"]
    E["WDK server-held seed"] --> F["Unilateral movement capability"]
    F --> G["Production-ineligible reference"]
    H["Gen-2 policy escrow"] -.-> I["Integrated source; scoped regtest evidence; no production authorization"]
```

The threshold does not establish independent arbiter custody, production homologation or equivalent protection on every rail.

## 2. Six Security Principles

1. **Non-Custodial by Design (normative)** — the protocol must not custody user funds. This is a design requirement, **not a blanket claim about every implementation**: the server-seed `WDK_USDT_EVM` reference provider has a treasury and can unilaterally move escrow funds; it is production-ineligible (RFC-019). Bitcoin Gen-1 uses P2WSH 2-of-3, but its arbiter key may be node-held or externally held; the Gen-1 configuration does not demonstrate independent operator custody. Gen-2 has a separate rail-specific boundary in §1.1; see principle 2 and the [Gen-2 integration guide](SDK_GEN2_INTEGRATION.md).
2. **Participant Authorization (normative)** — fund-moving actions must follow the selected rail's participant-signature and spending policy; a server must not possess unilateral escrow authority. This is **not** an implementation guarantee: the server-seed EVM reference violates it (RFC-019), and Bitcoin Gen-1 requires separate analysis of its 2-of-3 signer roles. See the gap and rail-specific boundaries below.

   **Real-implementation gap found 2026-07-19** (a CTO-directed fidelity
   audit comparing this principle against the actual code, not just its
   design): the server-seed EVM reference `SettlementProvider` —
   `WdkSettlementProvider` (`wdk-settlement.provider.ts`) — does not
   satisfy either principle 1 or 2 as written. It derives every escrow's
   signing key from **one server-held seed phrase**
   (`config.wdk.seedPhrase`, env var `WDK_SEED_PHRASE`) that also
   controls a treasury account — the file's own header comment states
   this plainly: "single-seed, two-hop escrow, not a trustless multisig
   ... the same key that can lock funds can also move them anywhere."
   `releaseFunds()` needs no user-supplied signature or credential at
   all; the server signs unilaterally. This is a genuine violation of
   `PROTOCOL_INVARIANTS.md`'s Constitutional Invariant 2 ("The Protocol
   Never Custodies Assets") **in this server-seed EVM reference settlement path** — not a documentation phrasing issue, a real
   custody gap. It is explicitly disclosed at the code level (not
   hidden), is testnet-only, and **RFC-019**
   (`rfcs/RFC-019-settlement-custody-reference-vs-normative.md`) is the
   accepted, registered migration plan — see `CRYPTOGRAPHIC_MODEL.md`
   §5 for the full technical detail. **RFC-020**
   (`rfcs/RFC-020-non-custodial-evm-settlement.md`, RFC-019's Phase 2)
   registers real engineering progress toward the fix — a Safe
   Transaction Guard + ERC-4337 escrow with a KMS-backed co-signer,
   specified and tested but not deployed or wired into
   `WdkSettlementProvider`'s actual release path — see that RFC's
   Threat Matrix (§6) for the full risk breakdown. The `MOCK` `SettlementProvider`, the separately assessed Bitcoin Gen-1 rail, and the protocol's own design
   (multisig 2-of-3, per §1.1 above) are unaffected — this is specific
   to `WDK_USDT_EVM`'s current implementation, not a design flaw.
3. **Escrow Isolation** — escrow logic is architecturally separate from the
   application layer (see the layer-violation fix documented in
   `ARCHITECTURE.md`). This separation is a software-design boundary, not a
   universal cryptographic guarantee that compromising reference-implementation
   infrastructure cannot expose escrowed funds: that depends on each rail's
   implemented custody and signing model (§0). In particular, compromise of the
   `WDK_USDT_EVM` reference path's signing seed or of the infrastructure that
   controls it can expose escrowed funds (principle 2 above). Do not infer
   production eligibility from this principle.
4. **Distributed transport does not imply distributed economic truth** — HyperDHT/Secretstream provide distributed/E2E transport properties, but current economic state is still materially node-local in the Reference Implementation. Day-0 multi-operator/shared-market resilience is an explicit open completion gate under ADR-001 / #105. Do not claim "no single server holds critical state" until that evidence exists.
5. **AI-Assisted Risk Detection (bounded implementation)** — the configuration-gated RFC-017 social-engineering detector evaluates nonempty text-bearing chat events with recent context and trade/escrow status, producing advisory risk signals. Broader account-volume, PIX-key and coordinated-rating fraud detection is not established by that implementation. RFC-023 negotiation does not confer autonomous settlement authority.
6. **Open & Auditable** — the protocol spec and implementation are reviewable. Protocol invariants define intended security semantics, but each implementation/integration must still prove that it preserves them. Integrators do not inherit implementation-level security merely by adopting the protocol.

---

## 3. Dispute Resolution Layer

Even without custody, disputes are inevitable in any real market. The
protocol defines a resolution layer — not custodial arbitration, but
verifiable, evidence-based mechanisms. In Gen-1 the arbiter key may be
node-held or held by an external arbiter signer. Gen-2 policy escrow
separates a designated ruling from rail-specific execution signatures;
an execution signer does not vote on the merits. The integrated
reference flow has scoped regtest evidence, not a production activation
or demonstration of an independent operator network. See
[Gen-2 integration guide](SDK_GEN2_INTEGRATION.md) and §1.1.
The scenarios below retain the historical Gen-1/reference context unless
a rail is explicitly identified; they do not set current dispute deadlines.

Residual risks (arbiter unavailability, recovery, key compromise): see #237 and the Delivery A residuals in `docs/architecture/SAILS_SIGNING_FEDERATION/`; no guarantee is claimed.

### Scenario A: Payment sent, asset not released

Buyer may submit payment evidence through the applicable trade channel.
Any configured QVAC assessment is advisory and does not verify receipt of
fiat or authorize settlement. Deadlines and escalation must be read from
the applicable signed terms and rail policy; this historical scenario
does not set a current fixed deadline. Gen-1 multisig requires the
applicable signatures for arbitrated release.

### Scenario B: Asset locked, payment not received

Seller provides no evidence of non-payment beyond the timeout. The
escrow's administrative expiry deadline passes → an enabled sweeper attempts
the seller refund through the normal authorization path. This is not a
guaranteed on-chain refund: the feature is disabled by default, and Bitcoin
Gen-1 still needs the required signatures or dispute resolution. Any
reputation consequence depends on the separately implemented event path.

**Terminology note, Missão 11 Fase 9.1 §9 (2026-08-24):** "Timelock" in
this document (and this codebase's `timelockHours`/`DEFAULT_TIMELOCK_HOURS`
naming) means an **administrative protocol deadline** —
`Escrow.expiresAt`, a plain server wall-clock value
(`lockedAt + timelockHours`) checked by application logic. It has no
Bitcoin-native (CLTV/CSV) counterpart in `MultisigProvider`'s actual
P2WSH script for Gen-1 — the script itself enforces nothing about time at
all. Expiry never grants the server, or anyone, unilateral spending
authority: the automatic refund below still routes through
`sweepExpiredEscrows()` → the same `refundFunds()` path a manual refund
uses, `triggeredBy` always the trade's own seller (never a fabricated
"system" actor), and for MULTISIG specifically still requires the normal
cooperative buyer+seller signature pair — an expired timelock with no
cooperative resolution can *only* be recovered via a dispute (arbiter
co-signature), never unilaterally by the server. Retrofitting a real
on-chain CLTV/CSV timelock into Gen-1 is explicitly out of scope for this
phase. RFC-024 is historical candidate design material, not proof of the
implemented Gen-2 policy; this note exists so no reader mistakes
"timelock" here for
cryptographic, on-chain enforcement.

**Corrected/Implemented 2026-08-24 — the paragraph below was stale.**
This section previously said "the automatic part of this scenario is not
implemented... no proactive sweeper exists," which was accurate when
written (2026-07-19) but has since been closed: `escrow.service.ts`'s
`sweepExpiredEscrows()` is real, queries every `Escrow` still
`FUNDS_LOCKED` past its own `expiresAt`, and calls the existing
`refundFunds()` for each (per-escrow try/catch, one failure doesn't block
the rest) — wired into `app.ts`'s `startServer()` as a `setInterval`
(`config.trade.timelockSweepIntervalMs`, default 5 min), gated behind
`config.features.escrowTimelockSweeper`
(`ESCROW_TIMELOCK_SWEEPER`, default `false`). See `BACKLOG.md`'s "Escrow
timelock proactive sweeper" row (closed 2026-08-01) for the full detail
and test coverage. The scenario described above is now real when that
flag is enabled, not aspirational.

### Scenario C: Disputed payment proof

A **Trusted Arbitrator** — assigned via `ArbitrationProvider`, registered
per application (never a protocol-native role, per RFC-007 D4 and
`PROTOCOL_SPECIFICATION.md` §1.9's own explicit reasoning: this
deliberately avoids implying the protocol itself governs or controls
arbitration outcomes) — reviews the evidence in the chat history. Their
decision is recorded as the `Dispute` primitive's `ruling` and may
initiate a settlement request; the ruling alone is **not** a Bitcoin
signature or authorization to spend. Gen-1 P2WSH still requires the
applicable 2-of-3 signatures, and neither implemented arbiter signer mode establishes an
independent Signing Federation. **Corrected 2026-07-19 (consolidation audit):**
this scenario previously described a permissionless "community volunteer
holding a reputation bond, fee drawn from bonded collateral" model — an
earlier vision that RFC-007 D4 replaced with the application-registered
Trusted Arbitrator model actually implemented
(`open-settlement/arbitration-provider.ts`'s `TrustedArbitratorProvider`,
`API_REFERENCE.md`'s `TRUSTED_ARBITRATORS` config). At the date of that correction, no bonding/collateral
mechanism existed in code. The arbiter's `ReputationScore` was described
as an accountability incentive, not a guaranteed automatic penalty (`THREAT_MODEL.md`'s "Malicious Arbiter Collusion"
entry) — reputation-as-bond, not collateral-as-bond.

**Corrected 2026-07-29 (RFC-021 implementation):** the "earlier vision"
the 2026-07-19 correction above describes as unbuilt is now real, not
speculative — `docs/rfcs/RFC-021-market-based-arbitration-and-payment-trust.md`
is the deliberate, documented revival of exactly that permissionless
model, built because the original blocker ("no bonding/collateral
mechanism exists in code") no longer applies. `MarketArbitrationProvider`
(`open-settlement/market-arbitration.provider.ts`) implements real
collateral-and-reputation-weighted registration (`register()`), eligibility
(`eligibleFor()`), first-instance selection (`assign()`), a
reputation-weighted appeal panel that grows per round (`assignAppealPanel()`),
and a slashing implementation on an overturned ruling (`slash()` — records forfeiture of
`SLASH_COLLATERAL_FRACTION` of posted collateral plus a reputation
penalty, `docs/DATABASE.md`'s `ArbiterProfile` model). `TrustedArbitratorProvider`
is **not deleted** — a deployment chooses between the two via
`config.settlement.arbitrationMode` (`'trusted-list'` default,
`'market'` opt-in), the same "off by default, explicit env var" pattern
`MOCK_ESCROW`/`REQUIRE_DUAL_APPROVAL_RELEASE` already use. The residual
risk this doesn't close — capital-based Sybil attacks on the market
model itself, no closed-form solution — is disclosed in RFC-021's own
"Known Risks — Mitigated, Not Solved" section, not implied fixed by this
correction.

**Day-0 boundary — reconciliation of the 2026-10-26 note:** the historical trusted-list direction does not homologate operator-curated arbitration or either arbiter signing mode. Market-mode implementation does not establish production eligibility or economically backed collateral (RFC-021, ADR-003, historical Issue #255). Current Bitcoin MULTISIG does not promise appeal or liveness (BACKLOG, CTO 104; Issue #121). The 0.40% protocol fee is a Day-0 launch requirement, not an active charge today. Historical arbitration-reserve and remuneration proposals do not authorize distribution or extra user charges. Treasury revenue and user escrow are distinct; treasury authority does not confer escrow signing or adjudication authority. Applicable technical, security and legal gates remain open.

**Evidence and execution are separate (explanatory view of disputed settlement):**

```mermaid
flowchart TD
    A["Participant evidence"] --> B["Assigned arbitration authority"]
    C["Optional advisory risk signal"] -.-> B
    B --> D["Authorized disposition"]
    D --> E["Applicable destination and execution guards"]
    E --> F["Rail-specific signatures and execution"]
    F --> G["Execution evidence and reconciliation"]
```

An advisory signal is neither proof of payment nor a ruling. The ruling alone is not a spending signature; recovery and finality remain rail-specific. This view does not assert universal Core-authoritative Outcome binding.

### Resolution Principles

- QVAC provides bounded advisory analysis in the configured runtime. This does not demonstrate participant-device-only processing, operator-blind confidentiality, payment-proof verification or autonomous adjudication.
- Bitcoin Gen-1 P2WSH 2-of-3 prevents spending with a single key, but any two authorized signers can spend; the arbiter key may be node-held or held by an external signer. This is not an EVM guarantee or proof of independent federation.
- Reputation penalties depend on the implemented outcome/event and appeal
  paths; a disputed or allegedly bad-faith claim alone is not proof that a
  penalty was applied.
- A Trusted Arbitrator's reputation is a proposed accountability incentive,
  not proof that every unfair ruling is detected, published, or penalized.
  RFC-021's market/slashing implementation is opt-in and its RFC remains
  Proposed; neither model establishes an independent signing quorum.
- Protocol-expiry processing can attempt refunds when the opt-in
  `ESCROW_TIMELOCK_SWEEPER` is enabled (`sweepExpiredEscrows()`, implemented
  since 2026-08-01). It does not bypass rail-specific signing requirements
  or guarantee recovery after signer unavailability. This is an
  administrative deadline, not a Bitcoin-native on-chain timelock; see
  Scenario B and `BACKLOG.md`'s "Escrow timelock proactive sweeper" row.
- Dispute history and reputation information depend on the implemented
  read, authorization and publication paths; universal network visibility
  is not established.

---

## 4. Privacy by Design

Privacy is architecture, not policy — a deliberate constraint on what data
the protocol collects, not a promise about how collected data is handled.

1. **Data Minimization** — protocol semantics should require only the data necessary for coordination. Reference applications/providers may handle additional identity, payment, network or compliance data; those product/provider obligations must not be misrepresented as protocol-global storage.
2. **Direct P2P communication target / current transport** — Pears/Secretstream provides E2E P2P transport capability, but deployment/runtime paths must be evaluated individually. Do not infer from the transport primitive that no Sails runtime can ever observe metadata or participate in connection/session coordination.
3. **No Mandatory Identity** — a keypair is sufficient to participate.
   Phone/document verification is optional, only needed for higher trust
   limits.
4. **Local AI Intelligence** — the current QVAC integration can process data in the configured node runtime; local inference is not equivalent to processing exclusively on the participant's device. Device-only intelligence and broader privacy guarantees remain objectives, not demonstrated properties.
5. **User / operator data boundaries** — current Reference Implementation trade/economic history is materially persisted in node/runtime storage, not solely on the user's device. Reputation is tied to economic participant identity and its provenance; external applications/providers may also associate real-world identity under their own policies.
6. **Permissionless Participation** — no account creation, email, or KYC
   required at the protocol level. Applications built on the protocol may
   add their own requirements, but the protocol itself stays open.
7. **Verifiability Does Not Require Identity Disclosure** — a public,
   hash-gated read exists to let a counterparty verify a *property* (has
   this payment rail been used before, is it signed, what trade limit does
   it carry), never to let anyone resolve *which platform identity* stands
   behind that property. Public-by-hash is a deliberate design choice
   (Bisq's own account-age-witness precedent — a hash both sides can check
   without either seeing the other's real account data) and is not itself
   a privacy leak; treating "someone knows the hash" as authorization to
   see participant identities *is* a leak. Every public projection in this
   protocol is scoped to exactly the fields a caller needs to verify the
   claim, never the raw underlying row. Case study, closed Missão 11 Fase
   9.3.1: `GET /v1/settlement/payment-accounts/:accountHash` (RFC-021 D5)
   stayed intentionally unauthenticated — matching its own documented
   contract (`docs/API_STABLE.md`, "no session required") — but its
   response was narrowed from the raw `PaymentAccount` row to
   `PublicPaymentAccountView` (`payment-account.service.ts`), removing
   `ownerId`/`signedBy` (platform User ids), the internal `id`, and
   operator bookkeeping (`moduleId`/`protocolVersion`/`updatedAt`).
   `accountHash`/`paymentMethod`/`signed`/`signedAt`/`firstUsedAt`/
   `completedTrades`/`chargebacks`/`tradeLimit` all remained — each is
   either the literal subject of the age-witness verification or lets an
   independent client recompute the server's own trade-limit formula
   (its constants are public SDK exports) without ever learning who owns
   or attested the account. The corresponding SDK type is
   `PublicPaymentAccount`, distinct from the full `PaymentAccount` row
   `register()`/`sign()` return to their own authenticated, self-
   referential caller (the owner registering their own account; the
   signer attesting one) — a full row is never a privacy leak when the
   only recipient is the person it's already about.

   Second case study, closed Missão 11 Fase 9.3.4, same sweep: `GET
   /v1/settlement/payout-addresses/:participantId/:asset` had the
   identical bug (raw `PayoutAddress` row, including `id`/
   `moduleId`/`protocolVersion`/`createdAt`/`updatedAt`) — fixed the
   same way (`PublicPayoutAddressView`/`PublicPayoutAddress`, keeping
   only `participantId`/`asset`/`address`, the committed payout
   destination itself). The SAME sweep independently re-checked `GET
   /v1/settlement/arbitration/profile/:participantId` and found it
   already conformant — it has returned a real, purpose-built
   projection (`ArbiterCandidate`) since before this rule was written,
   never the raw row.

   Third case study, closed Missão 11 Fase 9.3.5: `GET /v1/identity/
   participants/:id` (a public, unauthenticated lookup of ANY
   participant — needed so a counterparty can verify a signature or
   open a P2P connection) had the same bug, plus a distinct one:
   reputation stats (`reputationScore`/`totalTrades`/`disputeCount`/
   `totalVolumeBtc`) were also returned, even though three of the four
   already have their own dedicated, canonical, already-public surface
   (`GET /v1/reputation/:participantId`) — duplicating them on an
   identity-lookup route is scope creep, not a privacy decision.
   `totalVolumeBtc` turned out to have no equivalent public surface at
   all (`ReputationScore` carries `cumulativeFeesObserved`, a fee
   total, not a BTC-volume figure) — disclosed rather than assumed
   covered, the same discipline this section's own prior case study
   established. Fixed via `getPublicView()`/`PublicParticipantIdentity`
   (`identity.service.ts`), keeping only `id`/`publicKey`/`displayName`/
   `peerId`/`verified` — each is either the literal subject of the
   lookup or required to verify a signature/open a connection.
   `GET /v1/identity/me` (authenticated, self-referential) is
   unaffected — it correctly stays the full row, same exception this
   section's opening paragraph already carves out. The SDK's
   `identity.get()` narrowed from `Participant` to `PublicParticipant`
   accordingly; the one real internal consumer
   (`packages/sails-ui`'s Trade page) now sources reputation stats from
   `reputation.get()` — its actual canonical home — instead.

   Fourth case study, closed Missão 11 Fase 9.6: `POST /v1/settlement/
   payment-accounts` and `POST /v1/settlement/payment-accounts/:accountHash/sign`
   had the identical bug on the WRITE side of the payment-account
   surface, un-swept by the Fase 9.3.1 pass that closed the sibling GET
   route — `getOrCreate()`/`signPaymentAccount()`'s raw row (`ownerId`/
   `signedBy` included) was echoed verbatim whenever the caller wasn't
   the account's owner (an arbiter/peer attesting someone else's
   account via `/sign`; any authenticated caller who supplied a
   counterparty's real `accountHash` via the POST create route — RFC-021
   D5's own design already requires knowing the correct hash to
   register/attest an account, so this wasn't a public/anonymous leak,
   but an authenticated one). Found while investigating an independent
   red-team's (Kimi K3 R2) unrelated "hash collision" claim — refuted
   (SHA-256 collision is not what a shared `accountHash` requires, and
   `getOrCreate()` never mutates `ownerId`) — but tracing the claim
   surfaced this real, different, adjacent gap. Fixed via
   `PaymentAccountService.toPublicView()`, applied on both POST routes
   whenever `account.ownerId !== caller`; a self-referential response
   (new registration, or an owner re-submitting their own hash) stays
   full, unchanged.

   See `docs/PROTOCOL_INVARIANTS.md`'s `INV-OP-10` entry for the
   complete field-by-field accounting of all four surfaces.

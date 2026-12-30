# THREAT_MODEL.md
### Sails Protocol — Threat Model & Residual Risk Registry

> Protocol invariants define security properties that conformant implementations must preserve, but threat mitigations are only real where the relevant implementation/deployment has evidence. Integrators do **not** automatically inherit every mitigation in this document merely by using Sails.
> `TRUST_BOUNDARY.md` complements this catalog with the structural
> question it doesn't answer directly: at each hop in a real request
> flow, who is on the other side, and what can they lie about regardless
> of which threat below is or isn't in play.

---

## Reading the model after Gen-2 integration (2026-12-29)

Threat classifications and historical evidence are preserved. A control
belongs to the exact rail, implementation, configuration and evidence
that support it. Gen-2 policy escrow source and reference UI/signer are
integrated with scoped regtest evidence ([#1013](https://github.com/sails-protocol/Sails-Protocol/pull/1013),
[#1016](https://github.com/sails-protocol/Sails-Protocol/pull/1016));
see [Security Model §1.1](SECURITY_MODEL.md#11-non-custodial-escrow).
This does not make the release build, independent operators, external
wallets, or real-value use homologated. The historical federation design
is not a substitute for the implemented policy.

Evaluate end-to-end trust boundaries: authentication is not economic
authorization; an interface, wallet adapter, signer, third-party
service or agent cannot inherit authority from an adjacent component.
Assess integrity of the build/distribution and the actual presented
asset, network, destination and amount, recovery, uncertain outcomes,
scope isolation, privacy and incident response in each supported
configuration. Do not infer financial finality from interface state,
a reputation score or a green workflow. Use [SECURITY.md](../SECURITY.md)
for private disclosure of suspected vulnerabilities; do not publish
exploitable reproduction or user data in the catalog.

## 1. Threat Catalog

| Threat | Severity | Mitigation |
|---|---|---|
| **Fake Liquidity** | High | Offer-history scoring and trust-tier limits are proposed controls; do not infer universal enforcement or genuine liquidity from a score. See `SECURITY_MODEL.md` §1.4. |
| **Sybil Attack** | High | Volume-linked reputation and trade limits are intended to raise attack cost, but do not prove that volume is independent or economically genuine. Colluding identities may generate circular trades; resistance to capital-funded Sybil activity remains a residual risk (RFC-021). |
| **PIX / Fiat Proof Fraud** | High | Counterparty assessment and dispute resolution remain necessary. Config-gated advisory evidence assessment does not establish authentic fiat payment or automatic repeat-receipt detection. |
| **Chat Phishing** | Medium | RFC-017 implements bounded, configuration-gated social-engineering analysis of text-bearing chat events and context. A risk warning is advisory, not proof of phishing or automatic blocking. Comprehensive URL scanning is not established. |
| **Reputation Manipulation** | Medium | The database constraint (`@@unique([tradeId, raterId])`) limits duplicate ratings by the same rater for a trade; it does not prevent coordinated distinct identities or circular trades. QVAC-based detection of rating rings (IP/timing/circular patterns) is future work, not an active control. |
| **Escrow Exploit** | High | Escrow isolation is an architectural requirement, not a universal implementation guarantee. Bitcoin Gen-1 P2WSH 2-of-3 requires two valid signatures; the arbiter key (node-held or held by an external signer) cannot spend alone. The `WDK_USDT_EVM` server-seed reference permits unilateral server-controlled movement and is production-ineligible. See `SECURITY_MODEL.md` §§0.1, 1.1 and 2 for rail-specific boundaries. Third-party security audit required before mainnet (see `ROADMAP.md`). |
| **API Abuse / DDoS** | Low | Rate limiting per IP is real (`@fastify/rate-limit`, resolved 2026-07-18 — see §4 below for the exact config and its still-open gaps). Per-keypair/API-key limiting and "API keys carrying their own reputation score" remain design intentions, not built. Sandbox environment kept separate from production. |
| **Custody Creep** | High | Normative target: Sails economic coordination must remain non-custodial. Reference/provider implementations are independently classified and may violate or only partially satisfy that target until remediated; RFC-019/RFC-020 and production-eligibility gates own those distinctions. Interface conformance alone does not prove non-custody. |
| **Malicious Arbiter Collusion** *(v7.4 — CTO review finding; updated 2026-07-29, RFC-021)* | High | An arbiter colluding with one counterparty to rule unfairly. Under `ARBITRATION_MODE=trusted-list` (default), arbiter reputation is an accountability incentive (`SECURITY_MODEL.md` §3), not a guaranteed automatic penalty: detection, attribution, publication, and score mutation depend on their respective implemented paths. Under `ARBITRATION_MODE=market` (`docs/rfcs/RFC-021-market-based-arbitration-and-payment-trust.md`), the mitigation is real, not just reputational: an appealed-and-overturned ruling can invoke `MarketArbitrationProvider.slash()` in the opt-in implementation — a collateral forfeit plus a reputation penalty, subject to the configured execution path, and the appeal panel that overturns the ruling is drawn weighted 70% toward reputation (not stake), so the same deep-capital arbiter who won first-instance selection doesn't also dominate the panel judging them. **Honestly disclosed residual risk, not closed by either mode:** capital-based Sybil collusion (an attacker funding both a colluding arbiter and the counterparty) has no closed-form solution here — RFC-021's own "Known Risks — Mitigated, Not Solved" section states this explicitly; slashing raises the real cost of collusion, it does not make it impossible. **A sharper variant — self-dealing, not collusion — found and closed 2026-08-15 (Missão 04 hardening):** under `market` mode, neither `assign()` nor `assignAppealPanel()` excluded the disputed trade's own buyer/seller from the eligible arbiter pool, so a trade party who registered enough collateral had a real chance of being assigned to arbitrate their own dispute — no collusion needed, since the arbiter and the interested party were the same identity. Fixed at the source (`eligibleFor()`'s new `excludeParticipantIds`); see RFC-021 D2's own dated note for the full writeup. Market mode is opt-in; actual historical deployment exposure is not established by the default configuration. |
| **Fabricated Dispute Evidence** *(v7.4, updated 2026-08-02 — RFC-021 D8)* | Medium | A party submits falsified `Proof` (`PROTOCOL_SPECIFICATION.md` §1.8) to win a dispute. Mitigated by requiring `Proof.verifiedBy` from an independent party where possible, and — no longer purely future — by real, config-gated QVAC evidence analysis (`assessDisputeEvidence()`, off by default, `QVAC_AUTO_RESOLUTION_ENABLED`). This does not stop fabrication itself: a low-confidence or `INCONCLUSIVE` read from QVAC changes nothing (the dispute falls straight through to its assigned human arbiter, exactly today's behavior), and QVAC's recommendation is advisory only: it never executes a settlement, either trade party can contest it within a window, and an uncontested recommendation expires back to human review, where a signed arbiter decision is still required (updated 2026-11-27; see the supersession note in RFC-021 D8). QVAC being fooled by a convincing fabrication is a real, undiscovered-until-contested residual risk, not eliminated by this mitigation — see RFC-021's own "Known Risks" §D8 entries. |
| **Arbitration Griefing** *(v7.4)* | Low | A party opens disputes in bad faith purely to delay settlement. The `Dispute.openedBy` field supports attribution and dispute-rate analysis (`PROTOCOL_SPECIFICATION.md` §1.6), but does not by itself prove bad faith or guarantee a reputation penalty; outcome/event processing must be verified separately. |

---

## 2. Lessons From Bisq (why this threat model exists in this shape)

A comparable non-custodial P2P protocol (Bisq) suffered security incidents
that were **not** failures of Bitcoin itself — they were failures of
protocol and application architecture: absent custody controls, isolated
escrow logic, weak multisig enforcement, and reputation systems vulnerable
to Sybil attacks.

Sails Protocol's threat model was designed learning directly from those
failure modes:

- **Non-custodial protocol target** — removes a major attack surface when correctly implemented, but custody properties must be verified per settlement provider/reference implementation; they are not guaranteed by prose or interface shape alone
- **Escrow isolation as an architectural goal** — module separation reduces coupling, but compromise impact depends on the concrete provider/custody model; architectural separation alone is not proof that funds cannot be exposed
- **Multi-party authorization where the selected rail/provider actually implements it** — do not generalize MULTISIG semantics to WDK/EVM or other rails without rail-specific evidence
- **QVAC-assisted fraud detection is a local-first design goal**, not a generally active protection: most detectors remain future work; the dispute-evidence assessment is implemented but opt-in and advisory only (see §4).
- **Volume-linked reputation and trust limits** may raise Sybil attack cost,
  but do not establish verified economic independence or eliminate circular
  trading and capital-funded collusion (RFC-021).

---

## 3. Threat Severity Definitions

- **High** — could result in loss of user funds, systemic trust failure, or
  regulatory exposure. Must be mitigated before any mainnet/production
  deployment with real value at stake.
- **Medium** — degrades trust or user experience but does not directly risk
  fund loss. Should be mitigated before wide public adoption.
- **Low** — operational/availability concern. Should be addressed but does
  not block early-stage deployment.

---

## 4. What Is NOT Yet Mitigated (be honest about current gaps)

### Network topology and resource safety (ADR-001 §26.4–26.5)

The inspected reference branch configures an HTTP rate limiter and a
WebSocket `maxPayload` of 1 MiB (`app.ts`). Chat `SEND_MESSAGE` has a
process-local participant budget; selected HTTP routes also use a
Redis-backed limiter. These controls do not establish a common ingress
budget across transports. The inspected `/ws/relay` handler dispatches
post-upgrade frames without a route-level message/byte budget, and the
Pears message handler does not establish equivalent application-level
peer-count, ingress or backpressure bounds. This is a scoped source
observation, not an assertion about every dependency or deployment.

Handshake identity checks and signed-offer verification constrain
identity claims and content authenticity, not peer diversity, selective
forwarding, eclipse resistance or resource consumption by valid signed
facts. Local reconnect reconciliation does not demonstrate recovery of
an independent operator's market view. ADR-001 requires adversarial
topology evidence, alternate honest paths and explicit gossip resource
bounds; formal Sybil resistance remains separately tracked. Do not
interpret these reference controls as network-wide availability or
production readiness evidence (Issue #105).

### Historical findings and scoped mitigations

- ~~No rate limiting exists in the current code fragment~~ **Resolved**
  *(2026-07-18)* — `@fastify/rate-limit` is real, registered globally
  (`config.rateLimit.max`/`timeWindow`, default 100/minute per IP) with a
  tighter, independently-tracked override on `/v1/identity/challenge` and
  `/v1/identity/authenticate` (`config.rateLimit.authMax`/`authTimeWindow`,
  default 10/minute per IP each — RT-002's own "this is the field that
  matters most" note), verified in `tests/rateLimit.test.ts`. Not pooled
  across the two auth routes into one shared budget — a deliberate
  simplification (`app.ts`'s own comment), not an oversight. Still open:
  no per-API-key tier (only per-IP), and a deployment behind a reverse
  proxy needs Fastify's `trustProxy` option configured separately for
  `request.ip` to reflect the real client.
- ~~No rate limiting on WebSocket `SEND_MESSAGE` after the handshake~~
  **Resolved** *(2026-08-15)* — `@fastify/rate-limit` above only fires on
  the HTTP request/response lifecycle; a WS upgrade is one HTTP request,
  then every later frame never touches it again, so a connected client
  could flood `chat.routes.ts`'s `SEND_MESSAGE` (a Postgres write + event
  emission per call) with no ceiling. Closed with a small in-memory,
  per-participant fixed-window counter (`ws-message-rate-limiter.ts`,
  `config.rateLimit.wsMessageMax`/`wsMessageWindowMs`, default 20/10s),
  keyed by participant rather than socket or trade so opening multiple
  connections doesn't multiply the budget. Same single-instance,
  deliberate-simplification precedent as the HTTP tiers above — real
  improvement over no ceiling, not a distributed solution.
- ~~The Intent API (`POST /api/v1/intents`, `DELETE /api/v1/intents/:id`)
  had no authentication at all~~ **Resolved** *(2026-07-18)* — found
  during a general gap audit (not a report from an external party):
  `participantId` was accepted directly from the request body with zero
  proof of ownership, the exact RT-002 vulnerability
  `common/middleware/auth.ts`'s own doc comment specifically warns
  against ("a route that reads `req.body.userId` directly instead of
  `req.participantId` set by this middleware is exactly the RT-002
  vulnerability again") — reintroduced in this one route, which predates
  the auth middleware and was never retrofitted. Both routes now require
  `requireAuth`; `participantId` is derived from the session only.
  `intentEngine.cancel()` also had no ownership check at all — any caller
  could cancel any Intent by id — now requires and verifies
  `cancelledBy` matches the Intent's own `participantId`. `@satsails/p2p-trading-sdk`'s
  `createIntent()`/`cancelIntent()` updated to send real auth headers;
  `participantId` dropped as a caller-supplied argument entirely (closing
  a previously-noted `SDK_GUIDE.md` deviation as a side effect — the SDK
  now matches its documented one-argument-plus-payload shape). Verified
  in `tests/routes.test.ts`'s new "Intent API" block and
  `packages/sails-sdk/tests/client.test.ts`.
- ~~No escrow mutation verified the caller was actually a party to the
  trade~~ **Resolved** *(2026-07-18)* — same audit, a deeper instance of
  the same class of bug: `escrow.service.ts`'s `lockFunds()`/
  `markPaymentSent()`/`releaseFunds()`/`refundFunds()`/`openDispute()`
  all trusted `triggeredBy` at face value with no check it was the
  trade's actual buyer/seller (or, for release/refund, the dispute's
  assigned arbiter) — any authenticated participant on the platform could
  lock, confirm, release, refund, or dispute *any other trade's* escrow
  via `settlement.routes.ts`'s direct routes. `dispute.service.ts`'s own
  `raiseDispute()`/`resolveDispute()` already validated their own callers
  correctly and were not the gap; the lower-level `EscrowService` methods
  they call into (and that other routes call into directly) were. Fixed
  with real ownership checks in every method, verified in the new
  `tests/escrowReleaseControls.test.ts` "ownership/IDOR checks" block (11
  new tests covering all five methods, including that a dispute arbiter
  is still correctly authorized to release/refund).
- ~~`POST /v1/capabilities/:grantId/revoke` let any authenticated
  participant revoke any grant, not just their own~~ **Resolved**
  *(2026-07-18)* — `capabilityRegistry.revoke()` now verifies the caller
  is the grant's own `grantedTo` (self-issued grants only in this pass,
  RFC-013's own scope cut — `grantedTo === issuedBy` always holds today).
- ~~`POST /v1/reputation/rate` never verified the rater/rated were
  actual trade counterparties~~ **Resolved** *(2026-07-18)* — lower
  severity than the findings above (ratings are informational only,
  `reputation.service.ts`'s own header comment — never touch
  `reputationScore`), but still a real spam/abuse vector: an
  authenticated participant could rate a trade they had nothing to do
  with, attributed to an arbitrary `ratedId`. `rate()` now verifies
  `raterId` is the trade's buyer or seller and `ratedId` is specifically
  the *other* party.
- **No production security audit has been performed.** The roadmap
  (`ROADMAP.md`) allocates 20% of grant funding specifically to third-party
  audits, scoped initially to OpenP2P + OpenSettlement (the two modules with
  real code).
- **QVAC-based fraud detection remains bounded (scope updated 2026-11-30).** The RFC-017 social-engineering detector also exists: it evaluates nonempty text-bearing chat events, recent context and trade/escrow state, with advisory output and configuration-dependent execution. It does not establish general fraud prevention. Every mitigation above that
  still reads "QVAC (future)" — Fake Liquidity's offer trust scoring,
  PIX/Fiat Proof Fraud's image analysis, Chat Phishing's URL detection —
  remains a design intention, not a working control; do not represent
  those as active protection in any external-facing material until they
  exist. A separate implemented path: **Fabricated Dispute Evidence**'s row above
  is real, working, tested code (`qvac-agent.provider.ts`'s
  `assessDisputeEvidence()`, RFC-021 D8) — off by default
  (`QVAC_AUTO_RESOLUTION_ENABLED=false`), advisory only (it never executes a
  settlement; an uncontested recommendation expires back to human review; updated 2026-11-27), and deliberately
  payment-method-agnostic (not scoped to PIX specifically, this being a
  worldwide protocol).
- **The `PearPeerManager` singleton bug** (documented and fixed in
  `NODE_ARCHITECTURE.md`) was itself a threat — a second user's node could
  silently corrupt state. This is resolved as of this handoff, but is a
  good example of how an architectural bug becomes a security issue in a
  multi-tenant P2P system.
- **Historical finding, superseded (2026-11-30):** WebSocket auth reused the full session token as a `?token=` query
  parameter** (DX audit, 2026-08-10 — not previously written down
  anywhere, including here). `chat.routes.ts`/`relay.routes.ts` can't use
  `requireAuth`'s `Authorization` header check because a browser can't
  set arbitrary headers on a WS upgrade request — `ws-auth.ts`'s
  `resolveParticipantFromToken()` resolves the query param against the
  *same* Redis session store `requireAuth` uses for every other route,
  not a separate, scoped, short-lived token minted just for the socket.
  Query strings can end up in server access logs, browser history, or a
  `Referer` header — a token that leaks this way grants the same access
  as a stolen `Authorization: Bearer` header would, not a narrower one.
  Genuinely constrained by the browser API, not an oversight; the
  disclosed gap is that the token reused here is full-privilege rather
  than WS-scoped and short-lived. A real fix (a separate, single-use,
  short-TTL token minted specifically for the WS handshake) is a design
  decision, not implemented as part of this historical audit pass. Current `auth.ts` issues short-lived WS tickets; `ws-auth.ts` atomically consumes them (`atomicConsume`, issue #301), and chat/relay upgrade routes use `?ticket=`. This mitigates reusable session-token exposure on those routes. Ticket theft before consumption, logging hygiene, bearer-session compromise and deployment-specific validation remain separate risks.

---

### Reading mitigation and residual risk

```mermaid
flowchart TD
    A["Threat identified"] --> B["Applicable control and scope"]
    B --> C{"Implementation and deployment evidence?"}
    C -->|Sufficient for scoped claim| D["Bounded mitigation"]
    C -->|Missing or insufficient| E["Unvalidated control"]
    D --> F["Assess residual risk"]
    E --> F
    F --> G["Applicable security and production gates"]
```

A code-level control or historical fix is not proof of universal mitigation, current deployment effectiveness or production homologation.

### WebSocket credential boundary

```mermaid
flowchart TD
    A["Authenticated HTTP session"] --> B["Issue short-lived WS ticket"]
    B --> C["Chat or relay upgrade"]
    C --> D["Atomic ticket consumption"]
    D -->|Valid unused ticket| E["Authenticated socket"]
    D -->|Invalid or already consumed| F["Reject upgrade"]
```

This explanatory view covers the current ticket mechanism, not elimination of all credential theft or logging risks.

## 5. Reporting and Response

Follow the repository's current [Security Policy](../SECURITY.md) for private vulnerability reporting. It identifies the reporting channel and does not publish a fixed response SLA. Do not publish sensitive reproduction material in public issues. Assess severity against §3 and the affected deployment; do not deploy affected code to environments handling real value before applicable security gates are satisfied.

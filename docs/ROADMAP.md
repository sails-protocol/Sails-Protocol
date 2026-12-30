# ROADMAP.md

### Sails Protocol — Public Maturity, Eligibility and Release Gates

> This page states the current public maturity limits, what is not yet eligible for real use, and which gates apply, and records public research directions. It publishes no schedule, no delivery sequence and no growth targets, and nothing here authorizes work or activates a capability.
>
> **Execution strategy:** [Sails Native Execution Architecture](engineering/SAILS_NATIVE_EXECUTION_ARCHITECTURE.md) records the approved progressive engineering direction; it does not change protocol semantics, custody boundaries or authorize target adoption.
>
> Older documents in this repository cite month-based phases ("Months 1-3" to "Months 10-12", "Meses 1-3" to "Meses 10-12") from earlier versions of this file. That schedule was withdrawn. Read such references as historical, never as a delivery date. Withdrawing the schedule does not withdraw the governance transition described in `GOVERNANCE.md` and `PROTOCOL_ECONOMY.md` §7; it has no date.

---

## Current production-open status

> **Current truth (2026-09-19): Sails is not yet production-open.** This page is not a production-readiness certificate.
>
> Production-open remains gated by the Day-0 / Partner Beta completion program and unresolved MUST-FIX owners, including current work on evidence durability/authorization, economic-limit enforcement, temporal ordering, authority liveness, accounting crash consistency and durable downstream projection completion.
>
> Canonical public gates: GitHub Issue #105 (Day-0 completion gate), #165 (Beta readiness: integration and reality validation gate), #220 (Production Surface Audit / remediation program), and their bounded child/related issues. Do not infer Production Eligibility from implementation existence, passing unit tests, provider registration, or presence on this page.

---

## Day-0 economic launch requirement — owner clarification, 2026-12-01

The protocol fee of 0.40% is a Day-0 launch requirement, not an optional post-launch feature. This product direction does not establish that fee collection is currently active or homologated. Implementation, validation, applicable economic-policy authority and explicit production activation remain required before charging real operations. The implementation and activation gates remain open; see `PROTOCOL_ECONOMY.md` for the economic authority and accounting boundaries. This clarification does not authorize a persistent migration, collection, distribution or payout.

---

## Release stages — historical 2026-10-26 direction reconciled with current gates

- **Partner Beta:** bounded staging and independent partner integration evidence; no external real funds by virtue of this label. Single-operator staging is not evidence of multi-operator readiness or shared liquidity.
- **Controlled Beta:** any external real-value use requires applicable security review, external audit, rail eligibility and explicit authorization; internal self-funded rehearsals do not establish external readiness.
- **Public Production:** only explicitly authorized and homologated capabilities, subject to Issues #105, #165 and #220. Disabled capabilities are not delivered capabilities. The Day-0 0.40% protocol fee remains a launch requirement, subject to the binding and accounting evidence in #165; this note does not activate collection or payout. The successor 14-combination scope in ADR-002 governs over historical scope counts.

These stages describe the historical release direction, not current gate closure or authorization to proceed.

**Security audit:** a third-party security audit remains required before any external real-value use and has not been performed. Its initial scope is Sails OpenP2P and Sails OpenSettlement. See [THREAT_MODEL.md](THREAT_MODEL.md).

---

## Status Legend (used throughout this document and other documents in this repository)

- **✅ Proven** — implemented and functional in a reference implementation, with the evidence named in its row. Implementation, validation and production homologation are three different states: this label covers only implementation with the named evidence, and is not a production homologation or a conformance certification
- **🏗️ Specified** — interface/contract defined, implementation partial or stubbed
- **📋 Aspirational** — direction only, spec not yet written

---

## Assets, networks and adapters

- The Day-0 commitment is the set of 14 native P2P combinations in [ADR-002](adr/ADR-002-asset-settlement-rail-adapter-provider-architecture.md) §5A. That decision governs over any other list or count. Being listed is scope, not evidence of support or homologation.
- Each asset and network combination has its own maturity, evidence and eligibility. Shared implementation does not imply shared maturity.
- A network is eligible because its primitives can satisfy the required Sails settlement semantics, not merely because an SDK or smart-contract platform exists.
- An adapter, provider or module is labeled supported only when backed by real integration evidence. A package name, interface, mock or registration is neither support nor production readiness; conformance and evidence determine maturity.
- Routes, swaps or direct purchase offered through third parties are not native P2P support.
- Integration remains open. Sails remains the coordination layer and does not own underlying capital or inventory. Protocol fees are not active today. When activated, a fee may arise only from a confirmed settlement that delivers value to the buyer, under published policy and conformance. A refund never carries a protocol fee, and a module's existence or registration never creates one.

---

## Implemented code on record

Recorded in earlier versions of this page; not re-verified here. Implementation is not production homologation; the legend above applies.

- Sails OpenP2P core logic (Trade lifecycle, escrow state machine, liquidity
  routing) already exists as real code — see `ARCHITECTURE.md` section 4
- Event bus namespacing is already fixed (`{module}.{entity}.{action}`)
- Database schema already has `moduleId`/`protocolVersion`
- The P2P transport layer already correctly supports multiple concurrent
  users (`PearNode`/`PearNodeRegistry` — see `NODE_ARCHITECTURE.md`)

---

## Research — wallet and network integration

**Status: integration directions, not support claims. No adapter below is a published package. The only Day-0 asset and network commitment is the set in ADR-002 §5A; anything outside it has no date commitment. The order means nothing.**

- **Wallet kits and network families considered for first-party adapters:** BDK, WDK, Breez SDK, Spark SDK, LDK, EVM wallet stacks (including BNB Smart Chain), TRON, Solana and TON. The purpose is to let existing wallets integrate without replacing their stack.
- **Combinations outside the Day-0 commitment:** Spark, Lightning, Arkade, DePix, XAUT, Optimism, Avalanche, BNB Chain and USDT on Liquid are native P2P directions with no date commitment. See ADR-002 §5A.
- **Distinct BTC capabilities:** on-chain, Spark, Lightning, Arkade and Liquid/L-BTC are never collapsed into one another by shared implementation. Today's `LIGHTNING_HODL` provider is Ark-based; this does not make Lightning and Arkade the same capability.
- **Shared implementation across EVM networks** does not imply shared maturity. See `docs/BACKLOG.md` Cold Sweep Loop 5, item 20.

## Research — third-party modules and extension model

**Status: research direction only. No third-party module, scaffolding, registry, manifest schema, fee-collection mechanism or conformance rule for third-party economic modules exists yet, and none is authorized by this entry.**

- The model was inspired by WDK Building Blocks and `create-wdk-module` (`PROJECT_CONTEXT.md`, "External Design Reference — WDK Building Blocks").
- `docs/ADAPTIVE_EXECUTION_CAPABILITY_ROUTING.md` §19.2 froze the eight-stage extension contract: `External Capability → Public Contract → Capability Declaration → Constraints → Conformance → Evidence → Eligibility → Runtime Participation`.
- `docs/EXTERNAL_EXTENSIBILITY_PRECEDENT_CONSOLIDATION.md` independently studied WDK against real external-precedent evidence and reconciled it with Issue #152. See `docs/BACKLOG.md` item 41 for the full reconciliation.
- Wallet adapters, settlement providers and economic modules built by third parties must not become Core dependencies.
- Concepts considered, none planned in implementation detail: `create-sails-adapter`, `create-sails-module`, scaffolding, a conformance harness, module templates, capability manifests and documentation templates.
- Capabilities that external providers might contribute through Sails-compatible modules: liquidity, RFQ, OTC, lending, swap, bridge, routing and pricing.
- `Sails OpenLiquidity` already separates the coordination layer (`LiquidityProvider` interface, `InternalOrderBook`) from any specific liquidity source.

---

## Where current engineering obligations live

For current unresolved engineering obligations, use [BACKLOG.md](BACKLOG.md) and the live GitHub Issues as the primary public sources. `TODO.md` is retained as an audited historical/category-oriented implementation-gap inventory with limited authority and may contain resolved or superseded material. Do not infer current remaining work from this page or `TODO.md` alone. To propose a change, follow [CONTRIBUTING.md](../CONTRIBUTING.md).

---

## Future / Optional Infrastructure — Sails-operated OTS Aggregator / Calendar

**Status: OPTIONAL / FUTURE — not a Day-0 dependency.**

Day 0 uses OpenTimestamps behind the Sails-owned `TimestampAnchor` abstraction with multiple public/free OpenTimestamps calendars for availability redundancy. No individual calendar is Protocol Truth, Economic Authority, or a required dependency for Sails economic-state progression.

If operational evidence later justifies it, Sails may operate an OpenTimestamps-compatible aggregator/calendar as one additional availability option within the same open ecosystem. Such infrastructure MUST NOT become the mandatory calendar, a central timestamp authority, an interoperability gate, or a prerequisite for OpenProof/Sails economic availability.

This roadmap item does not replace the Day-0 multi-calendar requirement in `docs/BACKLOG.md`; it deliberately keeps Sails-operated timestamp infrastructure outside the Day-0 critical path.


## Future interoperability research — Paykit / Pubky payment discovery (2026-10-24)

**Status: proposed / research only; not a Day-0, P1, P3, P4 or production gate.**

Evaluate an **optional** Synonym Paykit / Pubky adapter for discovery of public or private payment endpoints and supplemental encrypted receipts. Bitkit includes Paykit integration, while the upstream Paykit protocol still declares itself work-in-progress and not production-ready; release maturity must be independently re-evaluated before implementation.

The adapter MUST NOT replace Sails Participant identity, require Pubky to use Sails, select or execute settlement, confer Destination Authority or Economic Disposition Authority, or change an authorized destination without Sails validation. Existing SettlementRail / SettlementProvider and escrow invariants remain authoritative. Prefer opt-in privacy, fail-safe degradation and explicit endpoint-to-trade binding.

**Next step:** review and approve the research RFC `docs/rfcs/RFC-DRAFT-paykit-pubky-payment-discovery.md` through normal governance before any code, dependency, migration or deployment. No implementation date is committed.

## Future interoperability research — Pubky Backup / user data portability (2026-12-03)

**Status: Aspirational / optional post-Day-0 research — no delivery date or Partner Beta dependency.**

Evaluate [Pubky Backup](https://pubky.org/pubky-backup/) as an optional path for user-controlled backup, export and recovery of eligible Homeserver data and credible exit. Data recovery is distinct from identity/key recovery through Pubky Passport or Ring, which is a separate investigation.

Any future integration must preserve privacy, explicit user consent, encryption and verifiable provenance. Restored data must not override canonical Sails economic state, settlement, dispute decisions or verified reputation. No mandatory Homeserver, Pure Core dependency, wallet private-key backup or custody change is authorized.

This entry records Product Owner direction only ([CTO decision](https://github.com/sails-protocol/Sails-Protocol/issues/221#issuecomment-7398513114)). It does not authorize implementation, dependency adoption, migration, deployment or a new Day-0 gate. Evaluate through normal governance after Day 0.

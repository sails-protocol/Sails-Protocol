# PRINCIPLES.md
### Sails Protocol — Normative Design Principles

> These are not marketing language. Every principle here exists because
> violating it would break something specific — either the protocol's
> non-custodial guarantee, its ability to stay modular for ten years
> (`LONG_TERM_VISION.md`), or its regulatory neutrality. When a future
> architectural decision seems to conflict with one of these, that is a
> signal to stop and reconsider — not to quietly make an exception.

---

## How This List Was Reached

Two candidate lists existed before this one:

1. The **original 6** (from the first whitepaper draft, later lost during
   the 8-module architecture revision): Non-Custodial First, Protocol Over
   Platform, Bitcoin Native, Multi-Asset Future, Privacy Preserving, Open
   Integration.
2. The **CTO review's 7** (consistent across all parts of the review):
   Protocol First, Intent Driven, Self Custody Always, Fiat Off-Protocol,
   Capability Based, Infrastructure Neutral, Open Integrations.

Reconciling them: "Non-Custodial First" and "Self Custody Always" are the
same idea — the CTO's phrasing wins (clearer). "Protocol Over Platform" and
"Protocol First" are the same idea — same resolution. "Bitcoin Native" was
correctly dropped by the CTO's list — it contradicts the 8-module,
multi-asset architecture that now exists. "Multi-Asset Future" is
subsumed by "Infrastructure Neutral." "Open Integration" and "Open
Integrations" are the same idea. That leaves one genuine gap: **Privacy
Preserving** existed in the original list, does not appear in the CTO's 7,
and is substantively documented in `SECURITY_MODEL.md`'s "Privacy by
Design" section — a whole section of real architecture with no principle
representing it. It is added back as principle 8.

**Final count: 8 principles**, not 6, not 7 — the number that survives
reconciling both lists against what the architecture actually does.

**Update (Protocol Freeze, v8.2): the count grew to 9.** A finding from
the Protocol Quality Review — the `Negotiation` primitive had quietly
modeled its channel as a chat interface (`send(message)/onMessage`) —
surfaced a principle that wasn't explicit anywhere in the original 8, but
was cross-cutting enough (it applies just as much to how Discovery results
or Reputation scores get presented as to Negotiation) and specific enough
in what it prevents (a real 10-year relevance risk, not a hypothetical
one) to pass the same test the original 8 were held to. See Principle 9
below. This is not scope creep — it is exactly the kind of correction
Protocol Freeze exists to catch before the specification locks.

---

## The 9 Principles

### 1. Protocol First

Never optimize a specific implementation at the protocol's expense. If
Satsails Wallet needs something that would compromise the protocol's
neutrality or its non-custodial guarantee, the wallet changes — not the
protocol. This is the principle that keeps `ARCHITECTURE.md`'s
Protocol/Application/Domain/Infrastructure separation from eroding under
commercial pressure.

### 2. Intent Driven

Everything starts from an Intent, never from a direct API call describing
a specific action. `protocol.openP2P.createIntent(...)`, not
`createTrade()` or `buyBitcoin()` — see `API_REFERENCE.md`'s Intent-oriented
API redesign. This is what lets humans, wallets, and AI agents all speak
the protocol the same way (`PROTOCOL_SPECIFICATION.md` section 2).

### 3. Self Custody Always

The protocol's normative economic design is non-custodial: protocol semantics must not require Sails to hold user funds or become the unilateral authority that moves them.

A concrete SettlementProvider/reference implementation that cannot satisfy this principle is not thereby redefined as compliant; it must be classified accurately (for example reference-only, testnet-only or production-ineligible) until remediated. Interface conformance alone does not prove self-custody.

### 4. Fiat Off-Protocol

> "Fiat is always settled directly between participants. The protocol
> never intermediates fiat."

Fiat payment (PIX, ACH, SEPA, Wire, UPI, or any other rail) always happens
directly between buyer and seller. The protocol coordinates — it never
receives, processes, or holds fiat. See `PROTOCOL_SPECIFICATION.md`
section 4 for the exact transaction flow this constrains.

### 5. Capability Based

Applications and agents declare and are granted specific capabilities —
what they're allowed to do — rather than the protocol assuming any
application's business logic. Formalized in `rfcs/RFC-005-capability-model.md`
as two related interfaces: `Capability` (the functional category a module
implements, e.g. `trade-coordination`) and `CapabilityGrant` (the
permission to invoke one). See the Capability Registry
(`ARCHITECTURE.md` section 1B) and `PROTOCOL_SPECIFICATION.md` section 1.10.

### 6. Infrastructure Neutral

Bitcoin, Liquid, Lightning, Stacks, RSK, and any future chain are all
equally valid `SettlementProvider` implementations. The protocol commits
to no single chain, no single custody technology, and no single wallet
implementation. **This extends to transport, not just settlement (v8.3):**
Pears/HyperDHT is today's `TransportProvider` implementation
(`PROTOCOL_SPECIFICATION.md` §4B), not a fixed dependency — a future,
genuinely better P2P transport is an adapter away, never a Core rewrite.

### 7. Open Integrations

Any wallet, any fintech, any bank, any ERP, any AI agent framework can
integrate. No approval process gates who may build against the protocol
spec — only the SDK's public interface and the module registry's naming
discipline (`LONG_TERM_VISION.md`, "How New Modules Emerge").

### 8. Privacy Preserving

The protocol should require the minimum data necessary to coordinate economic activity. Concrete applications, nodes and providers may handle additional operational, payment, network or compliance data, but those requirements must not silently become protocol-global identity/data requirements.

Counterparty communication should preserve confidentiality appropriate to the selected transport; transport choice or encryption does not by itself prove that no runtime can observe metadata or that no application persists conversation-related state
infrastructure. See `SECURITY_MODEL.md` section 4, "Privacy by Design," for
the full mechanism this principle protects.

### 9. Interface Agnostic

The Core models intentions, states, and events — never user interfaces.
`PROTOCOL_SPECIFICATION.md` §1.4's `NegotiationEvent` is the concrete
example: negotiation is a sequence of structured state transitions
(`OFFER_PROPOSED`, `COUNTER_OFFERED`, `TERMS_ACCEPTED`), and a chat UI is
one pluggable way to transport and render those events — never the
definition of negotiation itself. The same discipline applies to every
other primitive: Discovery doesn't assume results are shown as a list,
Reputation doesn't assume a score is displayed as stars, Agent doesn't
assume a decision is confirmed via a dialog box. What's presented to a
human today and what's exchanged as raw JSON between two QVAC agents
tomorrow are two `NegotiationChannel` implementations of the exact same
primitive — the Core never changes between them.

---

## Applying the principles to products and integrations

The nine principles above remain the normative design principles. The
following is an application guide, not a tenth principle or a change to
the protocol specification.

- **Global and multi-asset:** the first settlement rail selected for validation is not
  a product boundary. Preserve asset, network, fiat currency, exact
  amount, and payment-method semantics. Do not imply support for any
  asset/network combination or wallet merely because an adapter exists.
- **Protocol and reference product:** Sails Market is the first-party
  reference application for the same public protocol/SDK contracts
  available to independent integrators. A first-party convenience must
  not become a privileged rule or a requirement to use Sails Market.
  The reusable UI is optional; a wallet may use its own interface,
  subject to the same capability and settlement requirements.
- **Simple experience, explicit authority:** make the next action clear
  without hiding fees, destination, signer, commitment, recovery, or
  irreversible consequences. Identity authentication, wallet connection,
  protocol authorization and economic signing are distinct. The SDK and
  an agent may coordinate an action; they do not gain authority solely
  because the user connected or authenticated.
- **Evidence before availability:** design, source integration, scoped
  rehearsal, a released package, and production authorization are
  different states. An unavailable operation must not be represented
  by a successful mock, automatic fallback to another rail, or an
  unqualified safety claim. Verify the installed SDK, actual signing
  flow and recovery against the supported configuration.
- **Neutrality and privacy:** independent applications and node operators
  have their own trust boundaries. White-label presentation does not
  change permissions, risk, or the meaning of the economic state.
  Financial, personal, secret and security-sensitive data must not be
  acquired or exposed merely to make a screen or operational metric
  more convenient.

Companion documents: [Product](../packages/sails-ui/PRODUCT.md),
[reusable design language](SAILS_DESIGN_LANGUAGE.md),
[reference UI design](../packages/sails-ui/DESIGN.md),
[security policy](../SECURITY.md), [security model](SECURITY_MODEL.md)
and [threat model](THREAT_MODEL.md).

## Where These Principles Must Appear

Per the CTO review's explicit recommendation: these 9 principles should
appear, verbatim and in this order, in the Whitepaper (as a dedicated
section, not buried in an appendix), in this handoff's `PROJECT_CONTEXT.md`,
and in any future onboarding material for third-party integrators. They
are not a one-time deliverable — they are the test any new module or
architectural proposal should be checked against before being accepted.

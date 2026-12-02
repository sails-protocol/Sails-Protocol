---
description: "Canonical explanatory papers, visual companions and the boundaries between protocol truth, evidence and vision."
---

# Sails Protocol — Whitepaper Set

## Canonical explanatory papers

The public explanatory architecture is intentionally limited to three canonical papers:

1. [`SAILS_PROTOCOL_WHITEPAPER.md`](SAILS_PROTOCOL_WHITEPAPER.md) — Main paper: problem, thesis, shared economic meaning, architecture, ecosystem, economics, Day-0 reality, and long-term vision.
2. [`SAILS_TECHNICAL_PAPER.md`](SAILS_TECHNICAL_PAPER.md) — Technical companion: Semantic Kernel, Pure Core, Runtime, Modules, Providers, Authority, Eligibility, Evidence, Recovery, Security, Temporal/Concurrency, and engineering governance.
3. [`SAILS_P2P_TRADING_SDK_PAPER.md`](SAILS_P2P_TRADING_SDK_PAPER.md) — Product/integration companion: why integrate, responsibility boundaries, real SDK capabilities, developer journey, economics, and Day-0 integration reality.

## Visual companions

The following files are **non-canonical visual translations** of the same Institutional Truth, intended for dynamic reading, GitBook, slides, site content, partner decks, and derived marketing/sales material:

1. [`SAILS_PROTOCOL_WHITEPAPER_VISUALS.md`](SAILS_PROTOCOL_WHITEPAPER_VISUALS.md)
2. [`SAILS_TECHNICAL_PAPER_VISUALS.md`](SAILS_TECHNICAL_PAPER_VISUALS.md)
3. [`SAILS_P2P_TRADING_SDK_PAPER_VISUALS.md`](SAILS_P2P_TRADING_SDK_PAPER_VISUALS.md)

Editable Mermaid sources and reusable SVG renders live under [`assets/`](assets/README.md), separated by paper/domain.

> **Documents define the architecture. Diagrams represent it. If a diagram conflicts with canonical documentation, the documentation governs.**

## Truth model

All three papers are parallel translations of the same Institutional Truth:

```text
                 Institutional Truth
                 /        |        \
                /         |         \
     Technical Paper   Whitepaper   SDK Paper
```

No paper is a canonical source for another paper.

Normative and institutional authority remains in the repository's governing sources, including:

- [Semantic Kernel](../SEMANTIC_KERNEL.md)
- [Protocol Invariants](../PROTOCOL_INVARIANTS.md)
- [Protocol Specification](../PROTOCOL_SPECIFICATION.md)
- frozen architecture documents
- accepted ADRs
- accepted RFCs

For the consolidated current system-level technical map and reading path, use [System Design](../SYSTEM_DESIGN.md). It is an orientation/consolidation surface, not a replacement for the governing sources above.

## Editorial positioning

Current category:

> **Economic Coordination Protocol**

Useful architectural description:

> **Economic Coordination Layer**

Long-term vision / mental model:

> **Economic Coordination Operating System**

The Operating System language is not the current normative definition of Sails.

## Derived material

[`MARKETING_WHITEPAPER.md`](MARKETING_WHITEPAPER.md) is derived editorial material. It may support website, manifesto, partner, investor, grant, or launch communication, but it does not define protocol truth.

## Retired legacy paths

The following paths are preserved to avoid breaking historical links but are no longer canonical papers:

- [`PROTOCOL_PAPER.md`](PROTOCOL_PAPER.md)
- [`TECHNICAL_WHITEPAPER.md`](TECHNICAL_WHITEPAPER.md)
- [`SDK_PAPER.md`](SDK_PAPER.md)

Git history preserves their previous contents.

## Claim discipline

Significant claims in the canonical papers must resolve to one of:

- **Architecture**
- **Implementation**
- **Vision**

Day-0 status uses:

- **Implemented**
- **Frozen**
- **In Validation**
- **Day-0 Decision Required**
- **Roadmap**
- **Future Vision**

Open engineering domains must not be smoothed over as completed work. For current launch evidence, consult the [Day-0 completion gate](https://github.com/sails-protocol/Sails-Protocol/issues/105) and the [Beta integration and reality-validation gate](https://github.com/sails-protocol/Sails-Protocol/issues/165).

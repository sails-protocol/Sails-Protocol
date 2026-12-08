---
description: Institutional reading guide to Sails Protocol foundations, economics, governance, architecture and whitepapers.
---

# Sails Protocol — knowledge library

Sails is an Economic Coordination Protocol. This library explains foundations, philosophy, economic design, governance, ecosystem and conceptual architecture. It is not a second developer reference or a new normative authority.

| Need | Start here |
| --- | --- |
| Understand Sails | [Project context](PROJECT_CONTEXT.md), [Philosophy](PHILOSOPHY.md), [Principles](PRINCIPLES.md) |
| Understand the rules | [Semantic Kernel](SEMANTIC_KERNEL.md), [Protocol invariants](PROTOCOL_INVARIANTS.md), [Specification](PROTOCOL_SPECIFICATION.md) |
| Understand architecture | [Protocol anatomy](SAILS_PROTOCOL_ANATOMY.md), [System design](SYSTEM_DESIGN.md), [Archify catalog](architecture/README.md) |
| Understand economics and governance | [Protocol economy](PROTOCOL_ECONOMY.md), [Governance](GOVERNANCE.md), [Roadmap](ROADMAP.md) |
| Read papers | [Whitepaper collection](whitepapers/README.md) |
| Build or integrate | [Official technical documentation source (Mintlify)](https://github.com/sails-protocol/sails-protocol-docs) |
| Verify current evidence | [Canonical router](https://github.com/sails-protocol/Sails-Protocol/blob/main/docs/00-INDEX.md), [Day-0 gate](https://github.com/sails-protocol/Sails-Protocol/issues/105), [Beta evidence](https://github.com/sails-protocol/Sails-Protocol/issues/165) |

## Publication boundaries

```mermaid
flowchart TD
  G["GitHub canonical sources"] --> M["Mintlify: developer, SDK, API and AI"]
  G --> B["GitBook: institutional knowledge and explanations"]
  G --> V["Mermaid and Archify: explanatory visual sources"]
  V --> M
  V --> B
  M -. "cross references" .-> B
```

Text alternative: GitHub holds canonical sources. Mintlify projects developer-facing material; GitBook projects institutional explanations. Both refer to the same governing sources and visual artifacts. Neither site creates a separate normative authority. The diagram describes intended editorial organization, not verified deployment topology.

The technical documentation source is linked until its live Mintlify URL and deployment are verified. Design, implementation, test evidence, formal approval and production availability are separate. Visuals do not supersede specifications. Historical papers and roadmap items do not establish live features.

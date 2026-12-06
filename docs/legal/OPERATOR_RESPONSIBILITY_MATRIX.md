# Operator responsibility and privacy boundaries

**Working draft — not effective.** This is a responsibility model for verification, not a determination of legal status or a statement of deployed capabilities.

## Role boundaries

```mermaid
flowchart TD
    P["Open-source protocol and SDK"] --> M["Sails-operated interface"]
    P --> I["Independent wallet or interface"]
    M --> U["Participants"]
    I --> U
    U --> N["Node and coordination operators"]
    U --> A["Assigned arbiter"]
    U --> S["Settlement provider / blockchain"]
    U --> F["External payment provider"]
    M -. "Operator-specific terms and notice" .-> U
    I -. "Independent operator terms and notice" .-> U
```

Arrows identify conceptual relationships, not control, contractual agency, or implemented data transfers. A single entity may perform multiple roles; assess the combined activities rather than relying on labels.

| Role | Facts to establish before publication |
| --- | --- |
| Protocol publisher | Software license, maintenance, distribution, operational activities |
| Official interface operator | Contracting entity, jurisdiction, contact, access restrictions, fees, processing purposes |
| Independent interface / wallet | Independent terms, key control, integration and data processing |
| Node operator | Actual hosting, message visibility, storage, retention, access and administration |
| Arbiter | Assignment, evidence access, ruling authority and signing authority by rail |
| Settlement provider | Key holders, signature thresholds, recovery paths, network costs |
| Payment provider | Fiat payment control, verification obligations, reversals, own privacy notice |
| Fee recipient | Identity, fee calculation, collection, control and jurisdiction |

## Privacy evidence map

```mermaid
flowchart LR
    D["Participant device"] -->|"Only verified transmitted fields"| O["Interface / coordination service"]
    O -->|"Authorized trade information"| C["Counterparty"]
    O -->|"Authorized dispute evidence"| A["Assigned arbiter"]
    D -->|"Applicable signed transactions"| B["Public blockchain"]
    O -. "If actually configured" .-> X["Hosting / identity / other processors"]
```

This is an illustrative review map, not a verified runtime data-flow diagram. Private keys and recovery phrases must not be requested by support. Actual key storage and signing paths require technical verification. Do not assume all communications are encrypted end to end or all evidence stays on the device.

## Publication acceptance

For every enabled interface and rail, record actual role/entity, data fields, purpose, legal basis where applicable, access rules, recipients, storage location, retention and deletion criteria, and the source evidence with exact SHA or dated configuration record. Distinguish public chain records from operator-controlled records and independently replicated records.

No blanket claim of non-custody, anonymity, exemption, regulatory approval or universal deletion. Qualified counsel, PO approval, CTO factual verification and independent review remain required. This matrix is a working companion to the terms and privacy drafts; it is not itself a binding public policy.

## Negotiation communication flow — source-level view

```mermaid
flowchart LR
    A["Participant client"] -->|"Content and trade metadata"| S["Coordination service"]
    S -->|"Message record"| DB["Message storage"]
    S -->|"Message event"| E["Event processing"]
    S -->|"Trade-authorized history / relay"| B["Counterparty client"]
    A -. "Optional client encryption" .-> A
    B -. "Encrypted-text decryption" .-> B
```

Source baseline: [chat routes](https://github.com/sails-protocol/Sails-Protocol/blob/b21f3cf72084682dd8b5696ee60d6e58c266c31d/src/modules/open-p2p/chat.routes.ts#L185-L208), [history route](https://github.com/sails-protocol/Sails-Protocol/blob/b21f3cf72084682dd8b5696ee60d6e58c266c31d/src/modules/open-p2p/chat.routes.ts#L257-L288), and [UI message decoding](https://github.com/sails-protocol/Sails-Protocol/blob/b21f3cf72084682dd8b5696ee60d6e58c266c31d/packages/sails-ui/src/lib/tradeMessages.ts#L18-L36). This depicts the inspected reference paths, not all transports or production configuration. Metadata remains distinct from encrypted content; retention and administrator access require separate evidence.

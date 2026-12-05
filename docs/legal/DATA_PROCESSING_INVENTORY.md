# Data processing verification inventory

**Draft — evidence collection only.** Do not publish this as a privacy notice. Each row is a verification obligation, not a confirmed collection practice.

| Data class | Questions to verify | Evidence required |
| --- | --- | --- |
| Identity and participant keys | Generated where? Public or private? Recovery and correlation? | SDK, UI and identity implementation |
| Offers and trade records | Fields, visibility, access and persistence | API schemas, authorization and storage |
| Payment account information and hashes | Raw fields, deterministic hashing, disclosure and linkability | Registration, attestation and storage paths |
| Chat and transport | Plaintext access, encryption, metadata and retention | Transport and message storage implementation |
| Dispute evidence | Authorized recipients, attachments, access revocation and retention | Dispute routes, storage and arbiter permissions |
| Settlement records | Key control, public chain fields, signatures and recovery | Rail-specific implementation and evidence |
| Device and session data | Cookies, local storage, identifiers and authentication | Deployed frontend configuration |
| Infrastructure logs | IP addresses, security events, redaction, access and retention | Actual hosting and logging configuration |
| External services | Processors, controllers, locations and transfer safeguards | Deployed service inventory and agreements |
| Support | Contact channels, access, retention and deletion | Operator procedures |

For each verified entry record interface and deployment, controller, purpose, legal basis where applicable, actual fields, recipients, storage region, retention, deletion constraints, security controls, evidence link and exact SHA or dated configuration. Mark unknowns explicitly. Never include actual user records, secrets or private legal advice.

Publication requires operator confirmation, CTO factual review and qualified counsel review. Proposed Pubky capabilities and other roadmap items are not current processing practices absent deployment evidence.

## Source inspection checkpoint — 2026-12-05

Baseline: `7e3b6fe3cf99674473e4ea48be38921d6981e5a7`. These observations establish source behavior or documented design only, not deployed configuration, legal compliance or production eligibility.

| Class | Source observation | Remaining verification |
| --- | --- | --- |
| Identity | Public projection returns id, publicKey, displayName, peerId and verified; [source](https://github.com/sails-protocol/Sails-Protocol/blob/7e3b6fe3cf99674473e4ea48be38921d6981e5a7/src/modules/open-identity/identity.service.ts#L127-L137) | Actual enabled endpoints, UI disclosure, retention and identity providers |
| Payment account | Deterministic SHA-256 over method and raw identifier; public projection includes hash, method, attestation state/timestamps, completed trades, chargebacks and trade limit; [source](https://github.com/sails-protocol/Sails-Protocol/blob/7e3b6fe3cf99674473e4ea48be38921d6981e5a7/src/modules/open-settlement/payment-account.service.ts#L67-L74), [source](https://github.com/sails-protocol/Sails-Protocol/blob/7e3b6fe3cf99674473e4ea48be38921d6981e5a7/src/modules/open-settlement/payment-account.service.ts#L201-L215) | Raw identifier handling across clients/routes, actual access, legal basis and retention |
| Logging | Configured field-name redaction and error serializer; [source](https://github.com/sails-protocol/Sails-Protocol/blob/7e3b6fe3cf99674473e4ea48be38921d6981e5a7/src/common/logger.ts#L69-L92) | Actual deployed logging configuration, sinks, IP handling, retention and redaction coverage |
| Dispute | Service documents persistence through PostgreSQL and EventStore; WDK ruling finalization distinguishes confirmation from pending attempts; [source](https://github.com/sails-protocol/Sails-Protocol/blob/7e3b6fe3cf99674473e4ea48be38921d6981e5a7/src/modules/open-settlement/dispute.service.ts#L1-L18), [source](https://github.com/sails-protocol/Sails-Protocol/blob/7e3b6fe3cf99674473e4ea48be38921d6981e5a7/src/modules/open-settlement/dispute.service.ts#L100-L112) | Actual evidence access, external storage, deletion and deployed arbitration |
| Settlement | BTC provider describes client-held participant keys and server-derived arbiter key; WDK provider documents a single-seed model and production ineligibility; [source](https://github.com/sails-protocol/Sails-Protocol/blob/7e3b6fe3cf99674473e4ea48be38921d6981e5a7/src/modules/open-settlement/multisig.provider.ts#L11-L48), [source](https://github.com/sails-protocol/Sails-Protocol/blob/7e3b6fe3cf99674473e4ea48be38921d6981e5a7/src/modules/open-settlement/wdk-settlement.provider.ts#L13-L38) | Current executable key-control paths, configuration, enabled rails, legal operator and independent validation |

No retention period, controller identity, processor, hosting region, legal basis or production availability has been established by this source inspection. Chat, cookies, support and deployed identity integrations remain unverified.

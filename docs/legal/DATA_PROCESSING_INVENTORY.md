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

## Communications checkpoint — 2026-12-05 (lot 04)

Source baseline: `b21f3cf72084682dd8b5696ee60d6e58c266c31d`.

- Chat WebSocket accepts TEXT, IMAGE, FILE and ENCRYPTED_TEXT; the send handler checks trade participation and stores trade ID, sender ID, content and message type, then emits an event containing those fields and timestamp. [source](https://github.com/sails-protocol/Sails-Protocol/blob/b21f3cf72084682dd8b5696ee60d6e58c266c31d/src/modules/open-p2p/chat.routes.ts#L78-L83); [source](https://github.com/sails-protocol/Sails-Protocol/blob/b21f3cf72084682dd8b5696ee60d6e58c266c31d/src/modules/open-p2p/chat.routes.ts#L185-L208).
- REST history requires authentication and trade participation, and reads stored messages in chronological order. [source](https://github.com/sails-protocol/Sails-Protocol/blob/b21f3cf72084682dd8b5696ee60d6e58c266c31d/src/modules/open-p2p/chat.routes.ts#L257-L288). This is application authorization, not proof that administrators cannot access stored data.
- SDK supports client-side encryption/decryption; reference UI decrypts ENCRYPTED_TEXT and handles other types without that decryption. [source](https://github.com/sails-protocol/Sails-Protocol/blob/b21f3cf72084682dd8b5696ee60d6e58c266c31d/packages/sails-sdk/src/chat-encryption.ts#L83-L115); [source](https://github.com/sails-protocol/Sails-Protocol/blob/b21f3cf72084682dd8b5696ee60d6e58c266c31d/packages/sails-ui/src/lib/tradeMessages.ts#L18-L36). Do not promise universal end-to-end encryption, encrypted attachments, forward secrecy, or retroactive encryption of history. Actual send paths, deployed clients, event retention and deletion remain to be verified.
- Identity routes distinguish public participant lookup from authenticated self lookup and ticket issuance. [source](https://github.com/sails-protocol/Sails-Protocol/blob/b21f3cf72084682dd8b5696ee60d6e58c266c31d/src/modules/open-identity/identity.routes.ts#L99-L104); [source](https://github.com/sails-protocol/Sails-Protocol/blob/b21f3cf72084682dd8b5696ee60d6e58c266c31d/src/modules/open-identity/identity.routes.ts#L140-L160).

These observations do not establish production deployment, actual retention, hosting or administrator access policies.

## Chat and dispute access checkpoint

Baseline: `b21f3cf72084682dd8b5696ee60d6e58c266c31d` (source inspection only).

- Chat send checks trade participation, persists content, sender, trade and message type, and emits content and timestamp in an event; optional peer relay carries the content. [Chat route](https://github.com/sails-protocol/Sails-Protocol/blob/b21f3cf72084682dd8b5696ee60d6e58c266c31d/src/modules/open-p2p/chat.routes.ts#L174-L225). History requires authentication and trade participation; [history route](https://github.com/sails-protocol/Sails-Protocol/blob/b21f3cf72084682dd8b5696ee60d6e58c266c31d/src/modules/open-p2p/chat.routes.ts#L257-L284).
- The schema accepts TEXT, IMAGE, FILE and ENCRYPTED_TEXT. Encrypted text uses client-side authenticated encryption with a shared secret; not every message type is necessarily encrypted. [SDK](https://github.com/sails-protocol/Sails-Protocol/blob/b21f3cf72084682dd8b5696ee60d6e58c266c31d/packages/sails-sdk/src/chat-encryption.ts#L74-L115). Metadata remains visible to coordination infrastructure. Actual client send behavior, other transports, event retention and operator access remain to be verified.
- The current dispute detail route returns the record only to authenticated trade parties or its assigned arbiter; [route](https://github.com/sails-protocol/Sails-Protocol/blob/b21f3cf72084682dd8b5696ee60d6e58c266c31d/src/modules/open-settlement/settlement.routes.ts#L619-L632). This is a route-specific authorization check, not proof of universal confidentiality or deletion. Evidence attachment storage and other paths remain open.

## Reference UI storage checkpoint

Baseline: `b21f3cf72084682dd8b5696ee60d6e58c266c31d`. Reference source only; actual deployment not established.

- Identity keypair is encrypted before localStorage persistence and decrypted on unlock; session holds keypair and derived encryption key in memory, cleared on logout. [AuthContext](https://github.com/sails-protocol/Sails-Protocol/blob/b21f3cf72084682dd8b5696ee60d6e58c266c31d/packages/sails-ui/src/context/AuthContext.tsx#L100-L125), [session lifecycle](https://github.com/sails-protocol/Sails-Protocol/blob/b21f3cf72084682dd8b5696ee60d6e58c266c31d/packages/sails-ui/src/context/AuthContext.tsx#L220-L300). The helper derives a non-extractable AES-256-GCM key with PBKDF2-SHA256, a persisted random salt and fresh random IVs; [helper](https://github.com/sails-protocol/Sails-Protocol/blob/b21f3cf72084682dd8b5696ee60d6e58c266c31d/packages/sails-ui/src/lib/keyEncryption.ts#L40-L76). Storage encryption does not mitigate every active script compromise.
- Trade chat exposes an optional encryption toggle, disabled when keys are unavailable. [ChatWindow](https://github.com/sails-protocol/Sails-Protocol/blob/b21f3cf72084682dd8b5696ee60d6e58c266c31d/packages/sails-ui/src/components/chat/ChatWindow.tsx#L112-L122). The inspected Trade component initializes encryption to false and conditionally sends encrypted text when enabled and both keys are present; [default](https://github.com/sails-protocol/Sails-Protocol/blob/b21f3cf72084682dd8b5696ee60d6e58c266c31d/packages/sails-ui/src/pages/Trade.tsx#L290), [send path](https://github.com/sails-protocol/Sails-Protocol/blob/b21f3cf72084682dd8b5696ee60d6e58c266c31d/packages/sails-ui/src/pages/Trade.tsx#L858-L866). This is the source default, not proof of the deployed default.
- Market chats use demonstration fixtures and sessionStorage for simulated threads. [MarketChats](https://github.com/sails-protocol/Sails-Protocol/blob/b21f3cf72084682dd8b5696ee60d6e58c266c31d/packages/sails-ui/src/pages/markets/MarketChats.tsx#L36-L46). Portable identity screen includes fictional recovery data and planned-item handling. [PortableIdentityDemo](https://github.com/sails-protocol/Sails-Protocol/blob/b21f3cf72084682dd8b5696ee60d6e58c266c31d/packages/sails-ui/src/components/settings/PortableIdentityDemo.tsx#L425-L458). Do not describe either as a live service.
- Still open: actual deployed cookies, analytics, storage and hosting configurations; SDK token persistence; retention and operator procedures.

## Session and settlement authority checkpoint

Baseline: `b21f3cf72084682dd8b5696ee60d6e58c266c31d`. Source-level observations only.

- SDK transport holds the session token in an instance field and supplies it as a Bearer authorization header for authenticated requests. [Transport](https://github.com/sails-protocol/Sails-Protocol/blob/b21f3cf72084682dd8b5696ee60d6e58c266c31d/packages/sails-sdk/src/transport.ts#L89), [setter](https://github.com/sails-protocol/Sails-Protocol/blob/b21f3cf72084682dd8b5696ee60d6e58c266c31d/packages/sails-sdk/src/transport.ts#L132-L137), [request](https://github.com/sails-protocol/Sails-Protocol/blob/b21f3cf72084682dd8b5696ee60d6e58c266c31d/packages/sails-sdk/src/transport.ts#L183-L191). Integrator storage, server token lifetime and deployed configuration remain separate checks.
- Bitcoin provider constructs a two-of-three script using buyer, seller and committed arbiter public keys. [Script](https://github.com/sails-protocol/Sails-Protocol/blob/b21f3cf72084682dd8b5696ee60d6e58c266c31d/src/modules/open-settlement/multisig.provider.ts#L547-L553). New disputed release/refund construction does not pre-embed the arbiter signature; executable paths add it at execution, with historical-signature handling. [Release](https://github.com/sails-protocol/Sails-Protocol/blob/b21f3cf72084682dd8b5696ee60d6e58c266c31d/src/modules/open-settlement/multisig.provider.ts#L1227-L1237), [execution](https://github.com/sails-protocol/Sails-Protocol/blob/b21f3cf72084682dd8b5696ee60d6e58c266c31d/src/modules/open-settlement/escrow-pending-tx.ts#L481-L492), [provider](https://github.com/sails-protocol/Sails-Protocol/blob/b21f3cf72084682dd8b5696ee60d6e58c266c31d/src/modules/open-settlement/multisig.provider.ts#L1641-L1646). Historical introductory comments are not sufficient evidence of current behavior. Independent technical review and actual key-control deployment verification remain required.

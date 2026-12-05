# Privacy Policy — Sails-operated interfaces

**Draft v0.5 — not effective.** Controller identity, contact, deployment-specific data inventory and retention schedule require confirmation. This is a proposed notice, not a representation that all controls are deployed.

## Scope and responsibility
The identified operator is responsible for processing under its control. Independent nodes, wallets, arbiters, payment institutions and other services may separately determine processing purposes. Their roles must be assessed, not assumed. This notice does not describe every deployment of open-source Sails software.

## Data and purposes
Depending on the actual enabled service, data may include participant public keys and identifiers, offers, trade and escrow records, signatures, payment-account hashes, chat and dispute evidence, device/session information, security logs, support correspondence and public blockchain records. Verify actual fields and visibility before publication. Use data as necessary for service operation, transaction coordination, security, dispute handling, support and applicable legal obligations; identify lawful bases where required. Do not collect private keys or recovery phrases through support. Do not claim that every provider is non-custodial or every message is end-to-end encrypted.

## Reference implementation disclosures (subject to deployment confirmation)
The inspected reference implementation exposes a public participant identity projection containing a participant ID, public key, display name, peer ID and verification status. Its payment-account public projection can expose a deterministic account hash, payment method, attestation status and timestamps, completed trade and chargeback counts, and a computed trade limit. These fields may be linkable; users should not treat hashing or pseudonymous identities as anonymity. The shared logging configuration redacts selected credential fields, but this is not a guarantee that all sensitive information is excluded from logs. Confirm actual enabled endpoints, recipients, retention and user-facing visibility before making these disclosures effective.

## Public and private boundaries
Public keys, deterministic hashes and blockchain identifiers may be linkable to individuals. Hashing is not anonymization. Public discovery data must be distinguished from private payment instructions and evidence. Sharing with counterparties, assigned arbiters, operators and providers must be limited to applicable authorization and purpose. Blockchain and independently replicated records may not be erasable by the interface operator.

## Processors, storage and transfers
Before publication, list actual hosting, analytics, identity, storage, communications and other processors; disclose relevant countries, transfer safeguards, cookies/local storage and optional tracking controls. Do not claim no sale, sharing or tracking until verified. Pubky Passport, Ring and Backup must be described as planned or optional only where supported by verified deployment evidence. External wallet and identity providers may apply separate notices.

## Retention, security and rights
Publish retention periods or criteria by data class, including dispute evidence, logs, backups and legal holds. Apply minimization, access controls and incident response appropriate to risk. No absolute security guarantee. Explain access, correction, deletion, portability, objection, restriction and opt-out rights where applicable, verification of requests, appeals and complaint channels. Explain limits arising from legal obligations, blockchain immutability and independent controllers. Confirm children's privacy rules and age restrictions. Publish actual contact, effective date and version history.

## Before publication
Validate actual data flows against runtime, frontend, infrastructure and service-provider settings. Obtain operator and counsel approval, verify translations, publish synchronized notice and preserve previous versions. No fabricated controller, legal basis, retention duration or processor commitment.

## Deployment-specific transparency
The final notice must distinguish information provided by participants, information generated during use, information received from third parties and publicly observable blockchain records. Identify which fields are mandatory or optional and the consequences of withholding required information. Do not infer that local storage excludes server processing. The [data processing inventory](DATA_PROCESSING_INVENTORY.md) and [conceptual responsibility diagrams](OPERATOR_RESPONSIBILITY_MATRIX.md) are verification aids, not assertions about production data flows.

## Requests and changes
Before activation, specify the verified controller contact and applicable request procedure, identity verification safeguards, statutory response periods and complaint or appeal channels. Distinguish deletion of operator-controlled records from public blockchain records and independently controlled copies. Material notice changes must be communicated as required by applicable law; a privacy notice is not blanket consent to all processing.

## Negotiation communications (deployment confirmation required)
The inspected reference service stores trade messages with trade and sender identifiers, content, message type and associated timestamps. Its message-history route requires authentication and trade participation. The SDK supports client-side encryption for text messages, but the reference service also accepts other message types. Encryption of a message's content does not conceal its associated identifiers or timestamps. Do not assume every message, attachment, client or historical record is end-to-end encrypted. The final notice must identify actual message handling, authorized recipients, operator access, retention and deletion limits for the deployed interface. Avoid sharing unnecessary personal information in negotiation messages or dispute evidence.

## Communications and dispute information
The inspected reference chat service stores message content (which may be ciphertext), sender and trade identifiers, message type and timestamps; it also emits message events and may relay content through peer transport. Its history endpoint checks authentication and trade participation. The SDK supports client-side encrypted text, but the protocol also accepts other message types; do not assume every message or attachment is end-to-end encrypted. Coordination metadata may remain observable. The inspected dispute-detail endpoint restricts access to trade parties and the assigned arbiter. Evidence may include personal or financial information; participants should submit only what is necessary and redact unrelated third-party data where feasible. Actual storage, recipients, retention and deletion procedures require operator confirmation before this notice becomes effective.

## Browser storage and demonstration features
The inspected reference interface encrypts its locally stored identity keypair before persistence and holds unlocked key material in memory during a session. Encryption at rest does not guarantee protection against malicious scripts or a compromised device during an unlocked session. The interface exposes an optional trade-chat encryption control; actual availability and defaults must be confirmed. Demonstration market chats and portable identity screens are not evidence of live messaging, identity backup or recovery services. Before effectiveness, identify actual browser storage, cookies, tracking, session lifetimes, recovery options and deployed identity integrations. Never enter real financial or sensitive personal data in demonstration environments.

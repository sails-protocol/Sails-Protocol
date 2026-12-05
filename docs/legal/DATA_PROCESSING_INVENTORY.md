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

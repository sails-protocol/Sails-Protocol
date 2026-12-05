# Terms of Use — Sails-operated interfaces

**Draft v0.4 — not effective or binding.** Contracting entity, registered address, contact, applicable territories, effective date and dispute forum require confirmation before publication.

## Scope
These proposed terms concern the website and interfaces operated by the identified service provider. Open-source protocol code is separately governed by its repository license. Independent nodes, wallets, marketplaces, payment providers and arbiters may have their own terms and legal obligations. These terms do not bind independent operators merely because they implement Sails.

## Eligibility and lawful use
Use only where lawful and where you have legal capacity. A proposed minimum age of 18 is subject to local review. Do not use the interface for fraud, theft, money laundering, prohibited sanctions-related transactions, impersonation, market manipulation or unauthorized access. Do not evade applicable restrictions. Operators must assess their own legal obligations; this clause does not transfer non-waivable duties to users.

## Trading and settlement
Participants agree to their own trade terms and verify asset, network, amount, fees, payment instructions and destination before authorizing actions. The protocol coordinates transactions; actual signing authority, recovery and custody characteristics depend on the provider and deployment. A recorded ruling is not proof of completed settlement. No guarantee of liquidity, execution, recovery, price or uninterrupted operation. Only explicitly enabled and eligible capabilities may be offered. Do not use test environments with real funds.

## Settlement model disclosures (subject to deployment confirmation)
The reference Bitcoin multisig design uses a two-of-three signature threshold, with participant-held keys and a third arbiter key. An arbiter signature alone does not satisfy that threshold. The inspected WDK/USDT reference provider documents a different, single-seed control model and production-ineligible status; it must not be represented as equivalent to participant-controlled Bitcoin multisig. These are source-level observations, not an offer of either service or a statement of live configuration. Before accepting a trade, disclose the enabled rail, actual key holders, threshold, dispute authority, external dependencies and applicable fees. No legal custody determination follows solely from a technical label.

## Keys, disputes and fees
Keep credentials and backups secure. Do not disclose private keys or recovery phrases to support. An assigned arbiter may have bounded decision and signing authority under the applicable escrow design. Disputed or unexpected deposits may remain unresolved pending evidence and required authorization; no guaranteed refund or deadline. Protocol dispute procedures do not remove statutory rights or access to competent courts. Disclose applicable fees before commitment; do not represent planned fees as active. Blockchain fees, irreversible transfers, payment reversals, counterparty fraud, software defects and third-party failures can cause loss.

## External services and restrictions
Independent providers may require verification or decline transactions. The operator may restrict access to its own service where required by law or proportionate safety measures, without promising control over independent nodes or blockchain funds. Explain available complaint and review channels before launch. No investment, tax or legal advice; no claim of licensing or exemption without supporting determination.

## Liability and changes
Subject to mandatory law, service limitations and risk allocation must be reasonable and clearly disclosed. Preserve liability and remedies that cannot lawfully be excluded. Any liability cap, indemnity, governing law, forum and dispute clause require counsel review; no blanket waiver is adopted in this draft. Material changes require notice and acceptance where applicable; do not retroactively rewrite committed trade terms.

## Contact and version
Publish the responsible entity, legal/support contacts, effective date, version history and linked Privacy Policy before activation.

## Operator and participant boundaries
These terms apply only to the identified operator's services. Use of independently operated software or wallets is governed by the applicable license and any terms of those operators. Where one entity performs several roles, its obligations must be assessed together. The [responsibility matrix](OPERATOR_RESPONSIBILITY_MATRIX.md) is a working verification aid, not a contractual allocation or a disclaimer of statutory obligations.

## Complaints and service changes
Before activation, specify the operator's accessible complaint channel, handling procedure and applicable escalation rights. Distinguish protocol trade disputes from complaints about the interface operator. Any service restriction or discontinuation must be described without suggesting that the operator can reverse blockchain transactions or override required signatures. Explain any available recovery paths and their limitations based on verified capabilities.

## Bitcoin arbitration and signing boundary
In the inspected reference Bitcoin multisig implementation, the escrow script commits to three public keys and requires two signatures. An arbiter cannot satisfy that script alone. New disputed settlement rounds obtain the arbiter signature at execution rather than distributing it in advance; historical records may differ. This source-level description is not a guarantee against collusion, compromised keys, software defects or operational failures. Disclose actual deployed key holders and recovery conditions before making these terms effective. A ruling does not itself establish broadcast or confirmed settlement.

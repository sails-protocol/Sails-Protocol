# Sails legal documentation

Status: DRAFT — NOT EFFECTIVE. Prepared 2026-12-05 for PO, CTO and qualified legal counsel review. No authorization to launch, offer regulated services, or publish as binding terms.

This directory separates public-facing legal instruments from technical specifications. The open-source software license remains separate. Terms and privacy notices apply to identified operators and interfaces, not automatically to every independent protocol participant.

- [Terms of use](TERMS_OF_USE.md)
- [Privacy notice](PRIVACY_POLICY.md)
- [Risk disclosure](RISK_DISCLOSURE.md)
- [Public-source benchmark and regulatory research](REGULATORY_REFERENCES.md)
- [Operator responsibility matrix and conceptual diagrams](OPERATOR_RESPONSIBILITY_MATRIX.md)
- [Data processing verification inventory](DATA_PROCESSING_INVENTORY.md)

Safety Center publishes non-effective v0.7 previews in EN, PT-BR and ES at /terms-of-use, /privacy-policy and /risk-disclosure (localized routes in the handoff). The repository's v0.8 privacy review candidates are not the published preview. Final legal and linguistic approvals remain pending. Preserve version, effective date and previous versions. No private legal advice or personal data in this public repository.

Publication gates: identify contracting entity and controller(s), contact and jurisdictions; document actual key control, arbiter powers, fee recipients, enabled rails, data inventory, processors, retention, transfers, rights and deployment configuration; obtain qualified legal review by jurisdiction, PO approval, CTO technical verification and independent review; merge under normal governance, publish synchronized pages, verify URLs, acceptance UX and version records. No implied regulatory exemption or approval.

## Safety Center publication checklist

Public package: Terms of Use, Privacy Policy and Risk Disclosure. Internal verification aids: regulatory references, data processing inventory and operator responsibility matrix; do not expose these as operative legal notices. Render explanatory diagrams only after checking their accuracy, accessibility and translations. Preserve existing site design and routing; verify route availability before linking from the UI.

- [ ] Confirm actual operator/controller, legal name, jurisdiction, address and functioning privacy/legal contact.
- [ ] Confirm enabled services, settlement authority, fee disclosures, territorial eligibility, processors, storage, tracking, retention and rights handling against the actual deployment.
- [ ] Qualified counsel reviews applicable jurisdictions and final terms; PO approves the operator-specific policies; CTO confirms factual claims.
- [ ] Freeze English source, prepare consistent PT-BR and ES translations and check diagrams and terminology.
- [ ] Independent exact-head review and all applicable integration gates; no self-approval.
- [ ] PO publication authorization; publish synchronized versions, effective date and history; verify public routes and UI links.

Do not publish incomplete placeholders or present draft material as effective legal instruments. A review-ready draft is distinct from a publication-ready package.

## Counsel review handoff — v0.7 (2026-12-05)

The three public documents are consolidated English review candidates, not effective instruments. Technical source evidence is retained in the inventory and prior commits; the source-level statements in the candidates are conditional on actual deployment.

| Review owner | Outstanding decisions / evidence |
| --- | --- |
| PO / operator | Legal entity, registered address, incorporation jurisdiction, operated interfaces, working contacts, served markets, effective date |
| CTO / operations | Enabled rails, actual key holders and signing authority, fee collection, recovery, access controls, message encryption defaults, tracking, processors, transfers, retention, rights handling and verified support |
| Qualified counsel | Classification of actual activities in served jurisdictions, licensing/registration and sanctions obligations, consumer/privacy law, eligibility, lawful bases, contractual forum and enforceable liability provisions |
| Independent reviewer | Exact-head review, claim/evidence consistency, diagram accuracy and governance gates |
| Editorial / UI | EN freeze, PT-BR and ES translation review, accessible rendered diagrams, version records and route/acceptance verification |

No need to redo the comparative research from scratch; verify the cited sources and jurisdiction-specific conclusions. Record confidential legal advice privately, not in the public repository. Do not interpret this handoff as a legal opinion or publication approval.

## Translation candidates — v0.7

| Instrument | Canonical English | Brazilian Portuguese | Spanish |
| --- | --- | --- | --- |
| Terms | [EN](TERMS_OF_USE.md) | [PT-BR](pt-BR/TERMS_OF_USE.md) | [ES](es/TERMS_OF_USE.md) |
| Privacy | [EN](PRIVACY_POLICY.md) | [PT-BR](pt-BR/PRIVACY_POLICY.md) | [ES](es/PRIVACY_POLICY.md) |
| Risk | [EN](RISK_DISCLOSURE.md) | [PT-BR](pt-BR/RISK_DISCLOSURE.md) | [ES](es/RISK_DISCLOSURE.md) |

Translations are review candidates based on English v0.7 at commit aee676760a32dacc7e5285a21e6c7ff2f30b1560, not approved or effective instruments. All unresolved operator, deployment and counsel gates carry over. Update translations after any change to the English source; require independent linguistic and legal review before publication. Risk diagrams have translated labels; actual rendering and accessibility remain to be verified. No Safety Center deployment is authorized by this record.

## Editorial cross-language readback — lot 09

Review baseline: `987e49608917a3d6e09e90308dbf4a5820cedc70`. All nine public candidates were retrieved at this exact SHA. Section counts: Terms 12 each; Privacy 11 each; Risk 4 each, with seven risk categories and one Mermaid block each. Editorial corrections clarify controller responsibilities and distinguish unsupported assets/networks from demonstration environments in EN/PT-BR/ES. This is author-side editorial review, not independent linguistic certification, legal approval or visual diagram validation.

| Instrument | EN blob | PT-BR blob | ES blob |
| --- | --- | --- | --- |
| TERMS_OF_USE.md | e1c765587dc4fa1d74aef0bf13245892312bfd09 | dd49fe2ea47566cc429e73aa19e1c1c0fd007518 | cfac0fbc0c51d4e40924e1b6676172b573f8463c |
| PRIVACY_POLICY.md | 43e5ead2178b922151989a6ad31085cdf7c740cb | 6d384feac03df52fdd4026bf3ac8a01f014f71d2 | d34675d57f8fc332609045a6e1c0f52bace0fccf |
| RISK_DISCLOSURE.md | 1a561a31556f217a3454fb47e9ac082f1e0d8d88 | 6b40658639e32dca38acbc62b16c43e362578121 | d11b141b18072f1e1368082283a2964238ea8381 |

Package status: **ready for initial counsel review; not publication-ready**. Outstanding facts and approvals remain listed in the counsel handoff and publication checklist. Do not convert placeholders into invented facts or deploy draft instruments as effective policies.

## Site integration

See [Safety Center publication handoff](SAFETY_CENTER_HANDOFF.md) for localized routes, completed preview publication evidence and the separate effective-release gates. No new publication authorization.

## Version reconciliation — 2026-12-06

The v0.7 tables above are historical review snapshots, not a manifest of the latest branch or production. The public non-effective v0.7 preview was published through Safety Center #41. The educational privacy guide was published separately through #42. Neither action establishes effective instruments. Current v0.8 privacy draft baseline `62e6715723a8e2079c36732fa6660a2bbd36c3dd`: EN blob `86cfec5ca4ab917d09333ffa05c77f791f9a4bb1`, PT-BR `9c80be3c3f49f3360243cc17bb19b652cc7d3663`, ES `6e3fcddde3fe7ca8f2a7fda53381119121834f7f`. These are review candidates only, with no authorization to replace the public preview. Remaining effective-release checklist applies unchanged. The v0.8 additional transparency section still requires editorial consolidation and independent review.

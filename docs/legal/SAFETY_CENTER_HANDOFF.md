# Safety Center legal publication handoff

Status: v0.7 non-effective preview published; v0.8 review candidate not authorized for publication. Historical planning baseline follows. Legal candidate baseline: `aaeadeed133b024a379cc39ea3cc3ed1e03c8661` (#868). Safety Center inspected baseline: [13d2529](https://github.com/sails-protocol/Sails-P2P-Safety-Center/tree/13d2529fd78d0a306b7c0c5d0f23aad4858a7874). UI inspected baseline: [d5ee97d](https://github.com/sails-protocol/Sails-Protocol/blob/d5ee97d3e0ac3d8395cdf20d8261a95034910011/packages/sails-ui/src/lib/safetyCenter.ts). Recheck all baselines before implementation.

## Route contract (v0.7 preview; not effective)

Base: https://sails-protocol.github.io/Sails-P2P-Safety-Center/

| Instrument | EN | PT-BR | ES |
| --- | --- | --- | --- |
| Terms | terms-of-use | pt-BR/terms-of-use | es/terms-of-use |
| Privacy | privacy-policy | pt-BR/privacy-policy | es/privacy-policy |
| Risk | risk-disclosure | pt-BR/risk-disclosure | es/risk-disclosure |

Canonical source: the approved revision of the nine Markdown instruments under docs/legal in Sails-Protocol. Record source commit, document version and effective date in the release manifest. Never use this draft baseline as authorization.

## Historical implementation proposal

- Keep the existing Docusaurus layout, typography, dark/light modes, mobile navigation and locale selector. Add a Legal group to the existing footer with localized labels. Do not change existing routes.
- Use localized standalone pages, rather than placing instruments inside the educational guides catalogue. Current docs plugin is mounted at /guides; its knowledge generation and publication checks enumerate the docs tree. Standalone pages require explicit checks, like the incident page already does. Choose the final page implementation after checking Docusaurus locale behavior and build output.
- Render only approved public instruments. Keep audit inventory, research and internal handoff out of public navigation and generated educational indexes. For the risk diagram, reuse an accessible site-compatible flow component or render an approved static equivalent with a text explanation; verify all three locales. Do not assume Mermaid is enabled: the inspected package manifest and configuration do not declare it.
- Preserve exact approved content, headings, version and effective date; no placeholder values or drafting notes. Verify localized internal links, canonical and alternate-language URLs, sitemap inclusion, footer visibility and mobile wrapping. Decide with counsel whether a separate Safety Center website privacy notice is needed: its actual processing may differ from the trading interface.
- UI team may add typed legal route keys in safetyCenter.ts only after the route contract is confirmed and pages are live. Maintain the existing English fallback for unsupported locales, disclose fallback where appropriate, and separately implement any required acceptance/version recording under technical governance.

## Gates and sequence for effective instruments

1. PO/operator confirms actual entity, contacts, markets and service scope. CTO/operations verifies factual disclosures, including site and trade-interface data practices. Counsel reviews and PO approves the final instruments; independent review and translation sign-off required.
2. Freeze the legal source revision; compare all nine files and record exact blob identifiers. No unresolved placeholders.
3. Reconcile existing Safety Center PRs and editorial automation; prepare one bounded publication PR in the site repository. Do not mix unrelated changes.
4. Exact-head site CI: npm run build, npm run test:knowledge, npm run check:publication; extend publication and browser checks for nine routes, localized footer, legal links, diagram accessibility, and non-regression. Confirm no inadvertent appearance in educational content indexes. Human visual and accessibility review remains necessary.
5. Obtain explicit PO publication authorization and applicable repository approval. Only then merge. The inspected build workflow deploys on main, not PRs; merging therefore activates the publication pipeline.
6. Verify merged main deployment, live production smoke, all nine public URLs, effective version/date and locale switching; record deployment SHA and runs. Coordinate UI links after verification. Retain prior versions; if a defect is found, follow approved correction/rollback process without erasing the historical record.

No site changes, merge, deploy, live route claims or UI behavior changes are made by this handoff.

## Diagram adaptation and accessibility — lot 11

Source review at legal HEAD `d034c195439f6fb31c003399189749be35bdc415`: the three risk diagrams have identical normalized node/edge topology after replacing quoted labels; each has a localized text alternative explicitly preserving the required settlement authorization on both disputed and non-disputed paths. This is a structural comparison, not a Mermaid parser or browser rendering test.

The Safety Center at baseline 13d2529fd78d0a306b7c0c5d0f23aad4858a7874 already has [SafetyFlow](https://github.com/sails-protocol/Sails-P2P-Safety-Center/blob/13d2529fd78d0a306b7c0c5d0f23aad4858a7874/src/components/SafetyFlow.js), registered through MDXComponents. Its CSS provides responsive numbered ordered-list cards, not a branching graph engine. Reuse the visual vocabulary if helpful, but do not flatten the dispute or confirmation branches into an unconditional linear sequence. Use the approved localized text equivalent with any graphic. Check mobile/desktop, dark/light, keyboard and assistive reading order; verify both authorization and unconfirmed/recovery branches are visible. Extend existing accessibility-smoke tests to all nine routes and retain human review. No browser rendering or WCAG conformance claim is made here.

## Publication reconciliation — 2026-12-06

- Safety Center [#41](https://github.com/sails-protocol/Sails-P2P-Safety-Center/pull/41) merged at `dc87836f05707ec76b6df6f7e13a5d5e6f8f8cf5`. Nine v0.7 localized pages published solely as non-effective review previews. Build/deploy [47558790024](https://github.com/sails-protocol/Sails-P2P-Safety-Center/actions/runs/47558790024) and production smoke [47558917080](https://github.com/sails-protocol/Sails-P2P-Safety-Center/actions/runs/47558917080) succeeded; EPM reported nine HTTP checks in Protocol #871 comment 7444864233. Auditor reconciled that attributed evidence in comment 7444963329. No effective date or acceptance authorized.
- Safety Center [#42](https://github.com/sails-protocol/Sails-P2P-Safety-Center/pull/42) merged at `d21f202e7317eae7b70968d8044cc9b976231c2b`. Educational privacy guide in three languages; build/deploy [47571193086](https://github.com/sails-protocol/Sails-P2P-Safety-Center/actions/runs/47571193086), dedicated browser/diagram/accessibility checks [47571193066](https://github.com/sails-protocol/Sails-P2P-Safety-Center/actions/runs/47571193066), general production smoke [47571338238](https://github.com/sails-protocol/Sails-P2P-Safety-Center/actions/runs/47571338238) SUCCESS. Individual public guide URL verification remains separate and pending; no independent human accessibility certification claimed.
- The source privacy v0.8 candidate is not deployed. Preserve the existing preview notices and approved UI linking policy. The actual controller, legal contact, processing/retention facts, counsel, independent review and effective-release approval remain mandatory. No new merge or publication authorization follows from this record.

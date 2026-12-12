# AUD-PUB-006 — publication architecture and migration review

Status: review candidate; not deployment authorization. PO direction 2026-12-07. Main basis `a6d413c99ea59ab17b76e75e1b56932284228c37`; historical #845 candidate `52798c344c2652ff13877e35fb1799ec35da0d83` remains intact and is still the live GitBook sync source. Technical documentation repository `sails-protocol/sails-protocol-docs` inspected at `643f859184fcdd252d026c484929bd040008115d`: docs.json already covers getting started, SDK, integrations, AI agents, concepts and API. Mintlify live connector unavailable; no live URL, deployment or page inventory asserted.

## Ownership and release gates

- GitHub main governs content; Mintlify is official technical delivery for developers/AI; GitBook is institutional and conceptual. Technical source repo is a projection, not independent protocol authority. Cross-link verified live URLs after deployment readback.
- Curated GitBook navigation: 34 existing canonical pages, plus welcome and source links. Keep all other canonical files on GitHub. Existing redirect config retained byte-for-byte as migration evidence pending route/import validation; do not publish until old routes have working destinations and off-navigation behavior is checked.
- Preserve all current Mermaid and Archify sources and assets. New welcome Mermaid is explanatory; parser/render/accessibility validation pending. The candidate updates the Archify catalog and adds a Gen-1 signing-boundary card to the existing dispute sequence; two additional explanatory Mermaid flows cover destination authority and transport fallback. Existing pinned evidence revisions are retained; renderer and semantic review remain pending. Review source links and actual rendering on each platform.
- Historical #845: 159 paths inventoried; 4 navigation/config files re-scoped or preserved; 129 description-only candidates held for selective reuse; 26 residual candidates have been individually compared and candidate edits prepared, subject to final acceptance and routing (technical corrections to canonical source / Mintlify, institutional to GitBook, stale claims discarded with evidence). No historical patch is silently approved; prior commit retains every correction. Current main files are not overwritten by historical text. No change to technical repo or production sync.
- Before integration: reconcile residual rows, verify link coverage and legacy redirects, check Markdown/Mermaid/Archify render and exact-head CI; independent GK review and EPM serialized queue. Before publishing: verify GitBook source target is canonical main and Mintlify deployment source, validate live URLs and cross-references, and confirm no existing platform is disabled. VPS priority preserved.

## Consolidated review checkpoint — 2026-12-12

Candidate content before this ledger update: `36bb0cf1efee9ba34b8f1ce2597a479f49a18acb`. Main inspected: `a5bfb840a3581f1d231dc6b12eb9a9ab7d318db6`. Comparison against common ancestor `a6d413c99ea59ab17b76e75e1b56932284228c37`: 228 main-side paths, 32 candidate-side paths, five overlaps (API_REFERENCE, BACKLOG, DEPLOYMENT, ROADMAP, SECURITY_MODEL). All five were read on both revisions; line-set comparison showed the intended API contract, metadata, boot-safety and economic wording deltas. This is not a merge simulation or conflict-free proof. 26/26 residual paths have candidate edits; 129 description-only paths remain historical, not required wholesale imports. Gen-2 arbitration amendments remain a separate draft under financial and independent review and must not be inferred from this candidate.

Integration remains blocked pending a current-main composition check, exact-head CI and GK review, renderer and route/link verification, and EPM-controlled transition of the existing public GitBook sync. Do not merge the historical #845 branch wholesale.

## Navigation and legacy-route checkpoint — 2026-12-12

Static source inspection at `bb28d9113d4d2955451ee331be7ea64a6def7568`: SUMMARY.md contains 35 distinct relative Markdown destinations (welcome plus 34 pages), no duplicate relative destinations, and four external source/evidence links. The preserved .gitbook.yaml contains 284 legacy redirect entries: 60 target paths listed in SUMMARY.md and 224 target paths outside the curated navigation. This is a migration-risk inventory, not proof of broken links: off-navigation import and redirect behavior must be tested in a non-public GitBook preview before changing live sync. Do not delete redirects or restore all technical pages to the institutional navigation solely to make this count zero. Each legacy route must resolve to an appropriate verified destination; canonical GitHub content remains retained. The live Mintlify target and cross-surface route mapping are still unverified. No sync or publication change.

## Residual inventory (candidate edits prepared; independent acceptance pending)

- `docs/00-INDEX.md` (+12/−8)
- `docs/API_REFERENCE.md` (+8/−2)
- `docs/BACKLOG.md` (+6/−0)
- `docs/DATABASE.md` (+13/−4)
- `docs/DEPLOYMENT.md` (+23/−9)
- `docs/ECOSYSTEM_INTEGRATIONS.md` (+11/−6)
- `docs/GETTING_STARTED.md` (+22/−3)
- `docs/NODE_ARCHITECTURE.md` (+7/−3)
- `docs/PARTNER_BETA_INTEGRATION_REALITY.md` (+7/−0)
- `docs/PROTOCOL_ECONOMY.md` (+16/−3)
- `docs/REFERENCE_IMPLEMENTATIONS.md` (+9/−3)
- `docs/ROADMAP.md` (+21/−7)
- `docs/SCHEMAS_RELEASE.md` (+7/−1)
- `docs/SDK_GUIDE.md` (+11/−1)
- `docs/SECURITY_MODEL.md` (+11/−2)
- `docs/STATE_LIFECYCLE_DISCOVERY.md` (+7/−0)
- `docs/TRANSACTION_WALKTHROUGH.md` (+19/−4)
- `docs/WDK_FUND_MOVING_OPERATIONS_SAFETY.md` (+7/−0)
- `docs/architecture/README.md` (+48/−27)
- `docs/engineering/AI_SESSION_ONBOARDING.md` (+8/−4)
- `docs/engineering/README.md` (+9/−3)
- `docs/whitepapers/README.md` (+9/−5)
- `docs/whitepapers/SAILS_P2P_TRADING_SDK_PAPER_VISUALS.md` (+7/−3)
- `docs/whitepapers/SAILS_PROTOCOL_WHITEPAPER_VISUALS.md` (+7/−3)
- `docs/whitepapers/SAILS_TECHNICAL_PAPER_VISUALS.md` (+9/−5)
- `docs/whitepapers/assets/README.md` (+9/−4)

## Description-only candidates (retained in historical revision, selective reuse pending)

- `docs/ADAPTIVE_EXECUTION_CAPABILITY_ROUTING.md`
- `docs/API.md`
- `docs/API_STABLE.md`
- `docs/ARCHITECTURE.md`
- `docs/ASSET_SETTLEMENT_RAIL_ARCHITECTURE_DISCOVERY_2026-09-12.md`
- `docs/AUTHORITY_MODEL_DISCOVERY.md`
- `docs/BUSINESS_RULES_DISCOVERY.md`
- `docs/CODE_STYLE.md`
- `docs/CONDITION_ALGEBRA_CONFORMANCE_EVIDENCE.md`
- `docs/CORE_ARCHITECTURE.md`
- `docs/CORE_IMPLEMENTATION_ARCHITECTURE.md`
- `docs/CORE_TRANSITION_RECORD.md`
- `docs/CROSS_LAYER_SEMANTIC_CONTRACT_AUDIT.md`
- `docs/CRYPTOGRAPHIC_MODEL.md`
- `docs/DATA_RETENTION_INVENTORY.md`
- `docs/DAY0_COMPLETENESS_COLD_SWEEP.md`
- `docs/DAY0_MULTI_OPERATOR_NETWORK_ARCHITECTURE_DISCOVERY.md`
- `docs/DESTINATION_AUTHORITY_ARCHITECTURE.md`
- `docs/DEVELOPER_JOURNEY.md`
- `docs/DOCKER_IMPROVEMENTS.md`
- `docs/DURABLE_PROTOCOL_TRUTH_EVIDENCE.md`
- `docs/DX_REVIEW.md`
- `docs/ENGINEERING_GOVERNANCE.md`
- `docs/EXAMPLES.md`
- `docs/EXTERNAL_EXTENSIBILITY_PRECEDENT_CONSOLIDATION.md`
- `docs/F32_PARTY_ABSENCE_LIMITATION.md`
- `docs/FOUNDATIONAL_RULES_STANDARDS_INVENTORY.md`
- `docs/GITHUB_PROJECT.md`
- `docs/GOVERNANCE.md`
- `docs/HANDOFF.md`
- `docs/IDENTITY_ARCHITECTURE_DISCOVERY.md`
- `docs/M8_DISPATCH_GATE_FINDINGS.md`
- `docs/MAINNET_MULTISIG_PROOF.md`
- `docs/MARKET_ENTRY_AUTHENTICATION_BOUNDARY.md`
- `docs/MINIMUM_BLOCKING_DECISIONS_PRODUCT_UI_RETURN.md`
- `docs/NORTE_FIXO.md`
- `docs/P2P_PRODUCT_JOURNEY.md`
- `docs/PARTNER_WALLET_INTEGRATION_IDENTITY_CONTINUITY.md`
- `docs/PHILOSOPHY.md`
- `docs/POLICY_ELIGIBILITY_RISK_DISCOVERY.md`
- `docs/PORTABLE_SIGNED_OFFERS_EVIDENCE.md`
- `docs/PRE_STATE_LIFECYCLE_DECISION_GATE.md`
- `docs/PRINCIPLES.md`
- `docs/PRODUCTION_READINESS_FIXES.md`
- `docs/PRODUCTION_READINESS_REVIEW.md`
- `docs/PRODUCT_INTERACTION_MODEL.md`
- `docs/PRODUCT_TRUTH_SWEEP_2026-09-10.md`
- `docs/PRODUCT_UI_REALITY_RETURN.md`
- `docs/PROJECT_CONTEXT.md`
- `docs/PROTOCOL_INVARIANTS.md`
- `docs/PROTOCOL_SPECIFICATION.md`
- `docs/PROVIDER_SUBSTITUTION_INVARIANCE_EVIDENCE.md`
- `docs/QVAC_SDK_CAPABILITY_DELTA_REVIEW.md`
- `docs/RECOVERY_RECONCILIATION_CONFORMANCE_EVIDENCE.md`
- `docs/RELATORIO_PERFORMANCE.md`
- `docs/SAILS_DESIGN_LANGUAGE.md`
- `docs/SAILS_MARKET_DESIGN_DIRECTION.md`
- `docs/SAILS_MARKET_DISTRIBUTION_FLYWHEEL.md`
- `docs/SAILS_NODE_SHARED_LIQUIDITY_DISCOVERY.md`
- `docs/SAILS_PROTOCOL_ANATOMY.md`
- `docs/SDK_FAMILY_RELEASE_GOVERNANCE.md`
- `docs/SDK_RELEASE.md`
- `docs/SDK_usecases.md`
- `docs/SEMANTIC_KERNEL.md`
- `docs/SYSTEM_COHERENCE_INTEGRATION_AUDIT.md`
- `docs/SYSTEM_DESIGN.md`
- `docs/TECHNICAL_DEBT_AUDIT.md`
- `docs/TEST_HARNESS_RELIABILITY.md`
- `docs/THREAT_MODEL.md`
- `docs/TODO.md`
- `docs/TRADE_COMMITMENT_V2.md`
- `docs/TRUST_BOUNDARY.md`
- `docs/WDK_UNKNOWN_OUTCOME_RETRY_SAFETY.md`
- `docs/adr/ADR-001-day0-multi-operator-network.md`
- `docs/adr/ADR-002-asset-settlement-rail-adapter-provider-architecture.md`
- `docs/adr/ADR-003-rail-scoped-arbitration-policy.md`
- `docs/adr/ADR-004-capability-grant-temporal-authority.md`
- `docs/adr/ADR-005-ruling-generation-economic-disposition-authority.md`
- `docs/adr/ADR-008-portable-identity-market-ownership.md`
- `docs/architecture/MARKET_SPACES/README.md`
- `docs/architecture/SAILS_SIGNING_FEDERATION/ENTREGA_A_GEN2_TAPROOT_SIGNING_FEDERATION.md`
- `docs/architecture/SAILS_SIGNING_FEDERATION/README.md`
- `docs/architecture/UNIVERSAL_SETTLEMENT_ARCHITECTURE_STUDY_01.md`
- `docs/engineering/INTELLECTUAL_ENGINEERING_REFERENCES.md`
- `docs/engineering/POST_MASTER_BACKLOG_EXECUTION_QUEUE.md`
- `docs/engineering/SAILS_ENGINEERING_PHILOSOPHY.md`
- `docs/engineering/SAILS_NATIVE_EXECUTION_ARCHITECTURE.md`
- `docs/engineering/SATSAILS_ENGINEERING_METHODOLOGY.md`
- `docs/engineering/SATSAILS_ENGINEERING_PRINCIPLES.md`
- `docs/governance/MERGE_AUTONOMY_POLICY.md`
- `docs/governance/PROJECT3_README_HISTORY.md`
- `docs/governance/SOLO_MAINTAINER_TRANSITION_PROPOSAL.md`
- `docs/product/IDENTITY_PORTABILITY_REQUIREMENTS.md`
- `docs/product/PRODUCT_REQUIREMENTS_REGISTRY.md`
- `docs/product/UI_BACKEND_GAPS.md`
- `docs/rfcs/00-INDEX.md`
- `docs/rfcs/RFC-001-participant-model.md`
- `docs/rfcs/RFC-002-transport-provider.md`
- `docs/rfcs/RFC-003-proof-primitive.md`
- `docs/rfcs/RFC-004-negotiation-state-machine.md`
- `docs/rfcs/RFC-005-capability-model.md`
- `docs/rfcs/RFC-006-openproof-module-and-packages.md`
- `docs/rfcs/RFC-007-real-world-p2p-requirements.md`
- `docs/rfcs/RFC-008-verifiable-timestamps-and-chained-timeline.md`
- `docs/rfcs/RFC-009-decimal-precision-for-financial-fields.md`
- `docs/rfcs/RFC-010-durable-event-store.md`
- `docs/rfcs/RFC-011-p2p-reconciliation.md`
- `docs/rfcs/RFC-012-intent-validation-and-coordination.md`
- `docs/rfcs/RFC-013-capability-registry-and-wallet-adapter.md`
- `docs/rfcs/RFC-014-capability-registry-enforcement.md`
- `docs/rfcs/RFC-015-dual-authorization-escrow-release.md`
- `docs/rfcs/RFC-016-qvac-crypto-native-agent-boundary.md`
- `docs/rfcs/RFC-017-timeline-and-social-engineering-agent.md`
- `docs/rfcs/RFC-018-intent-as-canonical-trade-entry-point.md`
- `docs/rfcs/RFC-019-settlement-custody-reference-vs-normative.md`
- `docs/rfcs/RFC-020-non-custodial-evm-settlement.md`
- `docs/rfcs/RFC-021-market-based-arbitration-and-payment-trust.md`
- `docs/rfcs/RFC-022-lightning-substrate-reputation.md`
- `docs/rfcs/RFC-023-qvac-negotiated-trade-proposal.md`
- `docs/rfcs/RFC-024-generation-2-bitcoin-settlement-candidate.md`
- `docs/rfcs/RFC-DRAFT-paykit-pubky-payment-discovery.md`
- `docs/security/SYBIL_MITIGATION.md`
- `docs/whitepapers/MARKETING_WHITEPAPER.md`
- `docs/whitepapers/PROTOCOL_PAPER.md`
- `docs/whitepapers/SAILS_P2P_TRADING_SDK_PAPER.md`
- `docs/whitepapers/SAILS_PROTOCOL_WHITEPAPER.md`
- `docs/whitepapers/SAILS_TECHNICAL_PAPER.md`
- `docs/whitepapers/SDK_PAPER.md`
- `docs/whitepapers/TECHNICAL_WHITEPAPER.md`

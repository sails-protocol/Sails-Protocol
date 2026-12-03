---
description: "Approved progressive engineering strategy for TypeScript, native execution targets and semantic equivalence; not an adoption authorization."
---

# Sails Native Execution Architecture (SNEA)

> **Status:** Approved strategic directive — progressive implementation.
> **Version:** 1.0 (initial documentary proposal, 2026-11-28).
> **Decision:** CTO 31, SNEA-DOC-001; [EPM assignment](https://github.com/sails-protocol/Sails-Protocol/issues/125#issuecomment-7249646417).
> **Evidence baseline:** main b323fb2afea89082cb329ed3082ad8e4573126b2.
> **Scope:** engineering strategy for the maintained Sails implementation, not a new protocol constitution. No implementation, merge, deployment, release or homologation is authorized by this document.

## 1. Philosophy

**Single Language, Multiple Targets, One Semantics.**

TypeScript is the canonical source language for the maintained Sails implementation, not the normative authority of the protocol. Independent conformant implementations in any language remain legitimate. The Semantic Kernel, Core Architecture, Core Implementation Architecture, accepted ADRs/RFCs and public semantic profiles govern meaning. Prefer proven compilers, runtimes and native libraries over maintaining parallel first-party Go, Rust or C++ implementations when existing technology meets the requirements. Exceptions require a bounded CTO decision supported by evidence.

## 2. Permanent principles

| Principle | Engineering consequence |
|---|---|
| TypeScript First | Maintain one primary source and minimize duplicated business logic. |
| Native Performance | Exploit proven native components where measured benefits justify their cost. |
| Market-Proven Engineering | Learn from maintained upstream systems; evaluate licenses, security, fit and lifecycle. |
| Multiple Compilation Targets | Keep target-specific packaging and interfaces outside semantic rules. |
| Runtime Independence | Keep Pure Core free of runtime, persistence and transport assumptions. |
| Semantic Equivalence | Require identical authorized meaning and canonical outputs across accepted targets. |
| Non-Custodial First | Do not move participant signing authority or financial secrets to an operator to gain speed. |
| Minimum Complexity | Prefer the smallest sufficient implementation and dependency surface. |
| Performance by Evidence | Measure against reproducible baselines; never extrapolate upstream benchmarks to Sails. |

## 3. Market precedents

Official sources, reviewed as documentary references; upstream capabilities are not Sails implementation evidence.

| Organization | Documented precedent | Sails hypothesis (not homologated) |
|---|---|---|
| Microsoft | [TypeScript 7 native Go compiler](https://devblogs.microsoft.com/typescript/announcing-typescript-7-0/) and [6.0 transition](https://devblogs.microsoft.com/typescript/announcing-typescript-6-0/). Native compiler and temporary coexistence with traditional compiler APIs. | Faster build/typecheck, subject to tool compatibility. |
| Tether | [WDK](https://docs.wdk.tether.io/overview/about/) modular wallet toolkit; [QVAC SDK](https://docs.qvac.tether.io/sdk/) local/P2P AI across runtimes. | Reuse wallet integrations and local inference without transferring authority. |
| Holepunch | [Bare](https://docs.pears.com/bare/) embeddable JS runtime; [Pear](https://docs.pears.com/) P2P application platform and [P2P primitives](https://docs.pears.com/p2p/). | Specialized runtime and transport boundaries. |
| Shopify | [Functions WebAssembly ABI](https://shopify.dev/docs/apps/build/functions/programming-languages/webassembly-for-functions) for bounded business logic. | Portable, isolated evaluation of selected pure rules; ABI/toolchain selection remains open. |
| Cloudflare | [Workers WebAssembly](https://developers.cloudflare.com/workers/runtime-apis/webassembly/) supports WASM modules in a specialized execution environment. | Evaluate constrained portable execution, not deployment to Cloudflare by implication. |
| Bun | [Bundler documentation](https://bun.com/docs/bundler) and [single-file executable documentation](https://bun.com/docs/bundler/executables). | Evaluate selective runtime and packaged executables; packaging is not proof of native machine-code compilation of all JS. |
| Figma | [Engineering article: building Code Layers](https://www.figma.com/blog/building-figmas-code-layers/) (reference supplied in CTO research; direct article retrieval blocked during this review). | Study integration of TypeScript with native/WASM processing; precise precedent requires source readback before relying on it. |

Do not infer performance, security, compatibility or architecture equivalence from another organization's adoption. Prefer upstream solutions when the evidence supports reuse.

## 4. Technology boundaries

| Technology | Responsibility | Initial status |
|---|---|---|
| TypeScript | Maintained source language | Existing |
| TypeScript native compiler | Compilation/typecheck, not application execution | Approved staged adoption; see SNEA-001 |
| Node LTS | Principal reference runtime | Existing; deployment eligibility remains independently gated |
| Bare | Specialized embeddable runtime | Strategic direction; existing integration evidence must be reconciled per component |
| Bun | Alternative selective runtime | Candidate |
| AOT | Ahead-of-time compilation for bounded components | Candidate; no toolchain selected |
| WASM | Portable execution target with explicit host ABI | Candidate; no Sails Core WASM artifact approved |
| QVAC | Local AI processing within existing authority boundary | Existing bounded integration history; broader adoption not homologated here |
| Pear | P2P communication primitives | Existing bounded integration history; broader adoption not homologated here |

Compiler throughput, application startup, runtime throughput and tail latency are separate metrics. TypeScript 7 does not automatically compile the application into Go machine code. A single executable may embed a JS runtime; it is not necessarily AOT compilation of application logic. WASM does not automatically guarantee isolation, determinism or speed: imports, resource limits and numeric/cryptographic behavior must be checked.

### Diagram 1 — Source and compilation targets

Solid = existing reference path; dashed = approved direction or candidate, not implemented by this directive.

```mermaid
flowchart TD
  S[TypeScript source] --> T[Traditional compiler]
  T --> J[JavaScript output]
  S -. staged adoption .-> N[Native TS compiler]
  N -. JS output .-> J
  S -. toolchain to evaluate .-> A[AOT component]
  S -. toolchain to evaluate .-> W[WASM component]
  J --> R[Node reference runtime]
```

### Diagram 2 — Compiler versus runtime

```mermaid
flowchart LR
  subgraph Build
    T[TypeScript source] --> C[Current compiler]
    T -. candidate migration .-> N[Native compiler]
    C --> J[JS artifacts]
    N -.-> J
  end
  subgraph Execute
    J --> R[Node LTS]
    J -. compatibility gate .-> B[Bare]
    J -. candidate .-> U[Bun]
  end
```

### Diagram 3 — Hybrid execution direction

```mermaid
flowchart TD
  M[Modules and committed semantic inputs] --> C[Pure Core]
  C -->|Semantic result| R[Node Runtime]
  R -->|Commit then dispatch| P[Providers]
  R -. bounded integration .-> Q[QVAC local inference]
  R -. specialized runtime .-> B[Bare]
  B -. P2P boundary .-> H[Pear]
  C -. candidate equivalent target .-> W[WASM or AOT]
  P -. attributed execution report .-> C
```

Solid edges describe normative responsibility, not universal implementation or production readiness of every rail. Dashed edges denote the SNEA adoption scope; existing bounded QVAC/Pear integrations are not denied. QVAC and transport do not acquire economic authority.

## 5. Multi-Wallet-Kit independence

Keep your wallet stack. Plug into Sails. WDK, BDK, LDK, Breez, Spark and EVM, TRON, Solana and TON ecosystem integrations are strategic targets, not a list of published packages or homologated rails. Wallet kits and networks are different categories. Preserve [RFC-013](../rfcs/RFC-013-capability-registry-and-wallet-adapter.md), [ADR-002](../adr/ADR-002-asset-settlement-rail-adapter-provider-architecture.md) and [Issue #86](https://github.com/sails-protocol/Sails-Protocol/issues/86).

WalletAdapter exposes wallet capabilities; CustodyProvider concerns control of financial keys/assets; SettlementProvider executes authorized settlement. No equality between those roles is implied. A kit's self-custody capabilities do not prove that a particular deployment preserves user control. Historical WDK_USDT_EVM with server-side seed is not evidence of self-custody and remains ineligible for non-custodial production. No rail eligibility changes here.

### Diagram 4 — Wallet-kit independence

```mermaid
flowchart TD
  K[Wallet kit or wallet stack] -. integration target .-> A[WalletAdapter]
  A --> S[SDK integration boundary]
  S --> R[Runtime]
  R --> P[SettlementProvider]
  K -. independent custody assessment .-> C[CustodyProvider role]
  P --> E[External settlement mechanism]
```

CustodyProvider is a distinct responsibility, not a claim that a new mandatory interface or component has been implemented.

## 6. Mandatory acceptance properties

Each target must preserve self-custody, semantic equivalence, exact economic arithmetic, cryptographic compatibility, state machines and public contracts. Reuse the language-neutral [conformance material](../../conformance/README.md); require differential and adversarial tests, reproducible benchmarks and build-chain security/provenance. Include canonical bytes/digests, signatures and rejection cases, rounding and overflow, invalid transitions, recovery/idempotency and authorization boundaries. Test target-specific host imports and failure behavior. Never interpret matching outputs on a few fixtures as universal equivalence or independent implementation certification.

Record toolchain and dependency versions, source SHA, platform, artifact digest, build inputs, reproducibility, provenance and known limitations. Benchmarks must identify workload, hardware, warm/cold runs, repetitions, latency distribution, throughput, memory and baseline; separate build metrics from runtime metrics. No performance threshold is approved here.

### Diagram 5 — Conformance harness

```mermaid
flowchart TD
  N[Normative semantics and profiles] --> V[Existing language-neutral vectors]
  V --> H[Reference evaluation]
  V -. proposed target harness .-> T[Candidate evaluation]
  H --> D{Compare canonical outputs and refusals}
  T -.-> D
  D -->|Mismatch| F[HOLD]
  D -->|Match| G[Further adversarial and runtime gates]
  G --> R[Independent review and CTO decision]
```

Candidate harness extensions are obligations, not claims of existing cross-target certification.

## 7. Adoption roadmap

| Mission | Initial state | Evidence / next gate |
|---|---|---|
| SNEA-001 TypeScript Native Compiler Adoption | A inventory complete; B authorized after DEP-024; C/D pending | CTO 31; #414 HOLD; exact compatibility and dependency gates |
| SNEA-002 QVAC, Bare and Pear | Strategic direction; bounded existing QVAC/Pear work must be reconciled | RFC-016, QVAC capability delta review; no new adoption approval |
| SNEA-003 AOT Native Execution | Candidate, implementation not established | Identify bounded target and toolchain, then seek authorization |
| SNEA-004 Sails Core WASM | Candidate, implementation not established | ABI, canonical semantics and differential harness |
| SNEA-005 Bun Runtime | Candidate, implementation not established | Select bounded workloads and compatibility gates |
| SNEA-006 Native Performance Benchmark | Planned; no SNEA benchmark results established | Reproducible baseline and candidate-specific measurements |

No sequence among 002–006 is newly authorized here. Do not interrupt CTO-RECON-01 or critical missions.

### SNEA-001 initial inventory

CTO 31 records TypeScript 5.9.3 and stage A complete. At the pinned repository baseline seven package manifests declare ^5.9.3: root plus six workspaces (five packages and the integration starter). Nine tsconfig.json files exist. The exact resolved lockfile version was not independently re-parsed in this documentary pass. Proposed path 5.9 → 6 → 7; keep temporary traditional compiler compatibility for dependent tooling. [#414](https://github.com/sails-protocol/Sails-Protocol/pull/414) is HOLD under DEP-047. Stage B is authorized but sequenced after DEP-024; C and D remain pending. DEP-024 completion was not independently established here. EPM must reconcile the live dependency register before entry.

### Diagram 6 — Adoption roadmap

```mermaid
flowchart TD
  A[001 A: inventory complete] --> G[DEP-024 prerequisite]
  G -. after verified closure .-> B[001 B: authorized and sequenced]
  B -. pending gates .-> C[001 C and D: pending]
  H[DEP-047 / 414: HOLD] -. preserve hold .-> C
  S[Approved strategic direction] -.-> M2[002 QVAC Bare Pear]
  S -.-> M3[003 AOT]
  S -.-> M4[004 Core WASM]
  S -.-> M5[005 Bun]
  S -.-> M6[006 Benchmarks]
```

## 8. Reconciliation and maintenance

This document owns SNEA strategy only. [System Design](../SYSTEM_DESIGN.md) routes architecture readers; [Core Architecture](../CORE_ARCHITECTURE.md) and [Core Implementation Architecture](../CORE_IMPLEMENTATION_ARCHITECTURE.md) own semantic and implementation boundaries; [Engineering Methodology](SATSAILS_ENGINEERING_METHODOLOGY.md) owns engineering process; [SDK Guide](../SDK_GUIDE.md) owns integration guidance; [Roadmap](../ROADMAP.md) owns product sequencing; [Project Context](../PROJECT_CONTEXT.md), [README](../../README.md) and [Index](../00-INDEX.md) provide context/navigation. [Adaptive Execution Capability Routing](../ADAPTIVE_EXECUTION_CAPABILITY_ROUTING.md) owns capability routing, not compiler/runtime selection. [RFC-016](../rfcs/RFC-016-qvac-crypto-native-agent-boundary.md) governs the QVAC boundary.

For each SNEA mission, record documentary impact and, after each homologation, append decision reference, implementation scope, exact SHA/PR, evidence, benchmark artifacts, limitations, homologation state and affected diagrams. Distinguish approval, implementation, validation, integration, homologation and actual availability. Only independently evidenced properties enter the Day 0/Beta differentiator catalogue.

| Revision | Decision | Implementation evidence | Homologation |
|---|---|---|---|
| 1.0 initial | CTO 31 / SNEA-DOC-001 | Baseline inventory; no new implementation | Not granted |

## 9. Governance and BACKLOG DELTA

EPM coordinates and tracks ownership; Documentary Auditor authors/reconciles text and diagrams; GK-2 reviews documentary scope; GK-1 reviews custody, protocol and security claims; CTO decides architecture and adoption. Archify is a separate PR; validate every field against pinned schema (including length limits) before review, then independently verify Pages/render after authorized integration. No implementation, merge, deploy, publication, dependency upgrade or gate closure is authorized by this document.

BACKLOG DELTA: SNEA strategic obligations 001–006 recorded; maintain live operational tracking under existing EPM controls and Issue #125, avoid duplicates. DEP-024 sequencing and DEP-047 HOLD are preserved. Project #3 synchronization requires EPM readback; not claimed complete by this document.

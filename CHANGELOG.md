# Changelog

All notable changes to this project will be documented in this file.

> **Current-truth note (2026-09-19):** This changelog is a historical change record, not an architecture or production-readiness authority. For current system truth, start with `README.md`, `docs/PROJECT_CONTEXT.md`, `docs/SYSTEM_DESIGN.md`, governing ADR/RFC/specification documents, and live GitHub Issues/Project state. Older entries below may describe implementation states that were true when recorded but have since evolved.

### September 2026 — current development highlights

- Current pre-v1 SDK source/package line is **0.2.0** for `@satsails/p2p-schemas`, `@satsails/p2p-trading-sdk`, and `@satsails/sdk-react`; publication/release claims remain governed by release evidence rather than this changelog alone.
- Added `docs/SYSTEM_DESIGN.md` as the consolidated current system-level technical map and aligned the repository entry path around it.
- Reconciled the canonical Protocol Whitepaper, Technical Paper, and P2P Trading SDK Paper with current institutional truth.
- Froze the current Capability Authority and Economic Disposition Authority architecture through ADR-004 / ADR-005 and continued path-specific hardening.
- Hardened production eligibility so protocol-representable settlement mechanisms do not silently become deployment-eligible.
- Hardened OpenProof/evidence authorization boundaries and direct trade-evidence bundle access.
- Established explicit distinctions between participant/economic identity, transport/communication identity, wallet funds authority, and optional external identity interoperability.
- Institutionalized the Day-0 multi-operator/shared-market target and the distinction between open/public and private/permissioned market contexts without redefining protocol semantics.
- Completed repository current-truth reconciliation across primary and specialized documentation.
- Production EvidenceProvider durability/provenance, cross-evidence integrity, upload controls, and remaining Day-0 production owners remain active under dedicated Issues; this changelog does not round active work up to completed readiness.


### Security
- **Role bootstrap for the migration image, DEP-022 work B part 1 (CTO 31 amendment 05, 2026-11-29).** The migration image (root Dockerfile stages `migrate-deps`/`migrate` and the distroless `migrate`)
  now also carries main's `scripts/db/bootstrap-roles.js`, `scripts/db/runtime-grants.sql` and the `pg` driver; the base image, its digest, the Node version and the serving image are untouched.
  Both migration entrypoints (`scripts/migrate-deploy.sh`, `deploy/self-host/distroless/migrate-deploy.mjs`) apply the runtime privilege matrix after the migrations when `MIGRATION_DATABASE_URL`
  is set (without it nothing changes). `scripts/docker-migrate-test.sh` bootstraps the roles first (idempotent) and migrates as `sails_migrator`; `scripts/docker-runtime-test.sh` boots the production
  image as `sails_runtime` and keeps a regression case that the same image still refuses a superuser connection. The kit itself (credentials, update flow, rollback) follows in part 2.
- **Migration lint reconciled with main and hardened, DEP-022 work A (CTO 31 amendments 04/05, 2026-11-29).** The chain's baseline predates 25 migrations of `main`; they are reconciled by a
  reviewed extension (`scripts/migration-lint.extension-20261129.json`: exact SHA-256 from `main` b323fb2a, mechanical class and an individual review each) instead of annotating applied
  SQL, which would change its checksum. The one historical duplicate timestamp is tolerated only as the identified pair bound to names and hashes; any other collision is blocked. The lint no
  longer lets an apostrophe in a `--` comment hide SQL, looks inside `DO` blocks and CTEs, and the compatibility probe still tests every reconciled migration. See `docs/MIGRATIONS.md`.
- **Distroless candidate gates, DEP-022 / CTO 31 (2026-11-29, draft chain, nothing promoted).** The distroless candidate chain now carries
  `.github/workflows/distroless-native-validation.yml`, with `scripts/qvac-model-completion-check.mjs` and `scripts/image-fs-scan.js` (first proven
  in the validation PR #554): a **native** amd64 and arm64 build (no QEMU), a real QVAC model load + chat completion + unload with the model
  size and SHA-256 verified before use, sandbox assertions that print the values they read (uid, capabilities, `NoNewPrivs`, read-only root
  filesystem, no network), and a scan for setuid/setgid files, shells and package managers that exits non-zero on any finding. A skipped, cancelled or
  never-started job (for example no arm64 runner) is **not** a pass. This does not make distroless the default image and does not authorize production use.
  The distroless workflows also run on every PR that touches their paths, whatever its base (the chain PRs are stacked), one run per PR; the amd64 image
  is built by both workflows (accepted cost). The Node version expected of the distroless image no longer comes from the root Dockerfile: it is
  pinned next to the base digest in `deploy/self-host/distroless/node-base.pin`, checked fail-closed by `scripts/distroless-expected-node.sh`
  (pin matches the Dockerfile base, the tested image is built on that exact base pulled by digest, and the pin equals the version the base declares in
  its metadata when it declares one), and compared EXACTLY with `process.version` by `runtime-image-checks.js`. The root Dockerfile and the production
  image version policy are unchanged.
  The production-image tests (`scripts/docker-runtime-test.sh`, `scripts/docker-migrate-test.sh`) no longer require the root Dockerfile to pin an exact `X.Y.Z`:
  each stage is validated against ITS OWN base digest through `security/node-base-attestation.list` and `scripts/production-expected-node.sh` (same
  fail-closed checks, and the base MUST declare a matching `NODE_VERSION`), and the version the container really runs is still compared EXACTLY.
  The attestation is never updated automatically. The two bases differ today (main production `dc26…` = 24.22.3, chain/migrate/distroless `55fb…`
  = 24.22.1); aligning them is DEP-032 and is NOT done here.
- **Image hardening, P3-R2 (2026-10-24).** `npm` and `corepack` (shipped by the Node base image, with HIGH
  advisories in their vendored `brace-expansion`, `undici` and `http-cache-semantics`) are removed from the final
  `runtime` and `migrate` stages; `scripts/runtime-image-checks.js` no longer needs `npm ls` (it walks the
  manifests from `/app`, fails on a missing or out-of-range dependency, and asserts npm/corepack are gone).
  `fast-uri` 3.1.8 -> 3.1.9 (two copies) and 4.1.5 -> 4.2.3 (four moderate/low advisories). Debian OS findings
  are not remediated by this change; see `docs/SELF_HOSTING.md`.
- **Continuous image security and migration controls (2026-10-24, P3-R3, draft).** Trivy now scans the server and migration
  images in CI (scanner pinned by digest, OS and Node packages, report uploaded as an artifact, plus a weekly independent
  re-scan). The gate starts in **observe** mode: it reports exactly what would fail (125 blocking findings on the #521 images)
  and exits 0; **no exception is registered** for any current finding. Prisma migrations are now linted and frozen by SHA-256,
  require a reasoned annotation when not additive, and are probed for compatibility with the previous server version on a
  throwaway database (`docs/MIGRATIONS.md`). Decision record: `docs/adr/ADR-006-self-host-image-security-and-migration-governance.md`;
  open items: `docs/SELF_HOST_ACCEPTANCE.md`. Self-hosting is still not approved for production.
- **Known HIGH/critical advisories removed from the shipped images (2026-10-23).** The server
  image carried `fastify 5.12.1` (authentication bypass via malformed URLs and three validation
  bypasses), `zod 4.4.3` (memory exhaustion on oversized constrained collections),
  `brace-expansion 5.0.9` and `source-map-js 1.2.1`; the migration image carried the Prisma CLI chain
  (`prisma`/`@prisma/config` 7.10.0, `mysql2 3.15.3`, `deepmerge-ts 7.1.5`). Now `fastify 5.12.7`,
  `zod 4.6.7`, `brace-expansion 5.0.12`, `source-map-js 1.2.2`, Prisma 7.10.1 (`mysql2 3.24.4`,
  `deepmerge-ts 8.0.2`); the example starter moves to `next 16.4.3`/`sharp 0.35.5`.
  `npm audit --omit=dev`: 10 findings -> 0. The CI image audit now also covers the migration image and
  `scripts/production-image-audit.exceptions.json` is empty (no advisory is excepted).

- **Issue #303 - Capability Authority is a production-eligibility invariant.** A
  `NODE_ENV=production` process now refuses to boot unless
  `ENFORCE_CAPABILITIES=true` exactly (dev/test/reference unchanged). Only canonical
  `(capabilityName, scope)` pairs (`trade-coordination`: `intent.created`,
  `intent.discovering`; `settlement`: `settlement.escrow.{released,refunded,split}`)
  can be registered; anything else is 400. SDK `capabilities.ensureCanonicalGrants()`
  added (run by the reference UI on login); `registerFromWallet()` deprecated
  (its old grant shape matched no gate). Self-issued grants remain the participant's
  own consent, not independent authorization. ADR-004/INV-08 amended.

- **Issue #302 — registration now requires proof of possession.** `POST
  /v1/identity/participants` requires `signature`: an Ed25519 signature over
  `sails-registration-proof-of-possession:v1:<challenge>:<displayName>` for a
  challenge from the new `POST /v1/identity/register-challenge`. Knowledge of a
  public key no longer allows squatting its canonical `User` row. Verification
  precedes consumption; the exact verified challenge is consumed atomically
  (reusing #301's `atomicCompareAndConsume`); `User.publicKey @unique` remains
  the independent final barrier. SDK: `create()` signs transparently;
  `createWithWallet()` and `registerChallenge()` added; `createWithPublicKey()`
  deprecated (cannot produce a proof). React: `useSailsIdentity().createWithWallet`.

### Added
- `docs/PRODUCTION_READINESS_FIXES.md` — a complete document with 22 fixes
  organized by priority (P0/P1/P2), each with file, exact line, and
  before/after code.
- `docs/TECHNICAL_DEBT_AUDIT.md` — an audit of invisible technical debt with
  45 items organized by impact (Critical/High/Medium/Low) and area
  (maintenance, scalability, onboarding, SDK, tests, modularization).
- `.github/workflows/ci.yml` — CI/CD with typecheck, tests, and build (Node 22).
- `SECURITY.md` — security policy and vulnerability reporting.
- `CODE_OF_CONDUCT.md` — community code of conduct.
- `SUPPORT.md` — support guide and communication channels.
- `.gitignore` updated — added `graphify-out/`, `GITHUB_ORGANIZATION.md`, `*.txt`.
- `CLAUDE.md` updated with Production Readiness audit status.
- `SailsClient.proof` module (`SailsProofModule`) with `assertClaim()`,
  `submitProof()`, `issueVerificationNonce()`, `verifyProof()`, and
  `getEvidenceBundle()` — now wired onto `SailsClient` as `client.proof`
  and exported from the public API.
- `Proof` and `Verification` types exported from `@satsails/p2p-trading-sdk`'s public API.
- `useSailsProof()` React hook in `@satsails/sdk-react` — TanStack Query-backed
  wrapper for all `SailsProofModule` methods (10 tests incl. error paths).
- `useSailsIdentity`, `useSailsLiquidity`, `useSailsReputation`,
  `useSailsCapabilities` React hooks.
- `useSailsLiquidityDiscover` React hook with customizable filter params.
- Expanded `useSailsLiquidity` hook — `book` and `match` now accept custom
  parameters via `UseSailsLiquidityOptions`.
- Settlement RFC-021 gap closures: `approveRelease()`, `getReleaseApprovals()`,
  `registerArbiter()`, `getArbiterProfile()` with `ArbiterProfile`,
  `ReleaseApproval`, `ReleaseApprovalsResult` types.
- `openp2p.reconcileTrade()` — RFC-011 client-side reconciliation.
- `reputation.getScoreByPeerId()` — RFC-021 peer-based score lookup.
- Prisma migrations: `20260807_init` (schema completo) e `20260807_add_indices`
  (Dispute.arbiterId+status, User.reputationScore).
- React hook tests: `useSailsTrade` (3 tests) and `useSailsTrades` (4 tests).
- Pagination on `GET /v1/reputation/leaderboard` (limit/offset).
- Pagination on `GET /v1/openp2p/chat/:tradeId/messages` (limit/offset).
- `CLAUDE.md` — document defining Claude Code's engineering role for this project.
- `config/index.ts`: `requiredInt()` helper for numeric env var validation
  (throws instead of silently returning NaN).
- `config/index.ts`: production guard for `mockSettlement` (warns when
  `mockEscrow=false` but `mockSettlement=true`).

### Changed
- `liquidity.discover()` and backend `getAggregatedOffers()` now return
  `{ offers, sources, total, hasMore }` with proper global pagination applied
  after aggregating and sorting across all providers.
- `docs/SDK_GUIDE.md` section 2 updated with all new method signatures.
- `package.json` scripts: `db:migrate` now uses `prisma migrate deploy`;
  added `db:migrate:dev` for development.
- `docker-compose.yml`: migrate service uses `prisma migrate deploy`.
- `GET /v1/reputation/leaderboard` response: now returns
  `{ items, total, hasMore, nextOffset }` instead of a bare array.
- `GET /v1/openp2p/chat/:tradeId/messages` response: now returns
  `{ items, total, hasMore, nextOffset }` instead of a bare array.
- `identity.routes.ts`: `publicKey` now validates 64-character hex via regex.
- `trade.routes.ts`: `listTradesSchema` now has `limit` (1-100) and `offset` (>=0) bounds.
- `chat.routes.ts`: `sendMessageSchema` now has `content.max(10000)` and `msgType` as an enum.
- `settlement.routes.ts`: `createEscrowSchema.asset` now uses `z.enum(...)` instead of `z.string()`.
- `settlement.routes.ts`: `disputeSchema.evidence` now validates against a typed schema.
- `liquidity.service.ts`: removed 3 unnecessary `as any` casts (input was already typed).
- `config/index.ts`: `mockEscrow`/`mockSettlement` now case-insensitive.
- `config/index.ts`: removed duplicate `config.server` (identical to `config.app`).
- `proof.service.ts`: removed redundant `as any` on `verdict` (already typed as `'ACCEPTED' | 'REJECTED'`).
- `proof.service.ts`: replaced `as any` with `as unknown as Prisma.InputJsonValue` for JSON fields.
- `liquidity.routes.ts`: replaced `as any` with `as AssetType` in 3 places.
- `dispute.service.ts`: replaced `dispute.status as any` with `as DisputeStatus`.
- `settlement.routes.ts`: removed redundant `as any` on `body.paymentMethod` (already typed by the Zod schema).
- `routes.test.ts`: fixed 14 pre-existing reputation tests (publicKeys now valid hex, pagination limits respected, assets use a valid enum).
- `escrow.service.ts`: extracted `initiateSignatureCollection()` — eliminates ~180 lines of duplication across `initiateRelease/Refund/Split`.
- `auth.ts`: added `AuthenticatedRequest` interface — eliminates 25 `(request as any).participantId` casts across 9 route files.
- `client.ts` (SDK): extraído `requireWallet()` — elimina boilerplate repetido em 5 métodos.

### Fixed
- `trade.mock.ts` `ReputationScore` missing `total`/`tradeScore`/`volumeScore`/
  `settlementScore`/`disputeRate`/`cumulativeFeesObserved` fields caused
  TypeScript errors in dependent tests.
- `StatusBadge.tsx` missing `SPLIT` escrow status.
- `liquidity.service.ts`'s `getAggregatedOffers()` had the sort comparator
  reversed for both BUY and SELL sides — BUY offers were sorted ascending
  (lowest bid first) instead of descending (highest bid first); SELL offers
  were sorted descending (highest ask first) instead of ascending (lowest
  ask first). Corrected to standard order-book convention.
- `routes.test.ts` dispute config-error tests expected 400 (ValidationError
  from `getDisputeService()` with empty `TRUSTED_ARBITRATORS`) but got 404
  due to `.env`'s `TRUSTED_ARBITRATORS=k6-test-arbiter` setting. Fixed by
  clearing `process.env.TRUSTED_ARBITRATORS` before config import — dotenv
  does not override existing env vars.
- **CRITICAL**: `event-bus.ts` `SocialEngineeringRiskDetectedEvent.pattern`
  union tinha `| string` que colapsava todo o mapa de eventos tipados para
  `string` genérico — removido.
- `escrow.service.ts`: adicionado null check antes de chamar `provider.finalizeSplit!`.

### Security
- **`escrow.service.ts`'s `createEscrow()` had no membership check at
  all** — any authenticated participant could create an escrow against
  ANY trade, with attacker-chosen `type`/`lockedAmount`/`asset`. Since
  `Trade.escrowId` is set on the first successful call and a trade can
  only ever have one escrow, this let a stranger permanently block the
  real parties from ever settling a trade they could merely
  guess/observe the id of. Fixed: requires `participantId`, checked
  against `trade.buyerId`/`trade.sellerId`.
- **`GET /v1/openp2p/trades/:id` and `.../trades/by-intent/:intentId`
  had no auth at all** — both include the trade's full message history
  and the seller's real payment details (`Offer.paymentDetails`).
  Anyone who merely guessed or leaked a trade UUID could read a
  stranger's negotiation and payment instructions. Fixed: `requireAuth`
  + buyer/seller check, same as every other trade-detail route.

### Fixed (2026-08-08, verify-then-fix sweep of accumulated uncommitted work)
- `packages/sails-sdk/src/client.ts` had literal dead code: an orphaned
  `if (!this.wallet) {...}` block floating in the class body right
  after `signMessage()`'s closing brace, left over from an old
  `getAddresses()` implementation. Never caught because
  `packages/sails-sdk` isn't covered by the root `tsconfig`'s
  `include` — `npx tsc --noEmit -p packages/sails-sdk` is a distinct
  check the root `npm run build` doesn't run. Consolidated into
  `getWalletAddresses()` + a shared `requireWallet()` helper.
- `Dockerfile` and `docker-compose.yml` both had a UTF-8 BOM and every
  apostrophe in every comment doubled (`''` instead of `'`) — an
  encoding-roundtrip artifact. Not cosmetic: the same corruption hit
  the `HEALTHCHECK`'s embedded JS one-liner in both files, turning
  `require('http')` into `require(''http'')` — invalid syntax that
  would have made the container's own health check fail permanently in
  production. Rewrote both files clean.
- `reputation.leaderboard()` and `openp2p.getMessages()` in
  `@satsails/p2p-trading-sdk` still typed their return as a bare array
  (`ReputationScore[]`/`Message[]`) after their backend routes had
  already moved to `{items, total, hasMore, nextOffset}` pagination —
  would have shipped broken against the real response shape. Fixed
  both, added `LeaderboardEntry`/`LeaderboardResult`/`PaginatedMessages`
  types.
- `tests/useSailsCapabilities.test.tsx` and
  `tests/useSailsLiquidity.test.tsx` (sdk-react) were written against
  an imagined API shape that doesn't match the real types
  (`granteeId`/string `scope` instead of `CapabilityGrant`'s real
  `grantedTo`/`scope: string[]`/`capabilityName`; `assetSell`/
  `assetBuy`/`amountSell` instead of `Offer`'s real `asset`/`side`/
  `priceUsd`/`minAmount`/`maxAmount`). Neither ever ran under
  `packages/sdk-react`'s own `tsc` for the same "not in root tsconfig"
  reason as `client.ts` above.
- `scripts/sdk-pressure-test.ts` (a real end-to-end SDK-level load
  script) had 5 type errors that would have blocked `ts-node` from
  ever running it. Fixed; wired as `npm run loadtest:sdk`.

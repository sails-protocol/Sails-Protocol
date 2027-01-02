# DEPLOYMENT.md
### Sails Protocol — Reference Runtime Deployment Guide

> **Authority / status:** deployment guide for the TypeScript Reference Implementation. It is not a production-readiness certificate. Current production eligibility is governed by #105/#220 and bounded remediation owners; current scripts/configuration in the repository override dated deployment prose.
>
> **Rewritten 2026-07-18, updated 2026-08-02** — the 2026-07-18 rewrite
> predated `RFC-020`/`RFC-021`'s entire build-out and had already drifted
> in one concrete way: it documented `npm run db:migrate` (`prisma migrate
> dev`) as the schema-apply command, but at the time every real schema
> change in this repo since Prisma 7 landed had actually been applied via
> `npx prisma db push` — no `prisma/migrations/` directory existed yet.
> `package.json`'s own `db:migrate` script was silently wrong (still
> invoking `migrate dev`) until this pass fixed it to run `db push` for
> real, matching what actually worked at the time. This update also adds
> section 8 — a real AWS production deployment, written because a real
> deployment (real infrastructure, real MULTISIG custody, a self-funded
> live test — not opened to the public) is now actually happening, not a
> hypothetical future reader's problem.
>
> **Corrected 2026-08-09** — `prisma/migrations/` now exists (added
> 2026-08-07, real migration history, `db push` no longer the way schema
> changes ship) — the paragraph above is a historical record of the
> 2026-08-02 state, not current guidance. Real, reproduced bug found the
> same day diagnosing a fresh `docker compose up` from an empty
> database: a bare `prisma migrate deploy` fails applying the very first
> migration (`20260807_init`) immediately followed by any later
> migration in the same invocation. Fixed with a wrapper script
> (`scripts/migrate-deploy-safe.sh`, `docker-compose.yml`'s `migrate`
> service now uses it) — see that script's own header comment for the
> full diagnosis and workaround. The AWS RDS instance section 8 below
> describes was itself provisioned via `db push` before migration
> history existed, so this bug doesn't affect it directly; it matters
> for any genuinely fresh deployment going forward (a new environment,
> disaster recovery, or anyone cloning this repo and running `docker
> compose up` for the first time).
>
> **Corrected 2026-10-22** — the 2026-08-09 bug no longer reproduces and its wrapper is inert:
> on Prisma 7.10 a plain `prisma migrate deploy` applies all migrations
> from an empty database in one invocation (re-verified by
> `scripts/docker-migrate-test.sh`), and the wrapper had in fact been
> inert since the initial migration was renamed `20260807090000_init`
> (it matched the old name `20260807_init`). `scripts/migrate-deploy-safe.sh`
> is therefore inert and no longer used by `docker-compose.yml`; the file is
> kept only because open PR #451 still references it — removing it is a
> follow-up for the CTO once #451 is decided. Migrations now run through the
> dedicated `migrate` image — see section 6.0.

---

## 1. Prerequisites

- Node.js 20+ (`package.json`'s `engines` field). Node 24 is the recommended development environment: CI and the production image use Node 24, and `npm run dev` relies on Node's built-in watch mode (`node --watch`).
- Docker + Docker Compose (for local Postgres/Redis — see section 3)
- Git

## 2. Environment Variables (`.env`, copy from `.env.example`)

`.env.example` at the repo root is the authoritative list — every
variable it defines is read in `src/config/index.ts`, which is itself
the single source of truth if this document and the code ever disagree.
The short version:

```bash
DATABASE_URL=postgresql://postgres:password@localhost:5432/sails_protocol
REDIS_URL=redis://localhost:6379
PORT=3000
HOST=0.0.0.0
NODE_ENV=development
LOG_LEVEL=info
AUTH_CHALLENGE_TTL=120
AUTH_SESSION_TTL=3600
HYPERDHT_BOOTSTRAP=
RATE_LIMIT_MAX=100
RATE_LIMIT_WINDOW=1 minute
RATE_LIMIT_AUTH_MAX=10
RATE_LIMIT_AUTH_WINDOW=1 minute
MOCK_ESCROW=true
MOCK_SETTLEMENT=true
DEFAULT_TIMELOCK_HOURS=24
AUTO_SETTLE_ON_MATCH=false
FUNDING_OPEN=false   # closed by default: only the literal "true" opens funding (409 FUNDING_CLOSED otherwise)
TRUSTED_ARBITRATORS=
WDK_SEED_PHRASE=
WDK_RPC_URL=https://sepolia.drpc.org
WDK_USDT_CONTRACT=
```

There is no `JWT_SECRET` — authentication is real Ed25519 challenge-
response (`common/middleware/auth.ts`, `tweetnacl`), not JWTs. There is
no `PEAR_PEER_ID` env var either — a participant's `peerId` is generated
per-node at runtime (`pear.service.ts`'s `PearNode.start()`), not
configured statically.

**Important:** `MOCK_ESCROW=true`/`MOCK_SETTLEMENT=true` must be
`false` in any environment handling real value — `MockSettlementProvider`
generates fake transaction IDs and moves nothing real. Left `true` in
`NODE_ENV=production`, the app refuses to boot (`config/index.ts`'s own
hard stop, `RED_TEAM_REVIEW.md` RT-001) rather than silently running
theater-escrow in production.

**Low-priority hardening note (2026-09-06):** the `.env.example` values
shown above (`NODE_ENV=development`, `MOCK_ESCROW=true`,
`MOCK_SETTLEMENT=true`) are dev-oriented defaults, matching
`docker-compose.yml`'s own dev/mock posture — they are not a production
configuration and are not read as one anywhere in this document. This is
not a production blocker: the real Dockerfile sets
`NODE_ENV=production` explicitly, and the hard-stop guard above already
prevents the mock providers from running in production regardless of
what `.env.example` shows. Registered only as optional future DX
hardening — e.g. an inline comment in `.env.example` itself flagging
these three values as dev-only — not authorized or scheduled by this
note.

## 3. Setup

**Docker-first path (2026-08-03) — no Node/npm on the host at all**, the
one this project now recommends by default (real per-service reasoning:
letting a non-technical project owner or a brand-new contributor get a
real, working instance up without installing a JS toolchain first):

```bash
git clone https://github.com/sails-protocol/Sails-Protocol.git
cd Sails-Protocol
docker compose up -d --build      # Postgres + Redis + the server itself — http://localhost:3000
```

That's the whole setup. `docker-compose.yml` (repo root) now has three
services: `postgres`/`redis` (real local infra, unchanged from before),
plus `migrate` (a one-shot `prisma migrate deploy` + `migrate status`
against `postgres`, built from the Dockerfile's `migrate` target — see
section 6.0) and `app` (the server itself, also built from `builder` —
deliberately not the slim `runtime` stage the production Dockerfile path
uses, since local dev wants `pino-pretty`'s readable logs, a
devDependency the production stage prunes). `app` waits for `migrate` to
finish successfully before starting, so a schema always exists before
the first request. `MOCK_ESCROW`/`MOCK_SETTLEMENT` stay `true` here —
this is the safe, no-secrets onboarding path; see section 8 for the historical
AWS/`MULTISIG`-mainnet plan (not an approved production path), which is deliberately separate.
**Verified against a real, cold run before this was written**, not just
reviewed — `docker compose down -v` first for a genuinely clean retry.

**If you're actively editing code** (hot-reload on save, not a Docker
rebuild per change):

```bash
cp .env.example .env              # defaults already match docker-compose.yml below
docker compose up -d postgres redis   # just the two real dependencies, not the app container
npm install
npm run db:migrate                # sh scripts/migrate-deploy-safe.sh: migrations, then the runtime grants (§6.3); needs MIGRATION_DATABASE_URL or SAILS_LEGACY_SINGLE_CREDENTIAL=1
npm run dev                       # http://localhost:3000 — hot-reload dev server
```

`docker compose down -v` removes the volumes if you want a clean database
either way.

**Not yet built:** `npm run db:seed` (`src/test/seeds/seed.ts`) is
referenced by `package.json` but the file doesn't exist — seeding is
still manual (via the routes, or `docs/HANDOFF.md`'s `npm run demo:qvac`
flow, which creates real participants/offers/intents/escrow as it runs).

**Verify it actually boots** rather than trusting this document — run
`npm test` first (600+ tests as of 2026-08-03, no external infra required, see section 4)
to confirm the code itself is sound, then `npm run dev` against the
Docker-composed Postgres/Redis above. `BACKLOG.md`, live GitHub Issues/Project, current provider/evidence records and exact-head CI carry current readiness truth. `HANDOFF.md` is historical and must not be used as the current readiness authority.

## 4. package.json Scripts (verified against the real file)

| Script | Command | Purpose |
|---|---|---|
| `dev` | `node --watch --require ts-node/register/transpile-only src/main.ts` | Hot-reload dev server (Node's built-in watch mode; `ts-node-dev` was removed) |
| `build` | `npm run build -w @satsails/p2p-schemas && npm run build -w @satsails/p2p-trading-sdk && tsc` | Builds both workspace packages, then the server (`dist/`) |
| `start` | `node dist/src/main.js` | Run the compiled build (note the `dist/src/` path — `tsc`'s inferred rootDir includes `packages/` via a `paths` alias, so output isn't flat under `dist/`) |
| `db:migrate` | `sh scripts/migrate-deploy-safe.sh` | Apply committed migration history, then the runtime grants (§6.3). Do not run `npx prisma migrate deploy` directly on a segregated database: it skips the grants |
| `db:generate` | `npx prisma generate` | Regenerate the Prisma client (also runs automatically on `npm install`) |
| `db:seed` | `ts-node src/test/seeds/seed.ts` | ⚠️ Still not built — see section 3 |
| `db:studio` | `npx prisma studio` | Visual database browser |
| `demo:pix-to-usdt` | `ts-node --transpile-only examples/demo/pix-to-usdt-flow.ts` | The full QVAC → Pears → Intent Engine → WDK settlement flow |
| `demo:qvac` | `ts-node --transpile-only examples/demo/demo-satsails-qvac.ts` | Full-ecosystem entrypoint for the same flow — see `docs/HANDOFF.md` |
| `test` | `jest --runInBand` | 19 suites, 159 tests, no external infra required — every test mocks its own network/database boundary |

`src/main.ts` (the actual server entrypoint `dev`/`start` invoke) is
real — a thin wrapper around `app.ts`'s `startServer()`.

## 5. Dependencies (from `package.json`, current — spot-check this
   table against the real file if it's been a while since this doc was
   updated, rather than trusting it indefinitely)

**Runtime (selected — see `package.json` for the complete, exact-pinned
list):** `fastify` + `@fastify/cors`/`rate-limit`/`swagger`/`swagger-ui`/
`websocket`, `@prisma/client`, `zod`, `pino`, `dotenv` — the HTTP server
stack. `hyperdht`/`hyperswarm`/`b4a` — real Pears P2P transport.
`sodium-native` — real libsodium encryption for direct P2P Intent
delivery. `tweetnacl`/`tweetnacl-util` — real Ed25519 challenge-response
auth. `@tetherto/wdk-wallet-evm` — real signed USDT settlement (testnet).
`@qvac/sdk` — real local LLM inference. `@satsails/p2p-schemas` — the
in-repo types workspace package.

**Dev:** `typescript`, `ts-node`, `jest`/`ts-jest`,
`prisma`, `pino-pretty`, plus `@types/*` packages.

`npm install` also installs and builds `packages/sails-p2p-schemas` and
`packages/sails-sdk` (the real npm workspaces — root `package.json`'s
`workspaces` field).

## 6. Docker Compose

`docker-compose.yml` exists at the repo root (see section 3) — Postgres
16 + Redis 7, healthchecked, with named volumes for persistence across
restarts. No application container yet: the server itself still runs
via `npm run dev`/`npm start` on the host, not inside Compose — adding
an `app` service is reasonable follow-up work once there's a reason to
containerize the server too (e.g. a real staging deployment), not
required for local development.

## 6.0 Applying database migrations before a rollout (production procedure)

The server image (`--target runtime`) deliberately has no Prisma CLI and no
`prisma.config.ts`, and never migrates on start. Migrations are a separate,
one-shot job from the Dockerfile's `migrate` target: only the Prisma CLI and
its dependencies (copied from the lockfile-exact tree), `prisma/`, and
`scripts/migrate-deploy.sh`; non-root, no server code.

**Order of a release (never skip step 2, never run 3 before 2 succeeded):**

1. Build both images from the SAME commit: `docker build --target migrate -t sails-migrate:<sha> .`
   and `docker build --target runtime -t sails-server:<sha> .`.
2. Run the migration job against the target database, with `DATABASE_URL` supplied by the
   platform's secret store (never on a command line you keep in shell history):
   `docker run --rm -e DATABASE_URL sails-migrate:<sha>`.
   Exit code 0 means *the database is fully migrated* (`migrate deploy` then
   `migrate status`); anything else means **stop the release**. The job exits
   non-zero if `DATABASE_URL` is missing (64), the database is unreachable, the
   credentials are wrong, a migration's SQL fails, or a previous failed migration
   is unresolved (then follow section 6.1).
3. Only then start/roll out `sails-server:<sha>`. In Compose this ordering is
   declared (`app.depends_on.migrate.condition: service_completed_successfully`)
   and guarded in CI; on a platform, make the migration job a required pre-deploy
   step whose failure aborts the deployment (for AWS App Runner this is **not yet
   in place or proven** — section 6.0.2).

Migrations must be backward compatible with the *previous* server version
(add before use, remove only in a later release): step 2 runs while the old
version still serves traffic, and a rollback of the server does not roll back
the schema. Take a backup first (section 6.2) for any release that includes a
destructive migration.

**Rollback:** the server rolls back by redeploying the previous server image
(its schema is still compatible by the rule above). Prisma has no automatic
down-migration; a migration that must be undone is a *new* forward migration,
or, for a failed one, section 6.1 followed by restore from the section 6.2
backup if the data is affected. Do not run the job from a developer machine
against production: it needs the same secret-store path as the server.

**Guard:** `scripts/docker-migrate-test.sh` (CI step "Migration job against a
throwaway PostgreSQL", run on an `--internal` network, i.e. with no internet)
applies every migration to an empty database, re-runs for idempotency with data
preserved, and checks missing configuration, an unreachable database, a wrong
password, malformed `DATABASE_URL` values, a broken migration (P3009 until
resolved, then convergence), two jobs at once, a partially migrated database, a
schema with no migration history (P3005, then the baseline of section 6.0.1),
that no secret reaches the logs, and that a failing migration prevents the
server container from starting. It tests a throwaway PostgreSQL only: it says
nothing about RDS, TLS connection strings or poolers.

### 6.0.1 A database that was provisioned with `db push` (no migration history)

Section 8 of the 2026-08 deployment provisioned the AWS RDS instance with
`prisma db push`, so it may have the tables but no `_prisma_migrations` table.
The migration job refuses such a database — `P3005 The database schema is not
empty`, exit 1, nothing changed — which is the safe outcome. It must be
**baselined once** before the job can run there:

0. **Inspect first, read-only** (this step changes nothing and needs no
   authorization beyond access to the secret store; steps 1-4 write and do).
   Connect with a database role that can only `SELECT`, or append
   `?options=-c%20default_transaction_read_only%3Don` to `DATABASE_URL`: PostgreSQL
   then refuses every write of that session whatever the client attempts. Both were
   verified against a throwaway database, including the control that a write
   (`migrate resolve --applied`) is refused. With the migration image
   (`docker run --rm -e DATABASE_URL --entrypoint node sails-migrate:<sha>
   node_modules/prisma/build/index.js <command>`):
   - `psql "$DATABASE_URL" -Atc "select to_regclass('public._prisma_migrations')"`
     — empty means there is **no history**. Plain SQL: no Prisma involved.
   - `migrate status` — with no history it lists *every* migration as unapplied and
     exits 1 (it cannot tell "no history" from "all pending", hence the query above);
     with a history it exits 0 only when everything is applied.
   - whether the schema is what the migrations produce is decided only by
     `scripts/db/schema-equivalence.sh` (below), never by `migrate diff`.

   > **Corrigido 2026-12-04 (CTO DEP-022-D1-03):** this section used to accept
   > `migrate diff ... --exit-code` = 0 as proof of equivalence. It never was:
   > Prisma does not see functions, triggers, CHECK constraints or partial
   > indexes. And on today's migrations that command is not empty, because some
   > objects exist on purpose only as SQL.

   | what you see | meaning | next |
   |---|---|---|
   | history table present, `status` exit 0 | fully migrated | nothing to baseline; the job is a no-op |
   | history table present, some pending | partially migrated | run the job (it applies the rest) |
   | history table present, a failed migration (P3009) | interrupted | section 6.1 |
   | **no history** | provisioned with `db push` | steps 1-4; any STOP of the equivalence script ends them |

   **Steps 1-4 below modify a real database (`migrate resolve`, then the job). They
   require explicit written authorization from the owner/CTO, a verified backup, and
   a named operator. No agent or CI job in this repository runs them against a real
   database.**

1. Take a backup (section 6.2); confirm the inspection above still holds.
   Nothing below applies if the database already has a history.
2. Prove equivalence. **This step writes to the target** (roles and grants),
   before anything is compared. On the target, run `scripts/db/bootstrap-roles.js` and
   then `scripts/db/runtime-grants.sql` (`prisma db execute --file`, as
   `sails_migrator`). Build the **reference**: a throwaway PostgreSQL of the same
   major, with `bootstrap-roles.js` and then the migration job (section 6.0).
   Then:

   ```
   prisma migrate diff --from-config-datasource --to-schema prisma/schema.prisma \
     --script > prisma-drift.sql            # DATABASE_URL = the REFERENCE
   bash scripts/db/schema-equivalence.sh <reference container> \
     <reference conninfo> <target conninfo> prisma-drift.sql   # password in PGPASSWORD
   ```

   Only `SCHEMA-EQUIVALENCE: EQUIVALENT` with exit 0 lets the procedure continue.
   It compares (A) the full `public` schema dump, privileges included, of target
   and reference; (B) the Prisma drift of the reference with the reviewed list
   `scripts/db/expected-prisma-drift.sql` (**Tier 3: any change needs GK-1**);
   (C) that no `SECURITY DEFINER` function is executable by `PUBLIC`.
   **Anything else: STOP and escalate.** `sails_meta` is not compared: the
   migration job rewrites it every run.

   **What this does not prove: data.** Some migrations write or backfill rows,
   and `migrate resolve --applied` does not run them:
   `20260919170000_wdk_active_generation_ownership`,
   `20261031110000_projection_claims_source_transition`,
   `20261102120000_dispute_ruling_finalization_baseline`,
   `20261103120000_dispute_ruling_finalization_held_appealed`,
   `20261116120000_fee_collection_evidence_seq` (numbers existing rows) and
   `20261122122000_f4_escrow_commitment_binding`. (The list was derived by
   stripping function bodies from every migration and searching the rest line by
   line for statements that write rows; redo it when migrations are added.)
   **Baselining a database that
   holds data is a STOP until the owner decides, per migration, in writing.**
3. Mark every committed migration as applied, one `migrate resolve --applied
   <name>` per directory of `prisma/migrations/` (the script does exactly this
   loop, see `push-baseline` in `docker-migrate-test.sh`).
4. Run the migration job normally; it must report "No pending migrations".

`docker-migrate-test.sh` runs the refusal, the equivalence check with its
mutants, the baseline and the no-op against throwaway databases; the read-only
inspection was verified separately
(PG16, with write controls). Neither has been run against the real RDS instance,
whose current state is unknown to this repository.

### 6.0.2 Platform gate: what is proven and what is not

The requirement: *a migration that has not exited 0 must prevent the new server
version from starting.* Where it is proven:

- **Docker Compose** — `app.depends_on.migrate.condition:
  service_completed_successfully`, exercised by `docker-migrate-test.sh` with a
  failing and a good migration (the server never starts after the former).
- **The job's contract** — exit 0 only when `migrate deploy` and `migrate status`
  both succeeded; 64 without `DATABASE_URL`; non-zero in every failure tested.

Where it is **not** proven — AWS App Runner (the production target of section 8):

- This repository contains no workflow that builds or deploys the server. The
  App Runner service is created in the AWS console from the GitHub source
  (section 8.2, step 4); whether it deploys automatically on every push, and
  which health check it uses, are console settings this repository cannot show.
- If automatic deployment is on, a push builds and starts the new version with no
  migration step at all. **Corrected 2026-10-23:** the server no longer simply runs
  on an unmigrated database — in production it now refuses to boot unless every
  migration shipped in its own image is applied
  (`src/common/database/migration-gate.ts`; a database *ahead* of the image is
  accepted so a rollback works, an unreadable migration table counts as not
  migrated). What App Runner then does with a deployment that crashes at start
  (whether it keeps serving the previous version) is platform behaviour that was
  not verified. The server still, deliberately, never migrates on start.
- Since the owner's 2026-10-23 decision AWS is no longer the required production
  target: the portable, tested path is `docs/SELF_HOSTING.md`. The App Runner
  notes in this section stay as a record for an operator who chooses it.
- I have not verified, against AWS, any App Runner feature that blocks a
  deployment on the exit status of a separate job.

What production needs before the first real rollout, owned by whoever holds the
AWS account: **(A)** automatic deployment off, and a pipeline that builds both
images from one commit, runs the migration image where it can reach the private
RDS (for example a one-off ECS task or CodeBuild project inside the VPC, with
`DATABASE_URL` from Secrets Manager), and calls the App Runner deployment only
when that task exited 0; and, as defence in depth, **(B)** a server-side
check against pending migrations (made on 2026-10-23 as a boot refusal, see
above; it is not a readiness-endpoint check, so `/health/ready` does not
report migration state). Acceptance evidence for (A): a deployment attempt with a
deliberately failing migration job leaves the running App Runner version
untouched. Until that is shown on the real platform, production stays gated
on it.

## 6.1 Migration Failure Recovery (Prisma P3009)

Real incident, found and reproduced 2026-08-23 auditing this exact
`docker compose` path (Missão 11 Fase 7.3/7.3.1): `docker compose run
migrate` refused to run with:

```
Error: P3009
migrate found failed migrations in the target database, new migrations
will not be applied.
```

**What this means**: Prisma's own `_prisma_migrations` bookkeeping table
inside the target database has a row recording a migration that started
and never completed successfully. Prisma refuses to apply anything else
until an operator explicitly resolves that row — it will never guess on
your behalf, and neither should you.

**How this happens in practice**: an earlier deploy (or a local/dev
session) started applying a migration against this exact database, and
the process was interrupted, the migration's SQL genuinely failed
partway, or the migration file was later renamed/deleted before its
bookkeeping row was ever resolved. The failed row can reference a
migration name that no longer even exists in `prisma/migrations/` on
disk — this is not a corrupted repository, it is a database that
remembers an attempt the current codebase has moved past.

**The unsafe thing to do**: run `prisma migrate resolve
--rolled-back <name>` (or `--applied`) based on a guess, "it's probably
fine," or because that's what unblocks the deploy fastest. Both commands
only edit Prisma's bookkeeping — they do **not** touch the actual
database schema. Marking a migration `--rolled-back` when its SQL
actually *did* apply leaves the schema and Prisma's own belief about the
schema permanently out of sync; marking one `--applied` when it did not
actually run leaves referenced tables/columns/indexes missing until
something in production trips over their absence.

**The safe procedure — verify before touching bookkeeping, every time:**

1. `npx prisma migrate status` — identifies exactly which migration is
   marked failed, and lists everything else pending behind it.
2. Read that migration's `.sql` file from `prisma/migrations/<name>/` if
   it still exists on disk. If it doesn't exist in the current
   checkout, check `git log --all --diff-filter=A -- 'prisma/migrations/<name>/*'`
   to find the commit that introduced it, so you know exactly what it
   was supposed to do.
3. **Directly inspect the target database** for the specific
   tables/columns/indexes/constraints that migration's SQL would have
   created — `\d <table>` in `psql`, or the equivalent — to determine,
   from real evidence, whether it fully applied, partially applied, or
   never ran at all. Do not infer this from log output alone; logs can
   be incomplete or already rotated away.
4. Only once you know which of the three states above is true:
   - **Never ran / has zero effect visible in the schema** →
     `npx prisma migrate resolve --rolled-back <name>`, then re-run
     `migrate deploy` normally.
   - **Fully applied, schema matches exactly what the SQL describes** →
     `npx prisma migrate resolve --applied <name>`, then re-run
     `migrate deploy` normally.
   - **Partially applied** (some but not all of its DDL took effect) →
     do **not** use either resolve command yet. Manually apply or revert
     the missing/extra pieces via `prisma db execute` first (apply outside
     the normal `migrate deploy` invocation, then resolve the
     bookkeeping),
     so the database and the migration's SQL agree completely, and only
     then mark it `--applied`.
5. Re-run `npx prisma migrate status` again after resolving — it must
   report a clean state (no failed migrations, only whatever is
   genuinely still pending) before proceeding to `migrate deploy`.

This same procedure applies identically whether the affected database is
a throwaway local Docker volume or a real production instance — the
stakes differ, the verification discipline should not.

### 6.1.1 `20261205120000_escrow_client_key_addr_unique` refused: duplicate client-key escrow addresses

This migration creates the partial unique index `escrows_client_key_addr_key`
on `escrows("multisigAddr")`. It applies to the client-key escrow types
(`MULTISIG`, `LIGHTNING_HODL`, `SAFE_GUARD_EVM`) and excludes `NULL`. With
the index, a deposit address can be committed to only one escrow.

Before it creates the index, the migration checks for existing
duplicates. If two or more client-key escrows already share an address, it
aborts with:

```
escrows_client_key_addr_key: client-key escrows already share an address: <address> x<count>, ...
```

The migration alters and deletes nothing. The abort happens before
`CREATE UNIQUE INDEX`, so the schema is left exactly as it was. Prisma
still records the attempt as failed, and every later `migrate deploy`
stops with **P3009** (section 6.1) until an operator resolves it.

**Procedure:**

1. List the duplicates and the escrows behind them:
   ```sql
   SELECT "multisigAddr", array_agg("id" ORDER BY "createdAt") AS escrows, count(*)
   FROM "escrows"
   WHERE "type" IN ('MULTISIG', 'LIGHTNING_HODL', 'SAFE_GUARD_EVM') AND "multisigAddr" IS NOT NULL
   GROUP BY "multisigAddr" HAVING count(*) > 1;
   ```
2. Correct the data. For each duplicated address, decide which single
   escrow keeps it, based on its status and its funding evidence
   (`txLockId`/`txLockVout`, `escrow_funding_evidence`). This is an
   operator decision: the migration never makes it, and no script in this
   repository makes it.
   - Two escrows on one address cannot have any UTXO at that address
     attributed to either of them. Treat every escrow involved as
     needing review before it settles.
   - Never delete or rewrite funding evidence, signatures or pending
     rounds to make the check pass. Record the decision and the rows it
     touched.
3. Run the query from step 1 again. It must return no rows.
4. Confirm the index does not exist, which shows the failed attempt had
   no effect on the schema:
   ```sql
   SELECT indexname FROM pg_indexes WHERE indexname = 'escrows_client_key_addr_key';
   ```
   This must return no rows. If the index exists, the migration did not
   fail at the duplicate check: follow section 6.1 instead.
5. Mark the failed attempt as rolled back, then deploy again:
   ```bash
   npx prisma migrate resolve --rolled-back 20261205120000_escrow_client_key_addr_unique
   npx prisma migrate deploy
   ```
   `migrate resolve` only edits Prisma's bookkeeping. The new
   `migrate deploy` runs the duplicate check again and creates the index.
6. `npx prisma migrate status` must report a clean state, and the query
   from step 4 must now return `escrows_client_key_addr_key`.

To reverse the index (not applied automatically):
`DROP INDEX "escrows_client_key_addr_key";`. This is documented in the
migration's header.

#### 6.1.1.1 Cutover for exact MULTISIG funding (required for this release)

Before this release, `fundedAmount` was left `NULL` (no fee policy) or
written in sats into the BTC column (fee policy), and a deposit of at least
`lockedAmount` was accepted. Every round now requires the exact recorded
value in BTC, and a lock takes only an exact deposit. This release is
promoted only when no MULTISIG money exists under the old rules: no funded
escrow, no pending round, and no UTXO at the address of any MULTISIG
escrow (unfunded, funded or settled: after settlement the recorded
outpoint is spent, so anything left there is a deposit not yet recorded).

**Cutover, in this order:**

1. Settle every funded MULTISIG escrow and every pending MULTISIG round on
   the previous release (release, refund or ruling). Ask the parties of
   every unfunded MULTISIG escrow not to deposit until the new release is
   live.
2. Stop the application (every API and worker instance). With no instance
   running, no lock, round or escrow can start under the old rules. On-chain
   deposits can still arrive; after step 5 they are handled by the new
   rules, like any later deposit.
3. Run the pre-deploy check with the administrator connection and the
   explorer of the deployment's network:
   ```bash
   ADMIN_DATABASE_URL=postgresql://... MULTISIG_EXPLORER_API_URL=https://.../api \
     node scripts/db/predeploy-multisig-funds-check.js
   ```
   It must print `PREDEPLOY MULTISIG FUNDS CHECK: PASS` and exit 0. It
   fails when another client is connected to the database (the application
   is not stopped), when a MULTISIG escrow is funded or has a pending
   round, when the explorer lists any UTXO at the address of any MULTISIG
   escrow, and when any explorer request fails. A
   failure has no override: resolve what it lists and run it again.
4. `npx prisma migrate deploy`. The migration repeats the database part of
   the check before any change and aborts with:
   ```
   escrow_client_key_addr_unique: MULTISIG escrows hold funds recorded before exact fundedAmount: <id> <status> fundedAmount=<value>, ... / pending rounds: <escrowId> <kind>, ...
   ```
   If it aborts, follow steps 4 to 6 of 6.1.1 after resolving what it lists.
5. Start the new release.

A deposit the check finds at an unfunded escrow's address cannot be locked
under the new rules unless it is exact. Its return is the refused-deposit
return path, not this check: the check only stops the promotion.

Never write `fundedAmount` by hand to pass the check. A value that is not
the verified on-chain value of the recorded outpoint makes every round of
that escrow refuse, or bind to the wrong value.

## 6.2 Backup / Restore Procedure (Missão 11 Fase 8.1 LB-06)

Operator-driven for the first controlled launch — no automated backup
scheduler is wired into this codebase yet. A backup that has never been
restored is not a proven backup: the exact commands below were run for
real (2026-08-24) — a genuine `pg_dump` from a live database holding
representative rows across every economically-relevant table (escrows,
disputes, arbiter/participant key commitments, fee policies, distribution
policies, collection evidence, fee obligations, entitlement ledger,
custody attestations, migration state), restored into a brand-new, empty
Postgres instance, with `prisma migrate status` confirming a clean schema
match and exact row-counts confirmed identical across every table
afterward — not assumed to work from reading `pg_dump`'s own manual.

### Required PostgreSQL compatibility

**`pg_dump`/`pg_restore` must be the same major version as the target
server, or newer — never older.** Found for real running this rehearsal:
this project's local dev Postgres runs 18.4; a `postgres:16-alpine`
image's `pg_dump` refused outright (`pg_dump: error: aborting because of
server version mismatch`) against it. `docker-compose.yml`'s own
`postgres` service is pinned to `postgres:16-alpine` — if the real
production Postgres version differs from that (AWS RDS provisioning
determines this independently), the operator must use a `pg_dump`/
`pg_restore` binary matching *that* version, not necessarily this repo's
compose file. Confirm the live server's version first with `SELECT
version();` before choosing the dump tool's own image tag.

### Backup command

```bash
# Custom format (-Fc): supports pg_restore's own selective/parallel
# restore and is compressed by default — plain SQL (-Fp) also works but
# produces a much larger file for no real benefit here.
pg_dump -h <host> -p <port> -U <user> -d sails_protocol -Fc \
  -f sails_protocol_$(date +%Y%m%d_%H%M%S).dump
```

Run this against the real production connection string when the time
comes; rehearsed above against a local instance via a throwaway
`postgres:18-alpine` Docker container reaching the host database over
`host.docker.internal`.

### Restoration order

Restore only backups you took and kept yourself.

1. Provision a genuinely fresh, empty Postgres instance/database — never
   restore on top of an existing one (a partial restore into a
   non-empty database is a real corruption risk, not a shortcut).
   Prepare the database's permissions before loading any data: as the
   administrator, connected to another database (for example `postgres`),
   run these on the new, empty database only, in this order:

   ```sql
   REVOKE ALL ON DATABASE <database> FROM PUBLIC;
   SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = '<database>';
   SELECT count(*) FROM pg_stat_activity WHERE datname = '<database>'; -- expected: 0
   ```

   If it is not 0, run the last two statements again; do not go on until it
   is 0. Until step 8 passes, only the administrator, the login of the load
   (step 2) and the migrator use this database.
2. As the administrator, run `scripts/db/bootstrap-roles.js` on it, then
   create a login only for this load, with a random password and no other
   right (the load never runs as the administrator):

   ```sql
   CREATE ROLE restore_load LOGIN PASSWORD '<random>';
   GRANT CONNECT, CREATE ON DATABASE sails_protocol TO restore_load;
   ALTER SCHEMA public OWNER TO restore_load;
   ```

   On a managed provider, where the administrator is not a superuser, run
   `GRANT restore_load TO <administrator>` after the `CREATE ROLE` and before
   the `ALTER SCHEMA`: changing owners here and in step 4 needs it.

   If the source had a requester's login (§6.3), create it now, with its
   `CREATE ROLE` only: the backup names it, and the load stops at the first
   role that does not exist.
3. `pg_restore -h <host> -p <port> -U restore_load -d sails_protocol \
   --no-owner --single-transaction --exit-on-error \
   sails_protocol_<timestamp>.dump` —
   `--no-owner` because the source's owners may not exist on the target. Do
   not add `--no-privileges`: the backup's permissions, which name the roles
   of step 2, are part of what is restored, and the later steps close again
   only the functions that `scripts/db/runtime-grants.sql` lists.
4. As the administrator, whatever the result. The first line of this session,
   before anything else, so that no name resolves to content of the backup:

   ```sql
   SET search_path = pg_catalog, pg_temp;
   ALTER ROLE restore_load NOLOGIN;
   SELECT pg_terminate_backend(pid, 5000) FROM pg_stat_activity WHERE usename = 'restore_load';
   SELECT count(*) FROM pg_stat_activity WHERE usename = 'restore_load';
   ```

   Go on only when the count is 0. If the load failed, drop this new database,
   then `DROP ROLE restore_load`, and start again from step 1. If it worked, in
   the same session:

   ```sql
   DROP SCHEMA IF EXISTS sails_meta CASCADE;
   REASSIGN OWNED BY restore_load TO sails_migrator;
   REVOKE ALL ON DATABASE sails_protocol FROM restore_load;
   DROP ROLE restore_load;
   ```

   If `DROP ROLE` fails, stop: it names what is still tied to the login. Then run
   `scripts/db/bootstrap-roles.js` again and the migration job (section 6.0),
   which rebuilds the runtime's permissions and `sails_meta`.

   From step 5 on, connect as `sails_migrator`, never as the administrator: a
   view in the backup can stand where a table is expected, and it runs with the
   power of whoever reads it.
5. `npx prisma migrate status` against the restored database — must
   report "Database schema is up to date!" with zero drift before
   anything else touches it.
6. Spot-check row counts against whatever monitoring/last-known-good
   numbers exist for the source (exact match is the expected outcome —
   `pg_dump`/`pg_restore` do not silently drop rows).

   Then, before step 7, run both checks as `sails_migrator`.

   The sequence behind `fee_collection_evidence.seq` will not repeat a number
   already in the rows:

   ```sql
   SELECT s.last_value, s.is_called, m.max_seq,
          (m.max_seq IS NULL OR s.last_value > m.max_seq OR (s.last_value = m.max_seq AND s.is_called)) AS sequence_ok
     FROM public.fee_collection_evidence_seq_seq s
    CROSS JOIN (SELECT max(e."seq") AS max_seq FROM public.fee_collection_evidence e) m;
   ```

   Expected: one row, with `sequence_ok` = true (`max_seq` is empty if the table
   has no rows).

   No trigger is off:

   ```sql
   SELECT t.tgrelid::regclass, t.tgname FROM pg_catalog.pg_trigger t
     JOIN pg_catalog.pg_class c ON c.oid = t.tgrelid JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
    WHERE n.nspname = 'public' AND NOT t.tgisinternal AND t.tgenabled <> 'O';
   ```

   Expected: no rows.

   Any other result, or an error, in either check is a STOP: do not go on to
   step 7 and do not start the server on this database.
7. Give the requester's and the reviewer's logins their permissions again: the
   `GRANT` statements of §6.3 (`CONNECT` is not in the backup). A login that does
   not exist yet is created by the administrator, connected to another database.
8. Check them with the query in §6.3.
9. Only after that check, repoint the application's own `DATABASE_URL` at
   the restored instance and start it.

### Verification procedure (what "restore succeeded" actually means)

Confirmed for real during this rehearsal, not merely documented:

- `_prisma_migrations` row count and contents match the source exactly.
- Every hand-written database-native invariant survives the dump/restore
  byte-for-byte — confirmed directly: `custody_attestations_immutability_guard`
  (the append-only trigger) and `custody_attestations_single_active_per_recipient_asset_key`
  (the partial unique index) were both still present and named identically
  in the restored database. `pg_dump`'s default schema dump includes
  triggers/functions/indexes automatically; this is expected behavior,
  confirmed rather than assumed.
- Representative historical rows read back with identical content (not
  just count) — confirmed for a real `escrows` row.

### Encryption / storage expectations

Not yet decided operationally — recorded here as an open item, not
silently assumed either way. At minimum before a real production backup
is taken and stored: the dump file must be encrypted at rest (AWS S3
server-side encryption, or an explicit `gpg`/`age` step before upload,
either is acceptable — no preference recorded here) and access-controlled
separately from the application's own runtime credentials (a backup
containing every historical CustodyAttestation/FeePolicyVersion/escrow
row is at least as sensitive as the live database itself). Retention
period and off-host storage location are operator decisions for the real
launch runbook, not fixed by this document.

### Operator STOP conditions

Do not proceed with a restore, and escalate instead, if:

- The source dump's `pg_dump`/`pg_restore` tool version is older than the
  target server's major version (silently proceeding risks a subtly
  incomplete or failed restore, not just the loud refusal seen in this
  rehearsal — never force past a version-mismatch warning).
- The restore target is not genuinely empty (restoring on top of any
  existing rows is not a supported or rehearsed path).
- `prisma migrate status` reports drift or a failed migration after
  restore — treat this identically to the Migration Failure Recovery
  runbook (§6.1 above), on the restored copy, never on the only backup
  available.
- Row counts for any economically-relevant table (the list at the top of
  this section) do not match the last known source counts — investigate
  before repointing any application traffic at the restored database.

## 6.3 Database roles (CTO 225, 2026-11-15)

The write-once guarantees (`offer_envelopes`, `escrow_pending_round_retirements`,
the fee/custody/evidence records) are triggers. The owner of a table can disable
its trigger and a superuser can bypass it (`session_replication_role = replica`),
so they only hold if the application connects as a role that is neither. Three
roles, never shared:

| Role | Attributes | Used by |
|---|---|---|
| cluster administrator (`postgres`; RDS master) | superuser / `rds_superuser` | `scripts/db/bootstrap-roles.js` only, once |
| `sails_migrator` | login; no superuser, CREATEDB, CREATEROLE, REPLICATION or BYPASSRLS; owns the database, schema `public` and every object | `prisma migrate deploy` and `scripts/db/runtime-grants.sql` (`MIGRATION_DATABASE_URL`) |
| `sails_runtime` | login, NOINHERIT; no elevated attribute; owns nothing; member of no role | the application (`DATABASE_URL`) |

Two people clear an Offer's capacity block, each with their own login, created by the cluster administrator and never shared
with the application. The reviewer's login is a member of `sails_capacity_reviewer`. The requester's login is a member of no
role and gets one permission, granted directly to it after the migrations ran:

```sql
CREATE ROLE <requester> LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS PASSWORD '<secret>';
GRANT CONNECT ON DATABASE <database> TO <requester>;
GRANT EXECUTE ON FUNCTION public.offer_capacity_request_unblock(text, jsonb, text) TO <requester>;

CREATE ROLE <reviewer> LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS PASSWORD '<secret>' IN ROLE sails_capacity_reviewer;
GRANT CONNECT ON DATABASE <database> TO <reviewer>;
GRANT EXECUTE ON FUNCTION public.offer_capacity_execute_unblock(text, text, text) TO sails_capacity_reviewer; -- set by the migrations; repeat it after a restore (§6.2)
```

Check (superusers and `sails_migrator`, the owner, aside). Expected: `request_unblock` only the requester; `execute_unblock` only
the reviewer and `sails_capacity_reviewer`; `try_release` and `gen2_record_deposit_absence` only `sails_runtime`;
`settlement_proof` nobody. On RDS the administrator is also listed, as a member of `sails_migrator`.

```sql
SELECT p.proname, r.rolname FROM pg_proc p CROSS JOIN pg_roles r
 WHERE p.proname IN ('offer_capacity_request_unblock', 'offer_capacity_execute_unblock', 'offer_capacity_try_release',
   'gen2_record_deposit_absence', 'offer_capacity_settlement_proof') AND NOT r.rolsuper
   AND r.rolname <> 'sails_migrator' AND has_function_privilege(r.oid, p.oid, 'EXECUTE') ORDER BY 1, 2;
```

The self-host kit and the manual restore (§6.2) load the backup with its own permissions and stop at the first error: on a new
machine, create the requester's login (`CREATE ROLE` only) before restoring.

The requester reads no table: whoever operates the node gives it the block's id. Procedure: `docs/GEN2_SPEND_RECONCILIATION_RUNBOOK.md`.

Runtime privileges are per table, from the explicit classification in
`scripts/db/runtime-grants.sql`: `read` (SELECT), `append` (SELECT, INSERT),
`mutable` (+UPDATE), `append_delete` (SELECT, INSERT, DELETE) or `mutable_delete`
(+UPDATE, DELETE; unused today). Where an append-only table has one column the
runtime sets once, only that column gets UPDATE: `custody_attestations."supersededAt"`
(NULL -> timestamp, also trigger-guarded) and `intent_events."publishedAt"` (the
publication marker of the hash-chained history). TRUNCATE, REFERENCES, TRIGGER,
`CREATE` on the schema, any table privilege for PUBLIC and any direct access to `_prisma_migrations` are never granted,
and there are no default privileges: a table added by a migration is unreachable
until it is classified, and the grant step fails while any table is unclassified.

**The one door to the migration bookkeeping (R7, migration `20261129120000_migration_state_reader`).** The runtime
reads which migrations are applied only through `public.sails_migration_state()`: a `STABLE`, static-SQL
`SECURITY DEFINER` function with `search_path = pg_catalog, pg_temp`, owned by the migration role, returning exactly
`migration_name, checksum, finished_at, rolled_back_at` (never `logs`). `EXECUTE` is revoked from PUBLIC and granted to
the runtime role alone (`scripts/db/runtime-grants.sql`). The production boot check (`runtime-privileges.ts`) refuses
to start if the function is missing, differently defined, owned by an elevated role or by the runtime, executable by
PUBLIC, or not executable by the runtime. A function created by the administrator (for example by a restore run as a
superuser) would execute as a superuser: after such a restore, run `scripts/db/bootstrap-roles.js`, which hands the
ownership of the functions in schema `public`, and of `sails_meta` with its two tables, back to the migration role, and then the
migration job. It stops, with nothing changed, if `sails_meta` holds anything else: the message names it and the way out.

**Behaviour change and deploy order.** A server of this version in production refuses to start when the function is missing
(the code is new, the database is not migrated yet): run the migration job of the same version first. The kit's `update`
does this; anyone who does not use the kit must do it in this order. `scripts/migrate-deploy-safe.sh` applies the migrations
and then `scripts/db/runtime-grants.sql` in one run, so the runtime never holds the function without its `EXECUTE`, and between the
two steps the boot is refused (fail-closed). If the migrations were run outside the documented path (by the master or a
superuser), the function is owned by that role: the boot check refuses to start and names the fix, which the administrator
applies: `ALTER FUNCTION public.sails_migration_state() OWNER TO sails_migrator;`.

### Order (new or existing database)

1. Administrator, once: `ADMIN_DATABASE_URL=... SAILS_MIGRATOR_PASSWORD=... SAILS_RUNTIME_PASSWORD=... node scripts/db/bootstrap-roles.js`.
   Creates or realigns both roles, revokes every runtime membership, and makes
   `sails_migrator` the owner of the database, of `public` and of every object
   already there (ownership only: no row is read or changed). On RDS first run
   `GRANT sails_migrator TO <master>` so the master may transfer ownership.
2. Migrator, every release: `MIGRATION_DATABASE_URL=... sh scripts/migrate-deploy-safe.sh`
   (migrations, then the runtime grants; the grant step fails if `sails_runtime`
   does not exist or a table is unclassified). Without `MIGRATION_DATABASE_URL` the
   script refuses to run, before migrating anything, unless the legacy single
   superuser credential is opted into explicitly with `SAILS_LEGACY_SINGLE_CREDENTIAL=1`;
   then it migrates, applies no grants and says so (production refuses to boot on
   that credential).
3. Application: `DATABASE_URL` = `sails_runtime`. In production the server
   refuses to start if that role is a superuser, has CREATEROLE/CREATEDB/
   REPLICATION/BYPASSRLS, is a member of any role, owns the database, schema or
   any relation or routine in `public`, can CREATE in `public` or in the database,
   can create TEMP tables, or holds ANY table- or column-level privilege beyond its
   table's class, counting grants to PUBLIC; an unclassified table allows nothing
   (`src/common/database/runtime-privileges.ts`). The classes it compares against
   are the ones the grant step applied and recorded in schema `sails_meta`
   (`runtime_table_class`, `runtime_column_update`, readable by the runtime): one
   inventory, `scripts/db/runtime-grants.sql`, so the boot check cannot drift from
   it, and a stray grant made between deploys is refused at the next boot. The
   inventory is itself guarded: the boot check also refuses the runtime if it
   could INSERT/UPDATE/DELETE/TRUNCATE/REFERENCES/TRIGGER either `sails_meta` table
   (table or column level, PUBLIC included), CREATE in `sails_meta`, or owns the
   schema or any relation in it (it would otherwise rewrite its own class). Run
   migrations through `npm run db:migrate` (= `scripts/migrate-deploy-safe.sh`),
   never `npx prisma migrate deploy` alone: that skips the grants.

Shell requirement: `scripts/migrate-deploy-safe.sh` (and therefore `npm run
db:migrate`) needs a POSIX-compatible `sh` (Linux, macOS, the Docker images,
CI; on Windows use WSL or Git Bash). Native Windows `cmd`/PowerShell is not
supported by these scripts.
   `DB_PRIVILEGE_CHECK=enforce|warn` runs the same check elsewhere: `docker-compose.yml`
   enforces it; set `enforce` in any shared non-production environment (staging),
   where the default is off.

### Existing installations

An installation created before this section has every object owned by the
administrator and the application connected as it. Step 1 hands ownership over
in place; rehearse it on a copy first, comparing before and after the database
objects the write-once guarantees depend on (triggers, functions, partial indexes,
CHECKs), read directly from the target database as §6.1 step 3 describes (for
example `\d <table>` in `psql`). A ready-made catalog inventory is not part of
this file yet. Do not use `REASSIGN OWNED BY postgres` (it also moves objects
outside the schema).

> **Corrected 2026-11-16 (CTO 290).** This paragraph referred to a "catalog
> inventory of §6.1.1". Section 6.1.1 does not exist on `main`; it is part of
> an open, unmerged documentation PR. The reference now points to §6.1 step 3,
> which is on `main`. The rest of the procedure is unchanged.
Credentials: store the migrator and runtime passwords separately; the
administrator credential is not needed after step 1.

### Rollback

Point `DATABASE_URL` back at the previous credential and restart (the production
check will refuse a privileged role, so this is only possible outside production
or after reverting the release that added the check). Roles, ownership and grants
can stay in place: they do not change any row.

### Residual risks (declared, not solved here)

- Whoever holds the migrator or administrator credential can still bypass every
  trigger; from here on that is credential custody, not a technical control.
- Restore (§6.2): never use `pg_restore --disable-triggers`: it needs a superuser.
  A full dump creates the triggers after the rows, so they do not reject them.
- A runtime write path missing from the classification fails with SQLSTATE 42501
  (permission denied); the CI lane "Critical flows as the restricted runtime role"
  re-runs the critical real-Postgres suites as `sails_runtime` to catch it.
- Segregation protects append-only records from deletion and rewrite, not the
  mutable state: a compromised runtime can still INSERT into append tables (a
  forged fact is caught only where reads verify a signature, e.g. offer envelopes)
  and UPDATE mutable state (`offers`, `trades`, `escrows`, `disputes`, ...).
- Not segregated: the main CI test lanes and the devcontainer
  (`.devcontainer/docker-compose.extend.yml`) still connect as the superuser,
  because test setup needs privileged operations (cleanup DELETE, fault-injection
  triggers). Only the dedicated CI lane and `docker-compose.yml` run as `sails_runtime`.
- `scripts/db/bootstrap-roles.js` sets the passwords in SQL; it turns statement
  logging off for its own session where the administrator may (a non-superuser
  RDS master may not), so check the server log settings before running it there.

## 6.4 Trade Admission: Unresolved Idempotency Claims and Manual Event Redelivery (E21 slice 1)

Since E21 slice 1, `POST /v1/openp2p/trades` writes its idempotency claim
(`idempotency_keys`, scope `openp2p.trade.create`) already `COMPLETED`,
with `resultRef` = the new trade id, in the same PostgreSQL transaction as
the trade (`TradeService.createTrade()`). The new path never leaves an
`IN_PROGRESS` or `FAILED` claim for this scope. Such claims exist only from
the earlier two-step `withIdempotency()` path.

### 409 `IDEMPOTENCY_OUTCOME_UNKNOWN`

**Which requests get it:** a request whose key matches an existing claim
of scope `openp2p.trade.create` for the same caller, with the same payload
(`offerId` + `amount`), when that claim has no `resultRef`. In practice
that is a legacy `IN_PROGRESS` or `FAILED` claim. A claim with
`resultRef` (`COMPLETED` or `UNKNOWN`) replays its trade. A key reused with
a different payload is refused with 400 first.

**Why fail-closed:** a `FAILED` claim used to be reclaimed and re-run. That
is no longer done. A failed or interrupted old call does not prove that
nothing was written, so re-running it could create a second trade for the
same attempt. The claim is never attributed to a trade by correlation.

**What the caller sees:** `details.authoritative = false` and
`details.unverifiedCandidateTradeIds`. The candidates are hints only, not
an answer: trades on that `offerId` where the caller is buyer or seller
but not the offer's maker, created at or after the claim's `createdAt`,
with no own Intent (`tradeIntentId` NULL), not named by any other claim's
`resultRef`, at most 20. They are never another participant's trades.

**Reconciling safely (read-only, no automatic reconciliation exists):**

1. Read the claim:
   `SELECT id, "participantId", key, "requestHash", status, "resultRef", "createdAt", "completedAt" FROM idempotency_keys WHERE scope = 'openp2p.trade.create' AND "participantId" = $1 AND key = $2;`
2. Read the caller's trades on that offer since the claim:
   `SELECT id, status, amount, "tradeIntentId", "createdAt" FROM trades WHERE "offerId" = $1 AND ("buyerId" = $2 OR "sellerId" = $2) AND "createdAt" >= $3 ORDER BY "createdAt";`
3. For each candidate, read its durable history:
   `SELECT "eventName", "publishedAt" FROM durable_events WHERE "correlationId" = $tradeId ORDER BY "publishedAt";`
   and check whether any other claim already names it:
   `SELECT scope, key FROM idempotency_keys WHERE "resultRef" = $tradeId;`
4. Decide with the participant whether a trade exists for that attempt:
   - **No trade for that attempt:** tell the participant to retry with a
     **new** idempotency key.
   - **A trade exists:** point the participant to it
     (`GET /v1/openp2p/trades`, `GET /v1/openp2p/trades/:id`). It needs no
     new request.

Never rewrite the claim row (no `UPDATE ... SET status = 'COMPLETED'` or
`resultRef` from a guess), and never delete it. The row is the only record
that the attempt happened, and the key stays unusable by design.

### Manual redelivery of `openp2p.trade.created` (R-a)

The admission writes `openp2p.trade.created`, `negotiation.opened` and
`openp2p.trade.status_changed` to `durable_events` (`correlationId` = trade
id) inside its transaction and dispatches them only after the commit. A
dispatch that fails is logged and never fails the request. A lost dispatch
is **not** redelivered automatically: nothing records whether an event was
dispatched. (The trade Intent's owed `intent.created` is different: the
settlement reconciler tick recovers it automatically through
`recoverUnpublishedIntentEvents()`.)

**Finding one:** the error log line `Post-commit dispatch failed; the
durable event stays redeliverable via eventBus.redeliver()` carries
`eventName`, `eventId` and `tradeId`. After a crash between commit and
dispatch there is no log line. Look the event up by trade:
`SELECT id FROM durable_events WHERE "eventName" = 'openp2p.trade.created' AND "correlationId" = $tradeId;`

**Redelivering:** `await eventBus.redeliver(eventId)` (`src/common/events/event-bus.ts`).
It reloads the row and emits it, with the same `eventId`, to the handlers
registered **in the calling process only** (no cross-instance fanout). It
returns `false` if the row does not exist. No route or CLI wraps it. A
one-off process must call `registerEventHandlers()` first, or nothing
consumes the event.

**Idempotency expectations:** redelivery can deliver an event more than
once. Its only consumer today is the `autoSettleOnMatch` handler
(`src/common/events/handlers.ts`), which returns immediately while
`AUTO_SETTLE_ON_MATCH` is not `true`, the default. With the flag off,
redelivering is harmless and has no effect. The handler was not proven
idempotent under redelivery. `autoSettleOnMatch` stays off, and do not
redeliver `openp2p.trade.created` on an instance where it is on.

## 6.5 Fee collection evidence: historical order review (CTO 245/246/249)

Since migration `20261116120000_fee_collection_evidence_seq`, "the latest
fee collection evidence" of an obligation is the committed row with the
greatest `seq` (record order); `recordedAt` is informational. Rows that
existed before the migration keep the `seq` the migration assigned in
physical order. That historical order is **not economic evidence**, and it
is never rewritten automatically. For an obligation with pre-migration
evidence, the decision can depend on it in two ways:

- **Ties:** two or more rows share the obligation's greatest `recordedAt`;
  the old reader picked either one.
- **Disagreement:** the greatest-`seq` row is not at the greatest
  `recordedAt`, so the old `ORDER BY "recordedAt" DESC` reader and the new
  `seq` reader pick different rows.

Read-only inventory (run after the migration; it writes nothing). For every
obligation with pre-migration evidence, overall (`scope = 'ANY'`) and per
evidence kind, it lists the cases above with the candidate rows and whether
a candidate CONFIRMED row already has an ALLOCATION:

```sql
WITH applied AS (
  SELECT finished_at AT TIME ZONE 'UTC' AS at FROM _prisma_migrations
  WHERE migration_name = '20261116120000_fee_collection_evidence_seq' AND finished_at IS NOT NULL
), ev AS (
  SELECT e.id, e."feeObligationId", e.kind::text AS kind, e."recordedAt", e.seq, 'ANY' AS scope FROM fee_collection_evidence e
  UNION ALL
  SELECT e.id, e."feeObligationId", e.kind::text, e."recordedAt", e.seq, e.kind::text FROM fee_collection_evidence e
), ranked AS (
  SELECT ev.*,
         max("recordedAt") OVER w AS top_at,
         max(seq) OVER w AS top_seq,
         bool_or("recordedAt" < (SELECT at FROM applied)) OVER w AS has_historical
  FROM ev WINDOW w AS (PARTITION BY "feeObligationId", scope)
)
SELECT "feeObligationId", scope,
       count(*) FILTER (WHERE "recordedAt" = top_at) AS "rowsAtMaxRecordedAt",
       bool_or(seq = top_seq AND "recordedAt" < top_at) AS "seqAndRecordedAtDisagree",
       array_agg(kind || ' seq=' || seq || ' at=' || "recordedAt" || ' id=' || id ORDER BY seq)
         FILTER (WHERE "recordedAt" = top_at OR seq = top_seq) AS "candidateRows",
       coalesce(bool_or(EXISTS (SELECT 1 FROM entitlement_ledger_entries l
                                WHERE l."confirmationEvidenceId" = ranked.id AND l.kind = 'ALLOCATION'))
         FILTER (WHERE kind = 'CONFIRMED' AND ("recordedAt" = top_at OR seq = top_seq)), false) AS "candidateAllocated"
FROM ranked
WHERE has_historical
GROUP BY "feeObligationId", scope
HAVING count(*) FILTER (WHERE "recordedAt" = top_at) >= 2
    OR bool_or(seq = top_seq AND "recordedAt" < top_at)
ORDER BY "feeObligationId", scope;
```

Operator handling:

- Review each listed obligation before relying on reconciliation output
  for it. Nothing is rewritten automatically, and `seq` cannot be changed
  (a trigger refuses it).
- `scope = 'CONFIRMED'` is the economic case: `allocate()` uses the
  greatest-`seq` CONFIRMED row. If `candidateAllocated` is true and the
  allocated row is not the greatest `seq`, escalate to the CTO before any
  allocation work on that obligation. With the one-live-allocation guard
  (#653) `allocate()` refuses it ("earlier generation is still allocated")
  instead of allocating the same revenue a second time; the row still needs
  manual review.
- Other scopes affect detect-only checks (`findUnresolvedChainEvents()`,
  the txid and destination checks) or which BROADCAST the confirmation job
  watches. Compare the candidate rows with the chain before acting.

## 7. Production Considerations

- [ ] Reverse proxy/TLS — closed differently than originally planned:
      AWS App Runner terminates TLS itself (real HTTPS on its own
      `*.awsapprunner.com` domain, zero nginx/cert config needed) — see
      section 8. If a custom domain is later put in front via
      CloudFront/ALB instead, set Fastify's own `trustProxy` option
      (`app.ts`) so rate limiting's per-IP tracking sees the real client
      IP, not the proxy's.
- [x] **`MOCK_ESCROW=false`/`MOCK_SETTLEMENT=false` decision made,
      2026-08-02**: real custody goes live via **`MULTISIG`, not
      `WDK_USDT_EVM`** — deliberately. `MULTISIG` is a genuine 2-of-3
      (buyer/seller hold their own keys, only the arbiter is a server
      key); `WDK_USDT_EVM` is explicitly single-seed custody, and its own
      header comment says testnet-only for exactly that reason. See
      section 8 for the real `MULTISIG_NETWORK=bitcoin` production
      checklist.
- [x] **Rate limiting is in place** — `@fastify/rate-limit`, global +
      tighter auth-route tier (`docs/THREAT_MODEL.md`). Still open: no
      per-API-key tier, only per-IP.
- [x] **Ed25519 auth middleware is in place** — real challenge-response
      (`common/middleware/auth.ts`), not a placeholder. There is no
      `JWT_SECRET` to configure; nothing here needs one.
- [x] **Capability Authority is mandatory in production** (RFC-014,
      ADR-004, Issue #303): `NODE_ENV=production` refuses to boot unless
      `ENFORCE_CAPABILITIES=true` exactly (unset, `false`, or any other
      value is fatal). Participants self-issue the canonical grants
      (`trade-coordination`, `settlement`) via the SDK's
      `capabilities.ensureCanonicalGrants()` - the reference UI does it on
      every login. **Arbiters and sellers need the `settlement` grant
      too**: an assigned arbiter without it cannot execute a ruling, and
      the expiry sweeper refunds as the seller, so a seller without it is
      reported in `failed[]` until it onboards (no system exemption).
      Self-issued grants are the participant's own consent, **not
      independent third-party authorization**. **Escrow release has a
      two-person control option** (RFC-015, `REQUIRE_DUAL_APPROVAL_RELEASE`),
      real and off by default; turning it on changes the required calling
      pattern for a release - read RFC-015's Decision §5 before enabling it,
      it is not a drop-in flag flip.
- [x] **`MULTISIG`'s release/refund/split fee is a real rate lookup**
      (Esplora's `/fee-estimates`, 3-block target, from `MULTISIG_EXPLORER_API_URL`;
      the 2026-08-02 mempool.space-only route was replaced 2026-12-07) — the flat
      1000-sat placeholder this file previously left as future work is
      gone; a real Bitcoin spend now pays a real, current fee instead of
      risking an unconfirmed stuck transaction.
- [ ] **Not yet closed, stated plainly rather than glossed over now that
      real funds are actually in scope**: no external security audit of
      this codebase has happened. The plan (per the project owner,
      2026-08-02) is to have a real, working deployment first — small,
      self-funded, not opened to the public — specifically so an
      external reviewer (the intended next step, tied to a Tether grant
      conversation) has something real to evaluate rather than a
      hypothetical design. This is a deliberate, informed sequencing
      choice, not an oversight being carried forward silently.
- [ ] **`MULTISIG`'s single-arbiter limitation still applies** —
      exactly one `TRUSTED_ARBITRATORS` entry is baked into each escrow's
      script at creation time (`multisig.provider.ts`'s own comment). Not
      a blocker for a self-funded test with no disputes expected, but a
      real constraint before any third party's funds are involved.
- [x] **A real Postgres run against production infra is happening as
      part of this deployment** (section 8) — every schema change before
      this was only ever verified via `prisma generate` against no live
      Postgres. `npx prisma db push` (not `migrate dev`/`migrate deploy`
      — no migration history exists in this repo, see this file's own
      2026-08-02 header note) is the real, tested command, run once
      against the new RDS instance before the service's first real
      traffic. *Historical record, superseded 2026-10-23:* migration
      history exists now and production schema changes are applied only by
      the migration job (section 6.0), never by `db push`; a database that
      was provisioned this way is baselined as described in section 6.0.1.

## 8. AWS Production Deployment (2026-08-02)

> **Historical, not the approved production infrastructure (2026-11-14,
> CTO 144).** This section records the AWS plan of August 2026 (App
> Runner, RDS, Secrets Manager). It is kept unchanged for traceability.
> It is **not** the approved production infrastructure:
>
> - The definitive hosting provider has **not** been chosen.
> - Any future deployment, on AWS or elsewhere, requires its own
>   homologation and a specific GO before it starts.
> - Nothing in this section, including its setup order and environment
>   variables, authorizes a deployment, a migration on a real database or
>   economic activation.
> - Where later sections of this file refer to "the AWS RDS instance of
>   section 8", they describe that historical plan.

**Scope of the historical plan, stated explicitly rather than assumed**: a real, live deployment
— real domain, real Postgres, real `MULTISIG` custody on Bitcoin mainnet
— funded by the project owner's own balance to validate the full flow in
practice, not opened to the public. The plan is to have this working
first, then bring in external security review with something real to
evaluate (tied to a Tether grant conversation) — a deliberate sequencing
choice, not a shortcut around review.

Architecture, chosen for this stage specifically (SLC: simple and
complete, not maximal):

- **Compute: AWS App Runner** — a container-based managed service with a
  real HTTPS endpoint out of the box (`*.awsapprunner.com`), no
  nginx/ALB/ACM certificate configuration needed to get real TLS. Builds
  from the repo's own `Dockerfile` (root, added 2026-08-02).
- **Database: Amazon RDS for PostgreSQL**, smallest real instance class
  (`db.t4g.micro`), single-AZ — a managed real Postgres, not the local
  Docker Compose one section 3 uses for development.
- **Secrets: AWS Secrets Manager** — `DATABASE_URL`, `MULTISIG_SEED`,
  and any other sensitive value are stored here and referenced by App
  Runner's own environment-variable-from-secret binding, never typed
  directly into the App Runner console's plain env var fields and never
  passed through a chat/AI session.

### 8.1 Dockerfile

Root `Dockerfile` (2026-08-02) — a two-stage build: `builder` installs
the full workspace (`npm ci`) and runs this repo's own `npm run build`
(the exact same command `section 4`'s table already documents, not a
Docker-specific build path), then `runtime` copies only the pruned
`node_modules`, `dist/`, `prisma/`, and the two workspace packages'
build output (`packages/sails-sdk`, `packages/sails-p2p-schemas` —
npm-workspaces symlinks, both sides need to exist). `node:20-bookworm-slim`
(glibc), not `alpine`: this project's native dependencies
(`sodium-native`, `tiny-secp256k1`) are markedly more reliable to build
against glibc than musl. **Not build-tested against a live Docker daemon
as of this writing** (this pass had no `docker` CLI available) — the
first real `docker build .` (locally, if Docker Desktop is available, or
via App Runner's own build service) is the actual first real test; if it
fails, the error will point at exactly which assumption above was wrong.

### 8.2 Setup order

1. **IAM** — a dedicated IAM user for deployment (not the AWS root
   account) with an access key, used only from your own machine/AWS
   CLI — never pasted into a chat session.
2. **RDS** — create the Postgres instance, keep it *not* publicly
   accessible (App Runner reaches it via a VPC connector, not the public
   internet).
3. **Secrets Manager** — store `DATABASE_URL` (built from the RDS
   endpoint + master password from step 2) and `MULTISIG_SEED` (a real,
   securely-generated seed — generate it locally, e.g. `openssl rand
   -hex 32`, and paste it directly into Secrets Manager, never into a
   chat session or a file that gets committed).
4. **App Runner** — create a service from the GitHub source, Dockerfile
   build mode, port 3000, environment variables per section 8.3 below
   (non-secret ones set directly, secret ones referenced from step 3).
5. **Apply the migrations** to the RDS instance with the migration job of
   section 6.0 (`prisma migrate deploy`; never `db push` against production),
   from a place that can reach the database, *before* the service serves its
   first real request. *Corrected 2026-10-23:* this step used to say
   `npx prisma db push`, which contradicts section 6.0 and leaves no
   `_prisma_migrations` history. A database that was already provisioned with
   `db push` must be baselined first — section 6.0.1. Whether App Runner may
   deploy before this step has succeeded is the platform gate of section 6.0.2.

### 8.3 Production environment variables (real values, not the
    `.env.example` local-dev defaults)

```bash
NODE_ENV=production
DATABASE_URL=                      # from Secrets Manager — the real RDS endpoint
PORT=3000
HOST=0.0.0.0
# GET /metrics is OFF by default in production. Set METRICS_ENABLED=true only for an
# authorized private scrape path: the route is unauthenticated, so it still needs network
# isolation (security group / reverse-proxy allowlist). /health hides `features` in production.
# METRICS_ENABLED=false

MOCK_ESCROW=false
MOCK_SETTLEMENT=false

# MULTISIG — the real-custody path for this deployment (not WDK_USDT_EVM,
# see section 7's own reasoning). MULTISIG_SEED from Secrets Manager.
MULTISIG_SEED=                     # from Secrets Manager
MULTISIG_NETWORK=bitcoin
MULTISIG_EXPLORER_API_URL=https://mempool.space/api

# Exactly one arbiter identity — multisig.provider.ts's single-arbiter
# limitation (section 7) requires this to stay a single entry.
TRUSTED_ARBITRATORS=<one-participant-id>
ARBITRATION_MODE=trusted-list

# Everything else (RATE_LIMIT_*, AUTH_*, the sweeper
# flags) can stay at .env.example's own documented defaults unless this
# deployment specifically needs otherwise — see each variable's own
# comment there before changing it.
```

Deliberately **not** set for this deployment: `WDK_SEED_PHRASE`,
`AWS_KMS_KEY_ID` (`SAFE_GUARD_EVM`) — both stay empty, keeping those two
providers inert, consistent with the decision to bring exactly one real
custody path live at a time.

**Updated (Issue #220, 2026-09-27):** this is no longer only a
configuration convention. With `NODE_ENV=production`, the application
itself refuses to create or settle `LIGHTNING_HODL`, `SAFE_GUARD_EVM`, and
`WDK_USDT_EVM` escrows (`escrow-providers.ts`'s
`PRODUCTION_INELIGIBLE_TYPES`), regardless of which secrets are set. In
production, `LN_BTC` and `USDT_ERC20` escrow creation therefore fails with
an explicit "not economically eligible in production" error; `BTC` via
`MULTISIG` is the only production settlement rail.

## 9. Multi-Instance Deployment (Missão 08B, 2026-08-17)

Section 8's deployment above runs a single App Runner instance. Running
**two or more instances behind a load balancer** (App Runner's own
auto-scaling, or any other setup) is safe for the primary HTTP + WebSocket
trading experience as of this mission, provided every instance shares the
same real Postgres and Redis — real, tested via genuinely separate Node
processes sharing one dockerized Postgres/Redis, not simulated in one
process. That test covers delivery, not the conditions below.

> **Conditions before a second instance (2026-12-26).** The supported setup is one server per node, with Redis reachable
> only inside that node. Before a second instance, or a Redis that is shared or outside the node, the cross-instance
> channel needs its own evidence of message origin, replay protection, least-privilege access, idempotency and recovery.
> PostgreSQL stays the durable record in every setup.

What makes delivery work across instances, and what still doesn't:

- **Durable state (source of truth) — Postgres, always instance-independent.**
  Every Trade/Message/Escrow/Dispute write, and the full `durable_events`
  event log (`PostgresEventStore`, RFC-010), lands in Postgres regardless
  of which instance handled the request. Restarting or replacing any
  instance never loses data.
- **Real-time push across instances — Redis Pub/Sub, a signal only.**
  `PostgresEventStore.publish()` broadcasts every event on
  `sails:cross-instance-events` (see `docs/DATABASE.md`'s Redis key
  table) so an instance whose WS clients didn't originate an event still
  learns about it immediately and pushes it to its own connected
  sockets. If Redis is briefly unreachable, this fan-out fails silently
  and is logged — the durable write already succeeded either way; the
  only thing lost is *live* delivery to another instance's sockets for
  events published during the outage (not: the events themselves, which
  remain queryable via `getEvents()`/reconcile). The subscriber
  reconnects and resumes automatically once Redis recovers — no app
  restart needed.
- **Which sockets get a push — process-local, and correctly so.**
  `chat-room-registry.ts`'s room membership is a plain in-process `Map`,
  one instance's own view of who's currently connected to *it*. This is
  deliberately not shared — fixing the event fan-out above is sufficient,
  since each instance already only needs to know about its own sockets.
- **Auth-tier and critical-tier rate limits — shared via Redis.**
  `/v1/identity/challenge`+`authenticate` and the dispute/capability-revoke/
  agent-intent routes share one counter across every instance
  (`common/middleware/redis-rate-limit.ts`) instead of each instance
  getting its own full budget. Both fail closed (503) if Redis is
  unreachable — both tiers already hard-depend on Redis independent of
  rate limiting (session/challenge lookups), so this adds no new failure
  mode. The global and WS-message tiers stay local/per-instance,
  unchanged, by design (low-severity volume ceiling, not a security
  boundary in the same sense).
- **Escrow circuit breaker — process-local by design, not a gap.**
  `escrow-circuit-breaker.ts` is a secondary fast-reject optimization; the
  real correctness guarantee is `claimEscrowTransition()`'s atomic
  Postgres `updateMany`+count-check, which is already instance-independent.
  Not moved to Redis.
- **`pearNodeRegistry` / Pears-HyperDHT P2P transport — process-local,
  a real deployment constraint, not fixed by this mission.** A `PearNode`
  holds live DHT/socket state with no serializable resumable form — a
  participant's real-time P2P connection is pinned to whichever instance
  first accepted it. Postgres reconciliation (RFC-011,
  `reconcileTrade()`) is what a client should fall back to for anything
  missed, same as it already is for any transient drop.
- **WS-ticket single-use property (GET-then-DEL)** — a documentation-only
  note carried over from Missão 08A's audit, not escalated: a real
  window exists in principle between reading and deleting a ticket in
  Redis where two racing requests could theoretically both see it valid.
  No real replay was produced during this mission's multi-instance
  testing; left as a known, disclosed limitation rather than a fixed
  finding.
- **OpenProof evidence storage — instance-independent ONLY when
  `EVIDENCE_PROVIDER=s3` (Issue #265).** `LocalFilesystemEvidenceProvider`
  (this section's silence on evidence storage before Issue #265 was
  itself a gap, found during Missão/Issue #234's own audit) writes to a
  path on the container's own local disk — not shared across instances
  and not durable across a redeploy. `S3EvidenceProvider`
  (`src/modules/open-proof/s3-evidence-provider.ts`) is the
  instance-independent, restart-durable alternative: any S3-compatible
  bucket (AWS S3, Cloudflare R2, MinIO) reachable by every instance.
  `config/index.ts` refuses to boot in production with
  `EVIDENCE_PROVIDER` unset/`local-fs` — see §8's env var table pattern;
  set `EVIDENCE_PROVIDER=s3` plus `EVIDENCE_S3_BUCKET`/
  `EVIDENCE_S3_ACCESS_KEY_ID`/`EVIDENCE_S3_SECRET_ACCESS_KEY` (and
  `EVIDENCE_S3_ENDPOINT`/`EVIDENCE_S3_REGION`/`EVIDENCE_S3_FORCE_PATH_STYLE`
  for a non-AWS S3-compatible vendor).

None of the above requires sticky sessions at the load balancer — any
instance can serve any HTTP request or accept any new WebSocket
connection; a client's own SDK-side reconnect-with-backoff handles
picking up wherever it lands next.

### 9.1 Background sweepers — SINGLE-ACTIVE-WORKER constraint (Missão 11 Fase 8.1, not yet lifted)

The HTTP/WebSocket multi-instance safety proven above does **not** extend
to the background sweepers (`app.ts`'s `setInterval`-based jobs:
escrow-timelock, dispute-auto-resolution, MULTISIG fee-confirmation, and
the two Fase 8.1 reorg sweepers). Each is a plain per-process timer with
no cross-instance coordination — running two or more instances with any
of these sweepers enabled means **every** instance independently runs
its own copy on its own schedule.

This was deliberately **not** re-architected into a distributed
coordination system for the first controlled launch, per this Fase's own
"do not expand architecture merely to claim multi-instance readiness"
instruction. What is and isn't actually at risk, reasoned from the code
that exists today:

- **State corruption: not expected.** Every sweeper's actual state
  transition goes through the same atomic Postgres primitives the
  multi-instance HTTP proof above already relies on
  (`claimEscrowTransition()`'s conditional `updateMany`,
  `transitionCollectionStatus()`, `recordReorgAndRevert()`'s own status
  check) — a second instance's concurrent attempt on the same row loses
  the race and no-ops or is rejected, the same way two concurrent HTTP
  requests already are proven to behave.
- **Real, present cost: duplicate work.** Two instances both sweeping on
  the same interval means duplicate explorer API calls (MULTISIG
  confirmation/reorg sweepers), duplicate query load, and duplicate log
  noise for the same underlying event — wasteful, not corrupting.
- **Not independently verified under two real concurrent instances** —
  unlike the HTTP/WS proof above (genuinely tested with separate Node
  processes), this reasoning has not been exercised the same way for the
  sweepers specifically. Treated as unverified, not assumed safe.

**Operational constraint for the first controlled launch:** enable sweeper
feature flags (`ESCROW_TIMELOCK_SWEEPER`, `DISPUTE_AUTO_RESOLUTION_SWEEPER`,
`MULTISIG_FEE_CONFIRMATION_SWEEPER`, `MULTISIG_FEE_REORG_SWEEPER`,
`MULTISIG_FUNDING_REORG_SWEEPER`) on **exactly one** designated instance;
leave them unset (the default) on every other instance. This requires no
code change — every sweeper is already off by default and independently
flag-gated per instance's own environment.

**If/when a genuine need for sweepers-on-every-instance arises:** the
smallest deterministic fix, proposed here rather than built (per this
Fase's own instruction to propose before introducing new distributed
coordination), is a short-TTL Redis lease acquired at the top of each
sweeper tick (`SET sweeper:<name>:lease <instanceId> NX PX <intervalMs>`)
— only the instance holding the lease for that tick actually runs the
sweep body; every other instance's tick is a fast no-op. Redis is already
a hard dependency for this codebase (sessions, rate limiting, cross-
instance pub/sub), so this adds no new infrastructure, only a small,
well-understood locking primitive — not implemented in this phase.

## 6.4 Database environment marker `deployment_mode` (F4, CTO Despacho 030 gate 3)

The escrow commitment-pair trigger requires a COMMITTED pair for **every** escrow type. `MOCK` is exempt **only while the table `deployment_mode` has its single row** (`development` or `test`). The migration inserts **nothing**: a database with no row **is production**, and `MOCK` needs a COMMITTED pair there like any other type. There is no `production` value.

- **Production:** never insert the row. The runtime role has `SELECT` only (`scripts/db/runtime-grants.sql`); only the database admin can write it. The server **refuses to start** in production if the row exists (`src/common/database/deployment-mode.ts`, called from `startServer`).
- **Local development:** after `npm run db:local:start` and the migrations, set the row as the admin: `ADMIN_DATABASE_URL=postgresql://postgres:password@localhost:5432/sails_protocol npm run db:mode:dev`.
- **Tests / CI:** the integration harness inserts `test` itself (guarded by `SAILS_INTEGRATION_TEST_DB_CONFIRMED` and the local host/name allowlist). The restricted-runtime CI lane runs `node scripts/db/set-deployment-mode.js test` as the admin before switching to `sails_runtime`.
- **Residual risks (declared):** an admin inserting `test` into a production database is a trusted, audited action (`created_by = current_user`), and the boot check then stops the server; MOCK fixtures fail until the row is set, including the restricted-runtime lane.

### 6.4.1 What the `deployment_mode` row does and does not protect (Despacho 031)

- **Detection, three layers:** the boot check (start-up), a periodic check on the reconcile interval (logs an ERROR naming the row), and `/health/ready` (503 `not_ready`, check `deployment_mode`, plus an ERROR log). A row written later by the admin in a running production process is therefore noticed within one interval and makes readiness fail, not only at the next restart.
- **Limit of `isProduction` / `NODE_ENV`:** every one of these checks runs only when the process believes it is production (`config.isProduction`, from `NODE_ENV`). A test database promoted to production **without** removing the row, run by a process that is *not* configured as production, is not detected by the application; the escrow trigger then treats `MOCK` as exempt. The database cannot know the environment by itself (a GUC was rejected: it is not a trusted input).
- **What the admin can do:** the role that writes the row is the same role that can `DROP`/`DISABLE` any F3/F4 trigger and `UPDATE` any table. The row only makes one of those powers **auditable** (`created_by = current_user`); it does not shrink the admin's power. Production safety against the runtime role and against configuration mistakes holds; against a malicious admin it does not, and is not claimed to.
- **Operational mitigation (required):** segregate the admin role from the application and from developers; audit DDL/DML on `deployment_mode` and on trigger changes (e.g. `pgaudit`, cloud audit logs); alarm on any row in `deployment_mode` in production databases (the ERROR log above is the application-side signal); never restore a test dump into a production database without clearing the row.

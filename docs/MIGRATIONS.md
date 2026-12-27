# Database migrations: classification, controls and expand/contract

Status: CURRENT (2026-10-24, introduced by P3-R3). Scope: `prisma/migrations/*/migration.sql` and how a release applies them.
This document describes controls that exist in the repository; where a control is only planned it says so.

## Why this matters for a self-hosted operator

A self-hosted node updates by running the migration job first and starting the new server second
(`docs/SELF_HOSTING.md`, `docs/DEPLOYMENT.md` 6.0). During the update, and after a rollback, the **previous** server
version runs against a **newer** schema. A migration that removes or reshapes something the previous version still uses
turns a routine update (or its rollback) into an outage, and the operator has no vendor to call. The controls below make
that visible in review and in CI.

## Classification

Every migration is classified by `scripts/migration-lint.js`, statement by statement (comments, string literals and
trigger-function bodies are ignored; a constraint added to a table created by the same migration is not a risk because the
table is empty):

| Class | Typical statements | What it means for the previous server version |
|---|---|---|
| `additive` | `CREATE TABLE`, `ADD COLUMN` (nullable or with `DEFAULT`), `CREATE INDEX`, `ALTER TYPE ... ADD VALUE`, constraints on a new table | Keeps working. |
| `potentially-destructive` | `DROP INDEX/CONSTRAINT/TRIGGER/FUNCTION/VIEW/DEFAULT`, `ALTER COLUMN ... TYPE`, `SET NOT NULL`, `RENAME`, `ADD COLUMN ... NOT NULL` without `DEFAULT`, new `UNIQUE`/`FOREIGN KEY`/`CHECK` over an existing table, `UPDATE` | May break old code, or may fail on existing data and block the rollout. Needs a reviewed reason. |
| `destructive` | `DROP TABLE`, `DROP COLUMN`, `DROP TYPE/SCHEMA`, `TRUNCATE`, `DELETE FROM` | Loses data or an old code path. Needs a reviewed reason and an earlier expand step. |

The classification is a lint, not a proof: it reads SQL text. It cannot see that an `UPDATE` is harmless, or that a data
migration written in a function body is not. Reviewers decide; the lint makes sure they are asked.

## Controls in CI (`ci.yml`, step "Migration lint and old-version compatibility probe")

1. **Immutability.** `scripts/migration-lint.baseline.json` freezes every shipped migration with its SHA-256. Editing a
   frozen file fails CI, because the server compares Prisma's stored checksum with these exact bytes (no line-ending
   normalisation; `.gitattributes` pins the SQL to LF). Removing a frozen migration also fails.
2. **Annotation for non-additive new migrations.** A migration that is not in the baseline and is not `additive` must start
   with a line of the form

   ```
   -- migration-class: contract: <why this is safe, and which release stopped using the old shape (20+ characters)>
   ```

   Without it CI fails. The annotation is the author's statement that the expand/contract steps below were followed; it is
   a prompt for the reviewer, not a replacement for review.
3. **Can the previous server work on the new schema?** Every new migration, `additive` too, answers in one line of its SQL:

   ```
   -- previous-server: refuse: <reason, 20+ characters>
   -- previous-server: ok: <reason, 20+ characters>
   ```

   Answer `refuse` when the previous server would write wrongly, or would not see something it needs (a new escrow type, a
   new kind of record), and add the migration to `deploy/self-host/contract-migrations.list`: a test compares the two. A
   `refuse` migration also creates a table in `public` with a plain `CREATE TABLE`: the one the change needs or, when it
   needs none, an empty marker with class `read` in `scripts/db/runtime-grants.sql`. A migration that drops, renames or moves a
   table, or drops a schema, is itself `refuse` and creates another. The
   21 migrations published before this rule are answered in `scripts/migration-previous-server.published.json`, a closed
   record bound to their exact bytes; their SQL is not edited.
4. **Old-version compatibility probe** (`scripts/migration-compat-probe.js`). On a throwaway database it applies the
   frozen migrations (what the previous release shipped), snapshots `information_schema`, applies the new migrations, and
   snapshots again. It fails on a removed table or column, a changed column type, a column that became `NOT NULL`, a new
   `NOT NULL` column without `DEFAULT` on an existing table, or a removed enum value. New tables, new nullable/defaulted
   columns and new enum values pass. It creates and drops its own database; it never touches an existing one.
5. **Freezing at release.** When a release is cut, `node scripts/migration-lint.js --write-baseline` records the
   migrations it shipped, each with its answer about the previous server. That is a reviewed commit: it is what turns "new" into "shipped" for the two controls above.

What the probe does **not** prove: that the previous server's *queries* still work (it compares the schema shape, not the
code); behaviour of data migrations on production-sized data; lock durations. These need staged tests, which have not
been run.

## Expand / contract: how to change a shape safely

A breaking change is split across at least two releases; the migration for the second may only ship after the first has
been out long enough that nobody is expected to roll back past it.

| Change | Release N (expand) | Release N+1 or later (contract) |
|---|---|---|
| Drop a column | Stop reading and writing it in code; keep the column. | `DROP COLUMN`, annotated, after N is the oldest version anyone may roll back to. |
| Rename a column | Add the new column, write both, backfill, read the new one. | Drop the old column (as above). |
| Change a column type | Add a new column of the new type, write both, backfill. | Switch reads, then drop the old column. |
| Make a column `NOT NULL` | Backfill, write non-null values from code. | `SET NOT NULL`, annotated. |
| New `UNIQUE`/`FOREIGN KEY` over existing rows | Ship code that already respects it; check existing data for violations. | Add the constraint, annotated. |
| Remove an enum value | Stop writing it; migrate existing rows. | Recreate the type without it, annotated. |

Rollback rule that follows: **a release can be rolled back by restarting the previous image only if none of its migrations
is on `deploy/self-host/contract-migrations.list`.** Being `additive` is not enough: a new table may hold records the
previous server needs and does not read. `sails-node rollback`, the automatic rollback of a failed update and an `update` to
an older version refuse on that list; the pre-update backup is then the recovery path (docs/SELF_HOSTING.md, Roll back).

## Hard rules

- Never edit a migration that has shipped; write a new one.
- Never run migrations against a shared or production database from a development machine or from CI. CI uses its own
  throwaway PostgreSQL; the probe creates its own database inside it.
- A migration that fails halfway leaves a failed row in `_prisma_migrations` (Prisma error P3009). The migration gate
  (`src/common/database/migration-gate.ts`) ignores a failed row for a migration this image does not ship and refuses to
  boot on one it does; recovery is described in `docs/SELF_HOSTING.md`.

## Known limits of the existing history

The baseline freezes 37 migrations as they were on 2026-10-24: 25 additive, 11 potentially-destructive and 1 destructive
by this lint (`20260809090000_remove_offer_requires_kyc` drops `offers.requiresKyc`; the compatibility probe flags it
against a baseline that predates it, which is the check working on real history). That is a measurement of history, not a
defect list: most potentially-destructive entries are unique indexes or foreign keys added to tables that existed at the time. They are frozen without annotations because they already
shipped; the controls apply to everything after them.

## Reconciled history: the extension (DEP-022, 2026-11-29)

Twenty-seven more migrations reached `main` after that baseline (up to `20261207120000_commitment_pairs_v2_tag`). Annotating them would change the bytes, and therefore the
checksum, of migrations that are already applied, so they are NOT edited. `scripts/migration-lint.extension-20261129.json` records, for each one, the exact SHA-256 taken from
`main` fdd66eb8 (the first 25 are unchanged since b323fb2a), the class this script computes, and an individual review (real class and reason). Rules:

- An extension entry is enforced only when its directory exists in the tree (the corrective branch does not contain `main`'s migrations yet); a present file with another hash is an EDITED migration.
- The NORMAL lint (every run, not only `--verify-extension`) enforces the record of the extension file: the 40-hex `main` SHA, the `sunset`, `expectedCount` equal to the number of entries, an individual review on each, the duplicate pair
  bound to entries of the file, and a recorded class that still matches what the script computes for every migration present. An entry already folded into the baseline is refused ("the extension may only add"), which forces removing the file
  at the next `--write-baseline`. `tests/migrationLintHardening.test.ts` pins the REAL file (the 27 exact names, count 27, `main` fdd66eb8 and the pair): editing the extension, for example adding a 28th entry together with `expectedCount: 28`, fails the suite and needs a new review. The 26th, `20261205120000_escrow_client_key_addr_unique` (reviewed 2026-12-05), alters no row: it refuses funded or pending-round MULTISIG escrows and duplicate client-key addresses, then creates a partial unique index; an app rollback below it is refused, because the previous server writes `fundedAmount` in sats into that BTC column. The 27th, `20261207120000_commitment_pairs_v2_tag` (reviewed 2026-12-07, corrected after #924 reached `main`), replaces one CHECK of `commitment_pairs`; an app rollback below it is refused, because the previous server does not understand V2 pairs. `tests/integration/commitmentPairV2Upgrade.test.ts` proves it on PostgreSQL: the upgrade from the schema before it with V1 pairs stored, a V2 pair afterwards, and the kit refusing to start the previous server.
- `node scripts/migration-lint.js --verify-extension` checks, on a tree that contains them, that every hash, class and review matches (and that all 27 are present). The extension can only add; it never rewrites a baseline entry.
- The baseline and the extension lift only the **annotation** requirement of the lint. The compatibility probe still treats every migration of the extension as new and tests all of them.
- Timestamps are unique. The single historical duplicate, `20261031120000_dispute_auto_proposal_generation_outbox` and `20261031120000_intent_event_outbox` (independent migrations of #308 and #253, composed
  on `main` on 2026-11-01), is tolerated only as that pair, bound to both names and both hashes. Any other collision, including with a historical timestamp, is a violation. Never rename an applied migration: `_prisma_migrations` stores the name.
- The lint reads comments, strings and quoted identifiers independently (an apostrophe in a `--` comment cannot hide SQL), looks inside `DO` blocks (a `DO` block is at least potentially-destructive), and sees data statements inside parentheses (CTEs).
- The extension is temporary, never a permanent exception: at the next release freeze its entries are folded into the baseline (`node scripts/migration-lint.js --write-baseline`, a reviewed change) and the file is removed. It cannot grow (`expectedCount` is closed and `--verify-extension` refuses anything not already recorded); the field `sunset` states this and is required.
- Deliberate contract changes in the extension (`20261122120000_escrow_type_drop_default`, `20261122122000_f4_escrow_commitment_binding`; also the write-once and guard migrations) are not waived: they need the controlled N-1 transition (quiescence of
  old writers, backup, checkpoint, migration, integrity check, validation of the new version).

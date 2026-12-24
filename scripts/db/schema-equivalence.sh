#!/usr/bin/env bash
# scripts/db/schema-equivalence.sh — DEP-022-D1-03 (CTO, option B). Read-only. Decides whether a database that has no migration history may be
# baselined (docs/DEPLOYMENT.md 6.0.1). Anything but "SCHEMA-EQUIVALENCE: EQUIVALENT" with exit 0 is a STOP.
#
#   schema-equivalence.sh <pg-container> <reference-conninfo> <target-conninfo> <prisma-diff-of-the-reference.sql>
#
#   A  target vs REFERENCE (a throwaway PostgreSQL of the same major, created by the committed migrations + bootstrap-roles.js + runtime-grants.sql):
#      the full schema dump of `public`, privileges included, must be identical. No allowlist. Schema sails_meta is outside A on purpose:
#      runtime-grants.sql deletes and rewrites it on every migration job, so it is never a property the baseline records.
#   B  reference vs prisma/schema.prisma: the statements of `prisma migrate diff --script` must be exactly scripts/db/expected-prisma-drift.sql.
#   C  no SECURITY DEFINER function of `public` is executable by PUBLIC in the target (defence in depth, independent of A).
#
# pg_dump and psql are the ones inside <pg-container>, for both sides. Passwords go in PGPASSWORD, never in a conninfo.
set -euo pipefail

# Closed, anchored lists: only pg_dump / prisma decoration is removed, never a statement.
normalize_dump() { sed -E '/^\\restrict /d; /^\\unrestrict /d; /^--$/d; /^-- (Name: |Dumped |PostgreSQL database dump)/d; /^$/d'; }
normalize_drift() { sed -E '/^\/\*$/,/^\*\/$/d; /^-- [A-Za-z]+$/d; /^$/d'; }
case "${1:-}" in
  --normalize-dump) normalize_dump; exit ;;
  --normalize-drift) normalize_drift; exit ;;
esac

[ "$#" -eq 4 ] || { echo "usage: $0 <pg-container> <reference-conninfo> <target-conninfo> <prisma-diff-of-the-reference.sql>" >&2; exit 64; }
CONTAINER="$1" REFERENCE="$2" TARGET="$3" PRISMA_DIFF="$4"
EXPECTED="${EXPECTED_DRIFT:-$(dirname "$0")/expected-prisma-drift.sql}"
TMP="$(mktemp -d)"
trap 'rm -rf "$TMP"' EXIT

dump() { docker exec -e PGPASSWORD "$CONTAINER" pg_dump -d "$1" --schema-only --no-owner -n public -T public._prisma_migrations; }
dump "$REFERENCE" | normalize_dump >"$TMP/reference.sql"
dump "$TARGET" | normalize_dump >"$TMP/target.sql"
grep -q '^CREATE TABLE ' "$TMP/reference.sql" || { echo "SCHEMA-EQUIVALENCE: STOP: the reference dump has no table" >&2; exit 1; }
normalize_drift <"$PRISMA_DIFF" >"$TMP/drift.sql"
sed -E '/^--/d; /^$/d' "$EXPECTED" >"$TMP/expected.sql"
PUBLIC_DEFINERS="$(docker exec -e PGPASSWORD -e PGOPTIONS='-c search_path=pg_catalog,pg_temp' "$CONTAINER" psql -d "$TARGET" -v ON_ERROR_STOP=1 -Atc \
  "select p.oid::regprocedure from pg_proc p join pg_namespace n on n.oid = p.pronamespace
    where n.nspname = 'public' and p.prosecdef
      and exists (select 1 from aclexplode(coalesce(p.proacl, acldefault('f', p.proowner))) a where a.grantee = 0 and a.privilege_type = 'EXECUTE')
    order by 1")"

stop=0
if ! diff -u "$TMP/reference.sql" "$TMP/target.sql" >"$TMP/a.diff"; then
  echo "SCHEMA-EQUIVALENCE: STOP A: the target differs from the database the migrations create"; cat "$TMP/a.diff"; stop=1
fi
if ! diff -u "$TMP/expected.sql" "$TMP/drift.sql" >"$TMP/b.diff"; then
  echo "SCHEMA-EQUIVALENCE: STOP B: the Prisma drift is not exactly $(basename "$EXPECTED")"; cat "$TMP/b.diff"; stop=1
fi
if [ -n "$PUBLIC_DEFINERS" ]; then
  echo "SCHEMA-EQUIVALENCE: STOP C: SECURITY DEFINER functions executable by PUBLIC:"; echo "$PUBLIC_DEFINERS"; stop=1
fi
[ "$stop" -eq 0 ] || exit 1
echo "SCHEMA-EQUIVALENCE: EQUIVALENT"

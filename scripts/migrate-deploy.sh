#!/bin/sh
# Entrypoint of the `migrate` image (Dockerfile target `migrate`): applies the committed
# Prisma migrations to the database in DATABASE_URL, then proves the result with
# `migrate status`. Exit 0 ONLY when the database is fully migrated; any other outcome
# exits non-zero, which is what blocks the rollout of the new server version
# (docker-compose `service_completed_successfully`, or the platform's pre-deploy job).
#
# It never runs implicitly on server start (see the Dockerfile header) and it does not log
# the connection string: Prisma prints host/database names only, and this script prints
# nothing derived from DATABASE_URL.
set -eu

# prisma.config.ts falls back to a localhost URL when DATABASE_URL is unset (convenient for
# `npm test`); a migration job must never do that — it would either fail confusingly or,
# worse, migrate whatever happens to listen on localhost.
#
# Role-segregated databases (CTO 225, DEP-022 work B): prisma.config.ts connects with MIGRATION_DATABASE_URL (sails_migrator) when it is set and
# falls back to DATABASE_URL (the application's role). Either one must be set here. When MIGRATION_DATABASE_URL is set, the runtime privilege matrix
# (scripts/db/runtime-grants.sql, idempotent, fail-closed on an unclassified table) is applied AFTER the migrations, exactly as main's
# scripts/migrate-deploy-safe.sh does. Without it nothing changes: the job behaves as before and applies no grants.
if [ -z "${MIGRATION_DATABASE_URL:-}" ] && [ -z "${DATABASE_URL:-}" ]; then
  echo "migrate: DATABASE_URL is not set; refusing to run (no localhost fallback for migrations)" >&2
  exit 64
fi

PRISMA="node node_modules/prisma/build/index.js"

echo "migrate: applying pending migrations"
$PRISMA migrate deploy
echo "migrate: verifying"
$PRISMA migrate status
if [ -n "${MIGRATION_DATABASE_URL:-}" ]; then
  echo "migrate: applying the runtime privilege matrix (scripts/db/runtime-grants.sql)"
  $PRISMA db execute --file scripts/db/runtime-grants.sql
fi
echo "migrate: database is up to date"

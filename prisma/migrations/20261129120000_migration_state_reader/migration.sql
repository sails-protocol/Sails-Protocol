-- R7 (DEP-022, CTO 31 CP079 D3, option b): a read-only view of Prisma's migration bookkeeping for the application role.
--
-- The production boot gate (src/common/database/migration-gate.ts) must read which migrations are applied, but the runtime privilege
-- matrix (CTO 225, scripts/db/runtime-grants.sql) never grants the runtime any access to _prisma_migrations, and
-- tests/integration/runtimePrivileges.test.ts asserts it. This function is the ONLY door: it returns exactly four fields
-- (migration_name, checksum, finished_at, rolled_back_at; never `logs`, which can carry SQL error text), runs as its owner (the migration
-- role), and is executable by the runtime role alone (the GRANT is in scripts/db/runtime-grants.sql: the runtime role may not exist yet
-- when migrations run). Direct SELECT on _prisma_migrations stays forbidden.
--
-- Safety properties, each proven in tests/integration/runtimePrivileges.test.ts and re-checked at every production boot
-- (src/common/database/runtime-privileges.ts):
--   * SECURITY DEFINER with a FIXED search_path (pg_catalog, pg_temp): nothing a caller creates can shadow a name, and the table is
--     schema-qualified;
--   * STABLE, static SQL (no EXECUTE, no parameters);
--   * EXECUTE revoked from PUBLIC (PostgreSQL grants it by default on a new function);
--   * owned by the migration role, which is neither a superuser nor the runtime (an administrator-created copy would run as a superuser).
--
-- Additive: one new function; no table, column or data is touched. It is NOT a contract migration (deploy/self-host/contract-migrations.list
-- is unchanged): an older server never calls it.
--
-- Reversal (manual, not applied automatically): DROP FUNCTION public.sails_migration_state();  (the production gate then refuses to boot,
-- by design, until a version that does not need it is deployed.)

SET lock_timeout = '5s';
-- A SQL function's body is validated when it is created, which needs public._prisma_migrations to exist. Prisma always has that table, but this file is also replayed as raw SQL
-- (the compatibility probe and several tests apply each migration.sql to a scratch database without Prisma's bookkeeping): the body is then checked at call time instead.
SET check_function_bodies = off;

CREATE OR REPLACE FUNCTION public.sails_migration_state()
RETURNS TABLE (migration_name varchar, checksum varchar, finished_at timestamptz, rolled_back_at timestamptz)
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
  SELECT m.migration_name, m.checksum, m.finished_at, m.rolled_back_at
    FROM public._prisma_migrations m
$$;

REVOKE ALL ON FUNCTION public.sails_migration_state() FROM PUBLIC;

RESET check_function_bodies;
RESET lock_timeout;

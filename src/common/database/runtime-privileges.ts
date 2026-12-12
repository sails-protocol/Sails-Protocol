/**
 * Runtime database privilege check (CTO 221/225/230).
 *
 * The write-once guarantees (offer_envelopes, escrow_pending_round_retirements,
 * ...) are triggers. A role that owns a table can disable its trigger, and a
 * superuser can bypass it with session_replication_role = replica, so they only
 * hold if the application's own connection is neither. This check runs once at
 * boot (startServer) and, in production, refuses to start when the connected
 * role could bypass them or holds any privilege beyond its classification.
 * Roles and grants come from scripts/db/bootstrap-roles.js and
 * scripts/db/runtime-grants.sql; the latter records the classification it
 * applied in schema sails_meta, which is the one inventory read here.
 */
import { prisma } from '.'
import { config } from '../../config'
import { childLogger } from '../logger'

export type PrivilegeCheckMode = 'enforce' | 'warn' | 'off'

type Query = (sql: TemplateStringsArray, ...values: unknown[]) => Promise<unknown>

interface ExcessPrivilege { name: string; privilege: string; col: string | null; class: string | null }

/** Every reason the current connection could bypass a write-once guard; empty means it cannot. */
export async function inspectRuntimePrivileges(query: Query = prisma.$queryRaw.bind(prisma) as Query): Promise<string[]> {
  const [role] = (await query`
    SELECT current_user AS name, r.rolsuper, r.rolcreaterole, r.rolcreatedb, r.rolreplication, r.rolbypassrls,
      (SELECT count(*)::int FROM pg_auth_members m WHERE m.member = r.oid) AS memberships,
      (SELECT count(*)::int FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
        WHERE n.nspname = 'public' AND c.relowner = r.oid) AS owned_relations,
      (SELECT d.datdba = r.oid FROM pg_database d WHERE d.datname = current_database()) AS owns_database,
      (SELECT n.nspowner = r.oid FROM pg_namespace n WHERE n.nspname = 'public') AS owns_schema,
      (SELECT count(*)::int FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
        WHERE n.nspname = 'public' AND p.proowner = r.oid) AS owned_routines,
      has_schema_privilege(r.oid, 'public', 'CREATE') AS can_create,
      has_database_privilege(r.oid, current_database(), 'CREATE') AS can_create_schema,
      has_database_privilege(r.oid, current_database(), 'TEMP') AS can_temp
    FROM pg_roles r WHERE r.rolname = current_user`) as Array<Record<string, unknown>>
  const findings: string[] = []
  if (role.rolsuper) findings.push('is a superuser')
  if (role.rolbypassrls) findings.push('has BYPASSRLS')
  if (role.rolcreaterole) findings.push('has CREATEROLE')
  if (role.rolcreatedb) findings.push('has CREATEDB')
  if (role.rolreplication) findings.push('has REPLICATION')
  if (Number(role.memberships) > 0) findings.push(`is a member of ${role.memberships} other role(s)`)
  if (Number(role.owned_relations) > 0) findings.push(`owns ${role.owned_relations} relation(s) in schema public`)
  if (role.owns_database) findings.push('owns the database')
  if (role.owns_schema) findings.push('owns schema public')
  if (Number(role.owned_routines) > 0) findings.push(`owns ${role.owned_routines} routine(s) in schema public`)
  if (role.can_create) findings.push('can CREATE in schema public')
  if (role.can_create_schema) findings.push('can CREATE schemas in the database')
  if (role.can_temp) findings.push('can create TEMP tables')

  // One inventory (N1): every EFFECTIVE privilege of this role, grants to PUBLIC included, table- or column-level
  // (N2), must be allowed by its table's recorded class or be a recorded one-column UPDATE. Unclassified allows nothing.
  const [{ installed }] = (await query`
    SELECT to_regclass('sails_meta.runtime_table_class') IS NOT NULL
       AND to_regclass('sails_meta.runtime_column_update') IS NOT NULL
       AND has_table_privilege('sails_meta.runtime_table_class', 'SELECT')
       AND has_table_privilege('sails_meta.runtime_column_update', 'SELECT') AS installed`) as Array<{ installed: boolean }>
  if (!installed) {
    findings.push('has no readable privilege classification (sails_meta; run scripts/db/runtime-grants.sql as the migrator)')
  } else {
    // N4 (CTO 242): the inventory itself must be read-only for this role, or it could rewrite its own classification.
    const [meta] = (await query`
      SELECT has_schema_privilege('sails_meta', 'CREATE') AS can_create,
             (SELECT n.nspowner = r.oid FROM pg_namespace n WHERE n.nspname = 'sails_meta') AS owns_schema,
             (SELECT count(*)::int FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
               WHERE n.nspname = 'sails_meta' AND c.relowner = r.oid) AS owned,
             (SELECT string_agg(c.relname || ':' || p.privilege, ', ' ORDER BY c.relname, p.privilege)
                FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
               CROSS JOIN (VALUES ('INSERT'), ('UPDATE'), ('DELETE'), ('TRUNCATE'), ('REFERENCES'), ('TRIGGER')) p(privilege)
               WHERE n.nspname = 'sails_meta' AND c.relkind IN ('r', 'p')
                 AND (has_table_privilege(c.oid, p.privilege)
                   OR CASE WHEN p.privilege IN ('INSERT', 'UPDATE', 'REFERENCES') THEN has_any_column_privilege(c.oid, p.privilege) ELSE false END)) AS writable
        FROM pg_roles r WHERE r.rolname = current_user`) as Array<{ can_create: boolean; owns_schema: boolean; owned: number; writable: string | null }>
    if (meta.can_create) findings.push('can CREATE in schema sails_meta')
    if (meta.owns_schema) findings.push('owns schema sails_meta')
    if (Number(meta.owned) > 0) findings.push(`owns ${meta.owned} relation(s) in schema sails_meta`)
    if (meta.writable) findings.push(`can modify the privilege classification (${meta.writable})`)
    const excess = (await query`
      WITH cls AS (SELECT table_name, class FROM sails_meta.runtime_table_class),
      allowed(class, privilege) AS (VALUES
        ('read', 'SELECT'), ('append', 'SELECT'), ('append', 'INSERT'),
        ('mutable', 'SELECT'), ('mutable', 'INSERT'), ('mutable', 'UPDATE'),
        ('append_delete', 'SELECT'), ('append_delete', 'INSERT'), ('append_delete', 'DELETE'),
        ('mutable_delete', 'SELECT'), ('mutable_delete', 'INSERT'), ('mutable_delete', 'UPDATE'), ('mutable_delete', 'DELETE')),
      tbl AS (SELECT c.oid, c.relname FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
               WHERE n.nspname = 'public' AND c.relkind IN ('r', 'p'))
      SELECT t.relname::text AS name, p.privilege, NULL::text AS col, k.class
        FROM tbl t
        CROSS JOIN (VALUES ('SELECT'), ('INSERT'), ('UPDATE'), ('DELETE'), ('TRUNCATE'), ('REFERENCES'), ('TRIGGER')) p(privilege)
        LEFT JOIN cls k ON k.table_name = t.relname
       WHERE has_table_privilege(t.oid, p.privilege)
         AND NOT EXISTS (SELECT 1 FROM allowed a WHERE a.class = k.class AND a.privilege = p.privilege)
      UNION ALL
      SELECT t.relname::text, p.privilege, a.attname::text, k.class
        FROM tbl t
        JOIN pg_attribute a ON a.attrelid = t.oid AND a.attnum > 0 AND NOT a.attisdropped
        CROSS JOIN (VALUES ('SELECT'), ('INSERT'), ('UPDATE'), ('REFERENCES')) p(privilege)
        LEFT JOIN cls k ON k.table_name = t.relname
       WHERE has_column_privilege(t.oid, a.attnum, p.privilege)
         AND NOT has_table_privilege(t.oid, p.privilege)
         AND NOT EXISTS (SELECT 1 FROM allowed al WHERE al.class = k.class AND al.privilege = p.privilege)
         AND NOT (p.privilege = 'UPDATE' AND EXISTS (SELECT 1 FROM sails_meta.runtime_column_update u
                                                       WHERE u.table_name = t.relname AND u.column_name = a.attname))
       ORDER BY 1, 2, 3`) as ExcessPrivilege[]
    for (const e of excess) {
      findings.push(`has ${e.privilege} on ${e.name}${e.col ? '.' + e.col : ''} beyond its privilege class (${e.class ?? 'unclassified'})`)
    }
  }

  // R7 (CTO 31 CP079 D3): the ONLY door to Prisma's migration bookkeeping is public.sails_migration_state() (migration 20261129120000).
  // Direct privileges on _prisma_migrations are already caught above (it has no class, so nothing is allowed). Here the function itself is
  // verified from the catalog, because a SECURITY DEFINER function is exactly as safe as its owner, its search_path and its ACL:
  // present, SQL, STABLE, SECURITY DEFINER with the fixed search_path, the exact four-field result, owned by a role with no elevated
  // attribute and not by the runtime, executable by this role and NOT by PUBLIC, and with static SQL.
  const readers = (await query`
    SELECT p.prosecdef AS secdef, p.provolatile::text AS volatility, p.proconfig::text[] AS config, l.lanname::text AS lang,
           pg_get_function_result(p.oid) AS result, p.prosrc AS body,
           (SELECT r.rolsuper OR r.rolcreaterole OR r.rolcreatedb OR r.rolreplication OR r.rolbypassrls FROM pg_roles r WHERE r.oid = p.proowner) AS owner_elevated,
           (p.proowner = (SELECT r.oid FROM pg_roles r WHERE r.rolname = current_user)) AS owned_by_this_role,
           (p.proowner = (SELECT s.nspowner FROM pg_namespace s WHERE s.nspname = 'public')) AS owner_is_schema_owner,
           has_function_privilege(current_user, p.oid, 'EXECUTE') AS can_execute,
           EXISTS (SELECT 1 FROM aclexplode(coalesce(p.proacl, acldefault('f', p.proowner))) a
                    WHERE a.grantee = 0 AND a.privilege_type = 'EXECUTE') AS public_execute
      FROM pg_proc p
      JOIN pg_namespace n ON n.oid = p.pronamespace
      JOIN pg_language l ON l.oid = p.prolang
     WHERE n.nspname = 'public' AND p.proname = 'sails_migration_state' AND p.pronargs = 0`) as Array<{
    secdef: boolean; volatility: string; config: string[] | null; lang: string; result: string; body: string
    owner_elevated: boolean; owned_by_this_role: boolean; owner_is_schema_owner: boolean; can_execute: boolean; public_execute: boolean
  }>
  const reader = readers[0]
  if (!reader) {
    findings.push('has no migration-state reader public.sails_migration_state() (apply the migrations of this version, then scripts/db/runtime-grants.sql)')
  } else {
    if (!reader.secdef) findings.push('sees public.sails_migration_state() without SECURITY DEFINER')
    if (reader.volatility !== 's') findings.push('sees public.sails_migration_state() that is not STABLE')
    if (reader.lang !== 'sql') findings.push(`sees public.sails_migration_state() written in ${reader.lang}, not static SQL`)
    if (JSON.stringify(reader.config ?? []) !== JSON.stringify(['search_path=pg_catalog, pg_temp'])) {
      findings.push('sees public.sails_migration_state() without the fixed search_path (pg_catalog, pg_temp)')
    }
    if (reader.result !== MIGRATION_STATE_RESULT) findings.push(`sees public.sails_migration_state() returning ${reader.result}, not exactly the four gate fields`)
    // The body runs with the owner's rights: it must be EXACTLY the migration's SELECT. A function with the same signature and another SELECT (another table or column)
    // would pass every check above, so the body (whitespace collapsed) is compared with the constant that tests/integration/migrationStateReader.test.ts keeps equal to the migration.
    if (reader.body.replace(/\s+/g, ' ').trim() !== MIGRATION_STATE_BODY) {
      findings.push('sees public.sails_migration_state() whose body is not exactly the reviewed SELECT from public._prisma_migrations (re-apply migration 20261129120000_migration_state_reader as the migration role)')
    }
    // The usual cause is a deploy outside the documented path (migrations run by the master or a superuser): the SECURITY DEFINER function then runs as that role.
    // An attribute check cannot see a privilege inherited by membership (a managed-database master is not a superuser but may belong to one), so the owner must also be
    // the owner of schema public, which the documented flow makes the migration role (scripts/db/bootstrap-roles.js; docs/DEPLOYMENT.md).
    if (reader.owner_elevated || reader.owned_by_this_role || !reader.owner_is_schema_owner) {
      const who = reader.owned_by_this_role ? 'this application role' : reader.owner_elevated ? 'a role with an elevated attribute' : 'a role that does not own schema public'
      findings.push(`sees public.sails_migration_state() owned by ${who}, so it would run with that role's privileges: ` +
        'as the administrator run ALTER FUNCTION public.sails_migration_state() OWNER TO sails_migrator, or run scripts/db/bootstrap-roles.js to return ownership to the migration role and then the migration job ' +
        '(docs/DEPLOYMENT.md, "The one door to the migration bookkeeping")')
    }
    if (reader.public_execute) findings.push('sees public.sails_migration_state() executable by PUBLIC')
    if (!reader.can_execute) findings.push('cannot EXECUTE public.sails_migration_state() (scripts/db/runtime-grants.sql grants it)')
  }
  return findings.map((f) => `database role ${String(role.name)} ${f}`)
}

/** The exact result of public.sails_migration_state() as pg_get_function_result prints it: the four fields the migration gate reads, nothing more. */
const MIGRATION_STATE_RESULT =
  'TABLE(migration_name character varying, checksum character varying, finished_at timestamp with time zone, rolled_back_at timestamp with time zone)'

/** The body of public.sails_migration_state() in migration 20261129120000, whitespace collapsed. A test keeps this equal to the migration file. */
export const MIGRATION_STATE_BODY = 'SELECT m.migration_name, m.checksum, m.finished_at, m.rolled_back_at FROM public._prisma_migrations m'

/** Production always enforces; elsewhere DB_PRIVILEGE_CHECK=enforce|warn opts in (default off). */
export function privilegeCheckMode(): PrivilegeCheckMode {
  if (config.isProduction) return 'enforce'
  const raw = process.env.DB_PRIVILEGE_CHECK
  return raw === 'enforce' || raw === 'warn' ? raw : 'off'
}

export async function assertRuntimeDatabasePrivileges(mode: PrivilegeCheckMode = privilegeCheckMode(), query?: Query): Promise<void> {
  if (mode === 'off') return
  const findings = await inspectRuntimePrivileges(query)
  if (findings.length === 0) return
  const message = `Refusing a privileged database connection for the runtime: ${findings.join('; ')}. ` +
    'Connect the application as sails_runtime (scripts/db/bootstrap-roles.js, docs/DEPLOYMENT.md).'
  if (mode === 'enforce') throw new Error(message)
  childLogger('database').warn({ msg: message })
}

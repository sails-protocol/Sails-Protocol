#!/usr/bin/env node
/**
 * Database role bootstrap (CTO 221/225). Run ONCE per database by the cluster
 * administrator, before `prisma migrate deploy`; safe to re-run (idempotent).
 *
 *   ADMIN_DATABASE_URL       superuser (or RDS master) URL of the target database
 *   SAILS_MIGRATOR_PASSWORD  password for sails_migrator (owns the schema, runs migrations)
 *   SAILS_RUNTIME_PASSWORD   password for sails_runtime (the application)
 *
 * Creates/realigns both login roles with no elevated attributes, removes every
 * role membership from the runtime, makes sails_migrator the owner of the
 * database, of schema public and of every object already in it (an existing
 * installation created by `postgres` is handed over in place: ownership only,
 * no row is read or changed), and revokes the default PUBLIC rights on the
 * database and on schema public, where PUBLIC keeps USAGE only. Schema sails_meta, when another role owns it (a
 * backup restored as the administrator), is handed over too: the schema and the two
 * tables of runtime-grants.sql, nothing else; anything else in it stops the bootstrap. Table privileges for the runtime are NOT set
 * here: scripts/db/runtime-grants.sql does that as sails_migrator after each
 * migration run.
 *
 * On Amazon RDS the master is rds_superuser, not a real superuser: grant it
 * membership in sails_migrator first (GRANT sails_migrator TO <master>) so it
 * may transfer ownership. Never point the application at the master.
 */
const { Client } = require('pg')

const MIGRATOR = 'sails_migrator'
const RUNTIME = 'sails_runtime'
const LOCKDOWN = 'NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS'

// Exactly what scripts/db/runtime-grants.sql creates in sails_meta. It runs as the migrator and writes to these tables, so code
// attached to them (trigger, rule, policy, check, default) would run too: anything not listed here is refused.
const META_TABLES = ['runtime_table_class', 'runtime_column_update']
const META_OBJECTS = [
  'table sails_meta.runtime_table_class',
  'type sails_meta.runtime_table_class',
  'column runtime_table_class.table_name text',
  'column runtime_table_class.class text',
  'table constraint runtime_table_class_pkey on sails_meta.runtime_table_class PRIMARY KEY (table_name)',
  "table constraint runtime_table_class_class_check on sails_meta.runtime_table_class CHECK ((class = ANY (ARRAY['read'::text, 'append'::text, 'mutable'::text, 'append_delete'::text, 'mutable_delete'::text])))",
  'table sails_meta.runtime_column_update',
  'type sails_meta.runtime_column_update',
  'column runtime_column_update.table_name text',
  'column runtime_column_update.column_name text',
  'table constraint runtime_column_update_pkey on sails_meta.runtime_column_update PRIMARY KEY (table_name, column_name)',
]

function required(name) {
  const value = process.env[name]
  if (!value) throw new Error(`${name} is required`)
  return value
}

async function upsertRole(client, role, password, extra) {
  const exists = await client.query('SELECT 1 FROM pg_roles WHERE rolname = $1', [role])
  const verb = exists.rowCount ? 'ALTER' : 'CREATE'
  await client.query(`${verb} ROLE ${client.escapeIdentifier(role)} WITH LOGIN ${LOCKDOWN} ${extra} PASSWORD ${client.escapeLiteral(password)}`)
}

/** Hands sails_meta to the migrator when another role owns the schema or one of its two tables; a normal installation is left as it is. */
async function handOverMeta(client) {
  const { rows } = await client.query(
    `SELECT 'SCHEMA' AS kind, 'sails_meta' AS name FROM pg_namespace WHERE nspname = 'sails_meta' AND pg_get_userbyid(nspowner) <> $1
     UNION ALL
     SELECT 'TABLE', format('sails_meta.%I', relname) FROM pg_class
      WHERE relnamespace = to_regnamespace('sails_meta') AND relname = ANY ($2) AND pg_get_userbyid(relowner) <> $1
     ORDER BY 1`, [MIGRATOR, META_TABLES])
  if (!rows.length) return
  for (const { kind, name } of rows) await client.query(`ALTER ${kind} ${name} OWNER TO ${client.escapeIdentifier(MIGRATOR)}`)
  // Checked after the change, inside the transaction: a refusal undoes everything. pg_depend lists whatever lives in the schema or hangs on the tables.
  const found = await client.query(
    `WITH t AS (SELECT oid, relname FROM pg_class WHERE relnamespace = to_regnamespace('sails_meta') AND relkind = 'r' AND relname = ANY ($1))
     SELECT DISTINCT concat_ws(' ', i.type, i.identity, pg_get_constraintdef(k.oid)) AS object
       FROM pg_depend d CROSS JOIN LATERAL pg_identify_object(d.classid, d.objid, 0) i
       LEFT JOIN pg_constraint k ON d.classid = 'pg_constraint'::regclass AND k.oid = d.objid
      WHERE ((d.refclassid = 'pg_namespace'::regclass AND d.refobjid = to_regnamespace('sails_meta'))
          OR (d.refclassid = 'pg_class'::regclass AND d.refobjid IN (SELECT oid FROM t)))
        AND i.type <> 'toast table' AND k.contype IS DISTINCT FROM 'n' -- NOT NULL is a constraint of its own from PostgreSQL 18 on
     UNION ALL
     SELECT format('column %s.%s %s', t.relname, a.attname, format_type(a.atttypid, a.atttypmod))
       FROM t JOIN pg_attribute a ON a.attrelid = t.oid WHERE a.attnum > 0 AND NOT a.attisdropped
     UNION ALL
     SELECT format('%s is not an ordinary table without row security', relname) FROM pg_class
      WHERE relnamespace = to_regnamespace('sails_meta') AND relname = ANY ($1) AND (relkind <> 'r' OR relispartition OR relrowsecurity OR relforcerowsecurity)`, [META_TABLES])
  const unknown = found.rows.map((r) => r.object).filter((o) => !META_OBJECTS.includes(o))
  if (unknown.length) {
    throw new Error(`schema sails_meta holds what this kit did not create (${unknown.join('; ')}): nothing was changed. If you do not need it, run as the administrator: DROP SCHEMA sails_meta CASCADE; it also drops whatever depends on that schema. Then run this again (the grant step rebuilds the schema)`)
  }
}

async function bootstrap() {
  const client = new Client({ connectionString: required('ADMIN_DATABASE_URL') })
  await client.connect()
  try {
    // First statement: names resolve in the system catalog only.
    await client.query('SET search_path = pg_catalog, pg_temp')
    const migratorPassword = required('SAILS_MIGRATOR_PASSWORD')
    const runtimePassword = required('SAILS_RUNTIME_PASSWORD')
    if (migratorPassword === runtimePassword) throw new Error('migrator and runtime passwords must differ')

    // Keep the passwords out of the server log (statement logging); a non-superuser admin (RDS) may not change it.
    await client.query("SET log_statement = 'none'").catch(() => {})
    await client.query('SET log_min_error_statement = panic').catch(() => {})
    // Roles, memberships and ownership commit together or not at all.
    await client.query('BEGIN')
    await upsertRole(client, MIGRATOR, migratorPassword, 'INHERIT')
    await upsertRole(client, RUNTIME, runtimePassword, 'NOINHERIT')
    // M-1b (GK): the reviewer ROLE that may execute a capacity unblock. NOLOGIN and empty: the cluster administrator grants it to the
    // independent reviewer's own LOGIN role. The M-1b migration REQUIRES it to exist (it never creates it) and fails closed otherwise.
    if (!(await client.query('SELECT 1 FROM pg_roles WHERE rolname = $1', ['sails_capacity_reviewer'])).rowCount) {
      await client.query(`CREATE ROLE sails_capacity_reviewer NOLOGIN ${LOCKDOWN}`)
    }

    // The runtime must not be able to SET ROLE to anything (migrator, admin, pg_* roles).
    const memberships = await client.query(
      `SELECT g.rolname FROM pg_auth_members m JOIN pg_roles g ON g.oid = m.roleid JOIN pg_roles u ON u.oid = m.member
       WHERE u.rolname = $1`, [RUNTIME])
    for (const { rolname } of memberships.rows) {
      await client.query(`REVOKE ${client.escapeIdentifier(rolname)} FROM ${client.escapeIdentifier(RUNTIME)}`)
    }

    const { rows: [{ db }] } = await client.query('SELECT current_database() AS db')
    const m = client.escapeIdentifier(MIGRATOR)
    await client.query(`ALTER DATABASE ${client.escapeIdentifier(db)} OWNER TO ${m}`)
    await client.query(`REVOKE ALL ON DATABASE ${client.escapeIdentifier(db)} FROM PUBLIC`)
    await client.query(`ALTER SCHEMA public OWNER TO ${m}`)
    await client.query('REVOKE CREATE ON SCHEMA public FROM PUBLIC')
    // The PostgreSQL default, lost when the schema is dropped and created again: the operator logins reach their functions through it.
    await client.query('GRANT USAGE ON SCHEMA public TO PUBLIC')

    // Every object in public not yet owned by the migrator; extension members are left to their extension.
    const owned = await client.query(
      `SELECT CASE c.relkind WHEN 'S' THEN 'SEQUENCE' WHEN 'v' THEN 'VIEW' WHEN 'm' THEN 'MATERIALIZED VIEW' ELSE 'TABLE' END AS kind,
              format('%I.%I', n.nspname, c.relname) AS name
         FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
        WHERE n.nspname = 'public' AND c.relkind IN ('r', 'p', 'S', 'v', 'm')
          AND pg_get_userbyid(c.relowner) <> $1
          AND NOT EXISTS (SELECT 1 FROM pg_depend d WHERE d.objid = c.oid AND d.deptype IN ('e', 'a')) -- extension members; sequences owned by a column follow their table
       UNION ALL
       SELECT 'ROUTINE', p.oid::regprocedure::text
         FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
        WHERE n.nspname = 'public' AND pg_get_userbyid(p.proowner) <> $1
          AND NOT EXISTS (SELECT 1 FROM pg_depend d WHERE d.objid = p.oid AND d.deptype = 'e')
       UNION ALL
       SELECT 'TYPE', format('%I.%I', n.nspname, t.typname)
         FROM pg_type t JOIN pg_namespace n ON n.oid = t.typnamespace
        WHERE n.nspname = 'public' AND t.typtype IN ('e', 'd', 'c') AND pg_get_userbyid(t.typowner) <> $1
          AND (t.typtype <> 'c' OR EXISTS (SELECT 1 FROM pg_class c WHERE c.oid = t.typrelid AND c.relkind = 'c'))
          AND NOT EXISTS (SELECT 1 FROM pg_depend d WHERE d.objid = t.oid AND d.deptype = 'e')`, [MIGRATOR])
    for (const { kind, name } of owned.rows) {
      await client.query(`ALTER ${kind} ${name} OWNER TO ${m}`)
    }
    await handOverMeta(client)
    await client.query('COMMIT')
    console.log(`bootstrap-roles: ${MIGRATOR} and ${RUNTIME} ready on ${db}; ownership moved for ${owned.rowCount} object(s); ${memberships.rowCount} runtime membership(s) revoked`)
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {})
    throw err
  } finally {
    await client.end()
  }
}

if (require.main === module) {
  bootstrap().catch((err) => {
    console.error(`bootstrap-roles failed: ${err.message}`)
    process.exit(1)
  })
}

module.exports = { bootstrap, MIGRATOR, RUNTIME }

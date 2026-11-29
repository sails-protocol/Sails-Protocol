/**
 * R7 (DEP-022, CTO 31 CP079 D3, option b): public.sails_migration_state(), the ONLY door through which the runtime role reads Prisma's
 * migration bookkeeping. A disposable database is bootstrapped (scripts/db/bootstrap-roles.js), migrated and granted exactly as production
 * is (scripts/migrate-deploy-safe.sh as sails_migrator), then driven as sails_runtime.
 *
 * Proves: the runtime still has NO privilege on _prisma_migrations (the assertion of runtimePrivileges.test.ts stays true); the function
 * returns exactly four fields and the same rows the administrator reads; its catalog entry is safe (SECURITY DEFINER, fixed search_path,
 * STABLE, static SQL, migration-role owner that is not elevated, no EXECUTE for PUBLIC or any unrelated role); and the production boot check
 * (runtime-privileges.ts) reports every way that safety can be lost.
 */
import { execFileSync } from 'child_process'
import { readFileSync } from 'fs'
import { join } from 'path'
import { randomUUID } from 'crypto'
import { Client } from 'pg'
import { createPostgresIntegrationHarness } from './postgresTestHarness'

const ROOT = join(__dirname, '..', '..')
const MIGRATOR_PASSWORD = `migrator-${randomUUID()}`
const RUNTIME_PASSWORD = `runtime-${randomUUID()}`
const OTHER_PASSWORD = `other-${randomUUID()}`
const FN = 'public.sails_migration_state()'

// The boot check normally reaches the database through the application's Prisma client. Here that client is replaced by the SAME tagged-template
// call backed by a pg connection AS sails_runtime, so the real runtime-privileges.ts runs against the real database role without generating a client.
const mockRuntimeConnection: { client: import('pg').Client | null } = { client: null }
jest.mock('../../src/common/database', () => ({
  prisma: {
    $queryRaw: async (strings: TemplateStringsArray, ...values: unknown[]) => {
      const text = strings.reduce((acc, part, i) => acc + part + (i < values.length ? `$${i + 1}` : ''), '')
      return (await mockRuntimeConnection.client!.query(text, values as unknown[])).rows
    },
  },
}))

function withUser(url: string, user: string | null, password: string | null, db: string): string {
  const u = new URL(url)
  if (user !== null) u.username = user
  if (password !== null) u.password = password
  u.pathname = `/${db}`
  return u.toString()
}

describe('R7 - public.sails_migration_state() is the only door to the migration bookkeeping (disposable PostgreSQL)', () => {
  jest.setTimeout(300_000)
  const pg = createPostgresIntegrationHarness()
  const dbName = `sails_r7_${randomUUID().replace(/-/g, '').slice(0, 12)}`
  let adminBase: Client
  let admin: Client
  let runtime: Client
  let other: Client
  let migratorUrl = ''
  let privileges: typeof import('../../src/common/database/runtime-privileges')

  beforeAll(async () => {
    await pg.probe()
    pg.requirePostgres('R7 migration state reader')
    const base = pg.getUrl()
    adminBase = new Client({ connectionString: base })
    await adminBase.connect()
    await adminBase.query(`CREATE DATABASE ${dbName}`)
    const adminUrl = withUser(base, null, null, dbName)
    migratorUrl = withUser(base, 'sails_migrator', MIGRATOR_PASSWORD, dbName)
    const runtimeUrl = withUser(base, 'sails_runtime', RUNTIME_PASSWORD, dbName)
    const env = { ...process.env, ADMIN_DATABASE_URL: adminUrl, SAILS_MIGRATOR_PASSWORD: MIGRATOR_PASSWORD, SAILS_RUNTIME_PASSWORD: RUNTIME_PASSWORD }
    execFileSync(process.execPath, ['scripts/db/bootstrap-roles.js'], { cwd: ROOT, env, stdio: 'pipe' })
    execFileSync('sh', ['scripts/migrate-deploy-safe.sh'], { cwd: ROOT, env: { ...env, MIGRATION_DATABASE_URL: migratorUrl }, stdio: 'pipe' })

    admin = new Client({ connectionString: adminUrl })
    await admin.connect()
    // An unrelated login role with nothing granted: it must not be able to read the migration state either.
    await admin.query(`CREATE ROLE sails_r7_other LOGIN PASSWORD '${OTHER_PASSWORD}'`)
    await admin.query(`GRANT CONNECT ON DATABASE ${dbName} TO sails_r7_other`)
    other = new Client({ connectionString: withUser(base, 'sails_r7_other', OTHER_PASSWORD, dbName) })
    runtime = new Client({ connectionString: runtimeUrl })
    await other.connect()
    await runtime.connect()

    mockRuntimeConnection.client = runtime
    privileges = require('../../src/common/database/runtime-privileges')
  })

  afterAll(async () => {
    await other?.end().catch(() => {})
    await runtime?.end().catch(() => {})
    await admin?.end().catch(() => {})
    if (adminBase) {
      await adminBase.query(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`).catch(() => {})
      await adminBase.query('DROP ROLE IF EXISTS sails_r7_other').catch(() => {})
      await adminBase.end()
    }
  })

  /** Runs a mutation as the administrator, then ALWAYS restores the exact state the migration and the grant script create. */
  async function mutated(sql: string[], restore: string[], check: () => Promise<void>): Promise<void> {
    try {
      for (const s of sql) await admin.query(s)
      await check()
    } finally {
      for (const s of restore) await admin.query(s)
    }
  }

  it('1. the runtime still has NO privilege on _prisma_migrations, table- or column-level, and a direct SELECT is refused', async () => {
    const { rows: [t] } = await admin.query(`SELECT has_table_privilege('sails_runtime', 'public._prisma_migrations', 'SELECT') AS sel,
        has_any_column_privilege('sails_runtime', 'public._prisma_migrations', 'SELECT') AS colsel`)
    expect(t).toEqual({ sel: false, colsel: false })
    await expect(runtime.query('SELECT * FROM _prisma_migrations')).rejects.toMatchObject({ code: '42501' })
    await expect(runtime.query('SELECT migration_name FROM public._prisma_migrations')).rejects.toMatchObject({ code: '42501' })
  })

  it('2. the runtime reads the migration state through the function: exactly four fields, the same rows as the administrator', async () => {
    const viaFunction = await runtime.query(`SELECT * FROM ${FN} ORDER BY migration_name`)
    expect(viaFunction.fields.map((f) => f.name)).toEqual(['migration_name', 'checksum', 'finished_at', 'rolled_back_at'])
    const direct = await admin.query('SELECT migration_name, checksum, finished_at, rolled_back_at FROM _prisma_migrations ORDER BY migration_name')
    expect(direct.rowCount).toBeGreaterThan(30)
    expect(viaFunction.rows).toEqual(direct.rows)
    const { rows: [{ all_applied }] } = await runtime.query(`SELECT bool_and(finished_at IS NOT NULL AND rolled_back_at IS NULL) AS all_applied FROM ${FN}`)
    expect(all_applied).toBe(true)
  })

  it('3. the catalog entry is safe: SECURITY DEFINER, fixed search_path, STABLE, static SQL, exact result, owned by the non-elevated migration role', async () => {
    const { rows: [f] } = await admin.query(`
      SELECT p.prosecdef, p.provolatile, p.proconfig, l.lanname, p.pronargs, p.proretset, pg_get_function_result(p.oid) AS result, p.prosrc,
             pg_get_userbyid(p.proowner) AS owner, r.rolsuper, r.rolcreaterole, r.rolcreatedb, r.rolreplication, r.rolbypassrls
        FROM pg_proc p JOIN pg_language l ON l.oid = p.prolang JOIN pg_roles r ON r.oid = p.proowner
       WHERE p.oid = '${FN}'::regprocedure`)
    expect(f).toMatchObject({ prosecdef: true, provolatile: 's', lanname: 'sql', pronargs: 0, proretset: true, owner: 'sails_migrator' })
    expect(f.proconfig).toEqual(['search_path=pg_catalog, pg_temp'])
    expect(f.result).toBe('TABLE(migration_name character varying, checksum character varying, finished_at timestamp with time zone, rolled_back_at timestamp with time zone)')
    expect(f.prosrc).not.toMatch(/\bexecute\b/i)
    expect(f.prosrc).toContain('public._prisma_migrations')
    expect(f.prosrc).not.toMatch(/\blogs\b/)
    expect([f.rolsuper, f.rolcreaterole, f.rolcreatedb, f.rolreplication, f.rolbypassrls]).toEqual([false, false, false, false, false])
  })

  it('4. EXECUTE is held by the owner and the runtime ONLY: never PUBLIC, no unrelated role, not the reviewer role', async () => {
    const { rows } = await admin.query(`
      SELECT CASE a.grantee WHEN 0 THEN 'PUBLIC' ELSE pg_get_userbyid(a.grantee) END AS grantee, a.privilege_type
        FROM pg_proc p, aclexplode(coalesce(p.proacl, acldefault('f', p.proowner))) a
       WHERE p.oid = '${FN}'::regprocedure ORDER BY 1`)
    expect(rows).toEqual([
      { grantee: 'sails_migrator', privilege_type: 'EXECUTE' },
      { grantee: 'sails_runtime', privilege_type: 'EXECUTE' },
    ])
    const { rows: [e] } = await admin.query(`SELECT has_function_privilege('sails_r7_other', '${FN}'::regprocedure, 'EXECUTE') AS other,
        has_function_privilege('sails_capacity_reviewer', '${FN}'::regprocedure, 'EXECUTE') AS reviewer,
        has_function_privilege('sails_runtime', '${FN}'::regprocedure, 'EXECUTE') AS runtime`)
    expect(e).toEqual({ other: false, reviewer: false, runtime: true })
    await expect(other.query(`SELECT * FROM ${FN}`)).rejects.toMatchObject({ code: '42501' })
  })

  it('5. the runtime cannot replace, alter or shadow the function (no CREATE, not the owner, caller search_path is ignored)', async () => {
    await expect(runtime.query(`CREATE OR REPLACE FUNCTION ${FN.replace('()', '')}() RETURNS TABLE (migration_name varchar, checksum varchar, finished_at timestamptz, rolled_back_at timestamptz) LANGUAGE sql AS $$ SELECT 'x'::varchar, 'x'::varchar, now(), NULL::timestamptz $$`)).rejects.toMatchObject({ code: '42501' })
    await expect(runtime.query(`ALTER FUNCTION ${FN} OWNER TO sails_runtime`)).rejects.toMatchObject({ code: '42501' })
    await expect(runtime.query(`ALTER FUNCTION ${FN} SET search_path = public`)).rejects.toMatchObject({ code: '42501' })
    await expect(runtime.query(`DROP FUNCTION ${FN}`)).rejects.toMatchObject({ code: '42501' })
    // The runtime cannot create the objects a search_path attack needs (no TEMP tables, no CREATE anywhere), and the caller's own search_path
    // changes nothing: the body is pinned to pg_catalog, pg_temp and a schema-qualified table.
    await expect(runtime.query('CREATE TEMP TABLE _prisma_migrations (migration_name varchar)')).rejects.toMatchObject({ code: '42501' })
    await runtime.query('SET search_path = pg_temp, public')
    const hostile = await runtime.query(`SELECT count(*)::int AS n FROM ${FN}`)
    await runtime.query('RESET search_path')
    const { rows: [{ n }] } = await admin.query('SELECT count(*)::int AS n FROM _prisma_migrations')
    expect(hostile.rows[0].n).toBe(n)
  })

  it('6. the production boot check passes on the intended state and is silent about the reader', async () => {
    expect(await privileges.inspectRuntimePrivileges()).toEqual([])
  })

  it('7. the boot check reports EVERY way the reader can lose its safety (and a direct privilege on the table)', async () => {
    const findings = () => privileges.inspectRuntimePrivileges()
    const restoreAcl = [`REVOKE ALL ON FUNCTION ${FN} FROM PUBLIC`, `GRANT EXECUTE ON FUNCTION ${FN} TO sails_runtime`]

    await mutated([`GRANT EXECUTE ON FUNCTION ${FN} TO PUBLIC`], restoreAcl, async () => {
      expect((await findings()).join('\n')).toMatch(/executable by PUBLIC/)
    })
    await mutated([`ALTER FUNCTION ${FN} OWNER TO ${new URL(pg.getUrl()).username}`], [`ALTER FUNCTION ${FN} OWNER TO sails_migrator`, ...restoreAcl], async () => {
      const refusal = (await findings()).join('\n')
      expect(refusal).toMatch(/owned by a role with an elevated attribute/)
      // A superuser owner is what a deploy outside the documented path produces: the refusal must name the fix, not leave a mystery.
      expect(refusal).toContain('ALTER FUNCTION public.sails_migration_state() OWNER TO sails_migrator')
      expect(refusal).toContain('scripts/db/bootstrap-roles.js')
    })
    // An owner with NO elevated attribute that is not the owner of schema public (a managed-database master that inherits superuser rights by membership looks exactly like this):
    // the attribute check cannot see it, the schema-owner check does.
    await mutated([`ALTER FUNCTION ${FN} OWNER TO sails_r7_other`], [`ALTER FUNCTION ${FN} OWNER TO sails_migrator`, ...restoreAcl], async () => {
      const refusal = (await findings()).join('\n')
      expect(refusal).toMatch(/owned by a role that does not own schema public/)
      expect(refusal).toContain('OWNER TO sails_migrator')
    })
    // H1 (GK-1): the body runs with the owner's rights. Same signature, same result type, another SELECT, and every attribute check above still passes.
    const swapped = (body: string) => [
      `DROP FUNCTION ${FN}`,
      `CREATE FUNCTION ${FN.replace('()', '')}() RETURNS TABLE (migration_name varchar, checksum varchar, finished_at timestamptz, rolled_back_at timestamptz) LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$ ${body} $$`,
      `ALTER FUNCTION ${FN} OWNER TO sails_migrator`, ...restoreAcl,
    ]
    const originalBody = [
      `DROP FUNCTION ${FN}`,
      `CREATE FUNCTION ${FN.replace('()', '')}() RETURNS TABLE (migration_name varchar, checksum varchar, finished_at timestamptz, rolled_back_at timestamptz) LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$ SELECT m.migration_name, m.checksum, m.finished_at, m.rolled_back_at FROM public._prisma_migrations m $$`,
      `ALTER FUNCTION ${FN} OWNER TO sails_migrator`, ...restoreAcl,
    ]
    await mutated(swapped('SELECT m.checksum, m.migration_name, m.finished_at, m.rolled_back_at FROM public._prisma_migrations m'), originalBody, async () => {
      expect((await findings()).join('\n')).toMatch(/body is not exactly the reviewed SELECT/)
    })
    await mutated([
      'CREATE TABLE public.r7_fake_state (migration_name varchar, checksum varchar, finished_at timestamptz, rolled_back_at timestamptz)',
      ...swapped('SELECT m.migration_name, m.checksum, m.finished_at, m.rolled_back_at FROM public.r7_fake_state m'),
    ], [...originalBody, 'DROP TABLE public.r7_fake_state'], async () => {
      expect((await findings()).join('\n')).toMatch(/body is not exactly the reviewed SELECT/)
    })
    await mutated(swapped('SELECT m.migration_name, m.checksum, m.finished_at, m.rolled_back_at FROM public._prisma_migrations m WHERE true'), originalBody, async () => {
      expect((await findings()).join('\n')).toMatch(/body is not exactly the reviewed SELECT/)
    })
    await mutated([`ALTER FUNCTION ${FN} RESET search_path`], [`ALTER FUNCTION ${FN} SET search_path = pg_catalog, pg_temp`], async () => {
      expect((await findings()).join('\n')).toMatch(/without the fixed search_path/)
    })
    await mutated([`ALTER FUNCTION ${FN} SET search_path = public, pg_catalog`], [`ALTER FUNCTION ${FN} SET search_path = pg_catalog, pg_temp`], async () => {
      expect((await findings()).join('\n')).toMatch(/without the fixed search_path/)
    })
    await mutated([`ALTER FUNCTION ${FN} SECURITY INVOKER`], [`ALTER FUNCTION ${FN} SECURITY DEFINER`], async () => {
      expect((await findings()).join('\n')).toMatch(/without SECURITY DEFINER/)
    })
    await mutated([`ALTER FUNCTION ${FN} VOLATILE`], [`ALTER FUNCTION ${FN} STABLE`], async () => {
      expect((await findings()).join('\n')).toMatch(/not STABLE/)
    })
    await mutated([`REVOKE EXECUTE ON FUNCTION ${FN} FROM sails_runtime`], restoreAcl, async () => {
      expect((await findings()).join('\n')).toMatch(/cannot EXECUTE/)
    })
    // A fifth field (here `logs`, which can carry SQL error text) changes the exact result type.
    await mutated([
      `DROP FUNCTION ${FN}`,
      `CREATE FUNCTION ${FN.replace('()', '')}() RETURNS TABLE (migration_name varchar, checksum varchar, finished_at timestamptz, rolled_back_at timestamptz, logs text) LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$ SELECT m.migration_name, m.checksum, m.finished_at, m.rolled_back_at, m.logs FROM public._prisma_migrations m $$`,
      `REVOKE ALL ON FUNCTION ${FN} FROM PUBLIC`, `GRANT EXECUTE ON FUNCTION ${FN} TO sails_runtime`,
    ], [
      `DROP FUNCTION IF EXISTS ${FN}`,
      `CREATE FUNCTION ${FN.replace('()', '')}() RETURNS TABLE (migration_name varchar, checksum varchar, finished_at timestamptz, rolled_back_at timestamptz) LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$ SELECT m.migration_name, m.checksum, m.finished_at, m.rolled_back_at FROM public._prisma_migrations m $$`,
      `ALTER FUNCTION ${FN} OWNER TO sails_migrator`,
      ...restoreAcl,
    ], async () => {
      expect((await findings()).join('\n')).toMatch(/not exactly the four gate fields/)
    })
    // A direct privilege on the bookkeeping table is "beyond class" (the table has none): the original problem, still refused.
    await mutated(['GRANT SELECT ON public._prisma_migrations TO sails_runtime'], ['REVOKE ALL ON public._prisma_migrations FROM sails_runtime'], async () => {
      expect((await findings()).join('\n')).toMatch(/SELECT on _prisma_migrations beyond its privilege class/)
    })
    // No function at all: the gate cannot work, and the boot says so.
    await mutated([`DROP FUNCTION ${FN}`], [
      `CREATE FUNCTION ${FN.replace('()', '')}() RETURNS TABLE (migration_name varchar, checksum varchar, finished_at timestamptz, rolled_back_at timestamptz) LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$ SELECT m.migration_name, m.checksum, m.finished_at, m.rolled_back_at FROM public._prisma_migrations m $$`,
      `ALTER FUNCTION ${FN} OWNER TO sails_migrator`,
      ...restoreAcl,
    ], async () => {
      expect((await findings()).join('\n')).toMatch(/has no migration-state reader/)
    })
    expect(await findings()).toEqual([])
  })

  it('9. the migration itself revokes PUBLIC (the window between the migration and the grant step is closed by the migration, not only by the grant script)', () => {
    const sql = readFileSync(join(ROOT, 'prisma', 'migrations', '20261129120000_migration_state_reader', 'migration.sql'), 'utf8')
    expect(sql).toMatch(/^REVOKE ALL ON FUNCTION public\.sails_migration_state\(\) FROM PUBLIC;$/m)
    expect(sql).not.toMatch(/^GRANT /m) // the runtime role may not exist yet: its EXECUTE lives in scripts/db/runtime-grants.sql
  })

  it('11. the migration replays as raw SQL on a database WITHOUT Prisma bookkeeping (the compatibility probe and several tests do exactly that)', async () => {
    const rawDb = `${dbName}_raw`
    await adminBase.query(`CREATE DATABASE ${rawDb}`)
    const raw = new Client({ connectionString: withUser(pg.getUrl(), null, null, rawDb) })
    await raw.connect()
    try {
      const sql = readFileSync(join(ROOT, 'prisma', 'migrations', '20261129120000_migration_state_reader', 'migration.sql'), 'utf8')
      await raw.query(sql) // no public._prisma_migrations here: the body is checked at call time, not at creation
      const { rows } = await raw.query(`SELECT prosecdef, provolatile FROM pg_proc WHERE proname = 'sails_migration_state'`)
      expect(rows).toEqual([{ prosecdef: true, provolatile: 's' }])
      await expect(raw.query(`SELECT * FROM ${FN}`)).rejects.toMatchObject({ code: '42P01' }) // the table is absent: it fails when CALLED, never silently
      expect((await raw.query('SHOW check_function_bodies')).rows[0].check_function_bodies).toBe('on') // and the setting does not leak out of the migration
    } finally {
      await raw.end()
      await adminBase.query(`DROP DATABASE IF EXISTS ${rawDb} WITH (FORCE)`)
    }
  })

  it('10. the boot check compares the live body with the migration: the constant in runtime-privileges.ts IS the body in the migration file', () => {
    const sql = readFileSync(join(ROOT, 'prisma', 'migrations', '20261129120000_migration_state_reader', 'migration.sql'), 'utf8')
    const body = /AS \$\$([\s\S]*?)\$\$;/.exec(sql)?.[1] ?? ''
    expect(body.replace(/\s+/g, ' ').trim()).toBe(privileges.MIGRATION_STATE_BODY)
  })

  it('8. the grant script is idempotent for the reader: running it again changes neither the ACL nor the owner', async () => {
    const acl = async () => (await admin.query(`SELECT proacl::text AS acl, pg_get_userbyid(proowner) AS owner FROM pg_proc WHERE oid = '${FN}'::regprocedure`)).rows[0]
    const before = await acl()
    execFileSync('npx', ['prisma', 'db', 'execute', '--file', 'scripts/db/runtime-grants.sql'], {
      cwd: ROOT, env: { ...process.env, MIGRATION_DATABASE_URL: migratorUrl, DATABASE_URL: migratorUrl }, encoding: 'utf8', stdio: 'pipe', shell: process.platform === 'win32',
    })
    expect(await acl()).toEqual(before)
  })
})

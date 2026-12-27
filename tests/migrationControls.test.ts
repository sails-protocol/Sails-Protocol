// Migration controls: scripts/migration-lint.js (classification, immutability, annotation) and
// scripts/migration-compat-probe.js (previous server version vs the schema the new migrations produce).
// The probe's database test needs a throwaway PostgreSQL: set COMPAT_PROBE_DATABASE_URL (CI does); otherwise it is skipped.
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
// eslint-disable-next-line @typescript-eslint/no-var-requires
const lintLib = require('../scripts/migration-lint.js')
// eslint-disable-next-line @typescript-eslint/no-var-requires
const probeLib = require('../scripts/migration-compat-probe.js')

const { classify, main: lintMain } = lintLib

describe('migration lint: classification', () => {
  const kind = (sql: string) => classify(sql).klass
  it('treats pure expansion as additive', () => {
    expect(kind('CREATE TABLE "a" ("id" TEXT NOT NULL, "n" DECIMAL(10,2) NOT NULL, CONSTRAINT "a_pkey" PRIMARY KEY ("id"));\nCREATE UNIQUE INDEX "a_n_key" ON "a"("n");')).toBe('additive')
    expect(kind('ALTER TABLE "a" ADD COLUMN "x" TEXT;\nALTER TABLE "a" ADD COLUMN "y" INTEGER NOT NULL DEFAULT 0;\nALTER TYPE "S" ADD VALUE \'NEW\';\nCREATE INDEX "i" ON "a"("x");')).toBe('additive')
  })
  it('flags destructive statements', () => {
    for (const sql of ['DROP TABLE "a";', 'ALTER TABLE "a" DROP COLUMN "x";', 'TRUNCATE "a";', 'DELETE FROM "a";', 'DROP TYPE "S";']) expect(kind(sql)).toBe('destructive')
  })
  it('flags potentially destructive statements', () => {
    for (const sql of [
      'DROP INDEX "i";', 'ALTER TABLE "a" ALTER COLUMN "x" TYPE json;', 'ALTER TABLE "a" ALTER COLUMN "x" SET NOT NULL;',
      'ALTER TABLE "a" RENAME COLUMN "x" TO "y";', 'ALTER TABLE "a" ADD COLUMN "x" TEXT NOT NULL;', 'UPDATE "a" SET "x" = 1;',
      'CREATE UNIQUE INDEX "i" ON "old_table"("x");', 'ALTER TABLE "old_table" ADD CONSTRAINT "f" FOREIGN KEY ("x") REFERENCES "b"("id");',
    ]) expect(kind(sql)).toBe('potentially-destructive')
  })
  it('does not flag a unique index or foreign key on a table created by the same migration', () => {
    expect(kind('CREATE TABLE "n" ("id" TEXT NOT NULL);\nCREATE UNIQUE INDEX "n_k" ON "n"("id");\nALTER TABLE "n" ADD CONSTRAINT "f" FOREIGN KEY ("id") REFERENCES "b"("id");')).toBe('additive')
  })
  it('ignores comments, string literals and trigger-function bodies', () => {
    expect(kind('-- DROP TABLE "a";\n/* TRUNCATE x; */\nCREATE TABLE "a" ("note" TEXT DEFAULT \'DELETE FROM x\');')).toBe('additive')
    expect(kind('CREATE FUNCTION f() RETURNS trigger AS $$ BEGIN DELETE FROM "x"; RETURN NEW; END $$ LANGUAGE plpgsql;')).toBe('additive')
  })
})

const REFUSE = '-- previous-server: refuse: the previous server does not read the new shape'
const OK = '-- previous-server: ok: the previous server never touches the new column'

describe('migration lint: directory checks', () => {
  let dir: string
  let baselineFile: string
  const sha = (sql: string) => require('crypto').createHash('sha256').update(sql).digest('hex')
  const migration = (name: string, sql: string) => { mkdirSync(join(dir, 'migrations', name), { recursive: true }); writeFileSync(join(dir, 'migrations', name, 'migration.sql'), sql) }
  const run = (extra: string[] = []) => {
    const log: string[] = []; const error: string[] = []
    const code = lintMain(['--dir', join(dir, 'migrations'), '--baseline', baselineFile, ...extra], { log: (m: string) => log.push(m), error: (m: string) => error.push(m) })
    return { code, log, error }
  }
  beforeEach(() => { dir = mkdtempSync(join(tmpdir(), 'mig-lint-')); mkdirSync(join(dir, 'migrations')); baselineFile = join(dir, 'baseline.json') })
  afterEach(() => rmSync(dir, { recursive: true, force: true }))

  it('passes a clean tree, freezes it with --write-baseline, then catches an edit to a frozen migration', () => {
    migration('20260101000000_init', 'CREATE TABLE "a" ("id" TEXT NOT NULL);')
    expect(run(['--write-baseline']).code).toBe(0)
    expect(run().code).toBe(0)
    migration('20260101000000_init', 'CREATE TABLE "a" ("id" TEXT NOT NULL, "x" TEXT);')
    const r = run()
    expect(r.code).toBe(1)
    expect(r.error.join('\n')).toMatch(/was EDITED/)
  })
  it('refuses a new destructive migration without the annotation and accepts it with a reasoned one', () => {
    migration('20260101000000_init', 'CREATE TABLE "a" ("id" TEXT NOT NULL, "x" TEXT);')
    run(['--write-baseline'])
    migration('20260102000000_drop_x', 'ALTER TABLE "a" DROP COLUMN "x";')
    expect(run().code).toBe(1)
    migration('20260102000000_drop_x', `${REFUSE}\n-- migration-class: contract: x unused since release 1.4, expand step shipped in 1.3\nALTER TABLE "a" DROP COLUMN "x";\nCREATE TABLE "m" ("id" TEXT);`)
    expect(run().code).toBe(0)
    migration('20260102000000_drop_x', `${REFUSE}\n-- migration-class: contract: ok\nALTER TABLE "a" DROP COLUMN "x";\nCREATE TABLE "m" ("id" TEXT);`)
    expect(run().code).toBe(1)
  })
  it("a new migration, additive too, says once and with a reason whether the previous server can work on it", () => {
    migration('20260101000000_init', 'CREATE TABLE "a" ("id" TEXT NOT NULL);')
    run(['--write-baseline'])
    const answer = (sql: string) => {
      migration('20260102000000_more', sql)
      const r = run(['--json'])
      return r.code === 0 ? JSON.parse(r.log.join('')).rows[1].previousServer : r.error.concat(JSON.parse(r.log.join('')).violations).join('\n')
    }
    const add = 'ALTER TABLE "a" ADD COLUMN "y" TEXT;'
    const missing = /needs exactly one line "-- previous-server/
    expect(answer(`${REFUSE}\nCREATE TABLE "m" ("id" TEXT);`)).toBe('refuse')
    expect(answer(`${add}\n${OK}`)).toBe('ok')
    for (const sql of [
      add, `${REFUSE}\n${OK}\n${add}`, `-- previous-server: ok: short\n${add}`, `-- previous-server: maybe: the previous server may work on it\n${add}`,
      `/* ${OK} */\n${add}`, `${add}\nSELECT '\n${OK}\n';`, `CREATE FUNCTION f() RETURNS int AS $$\n${OK}\nSELECT 1 $$ LANGUAGE sql;`, `DO $$\n${OK}\nBEGIN END $$;`,
    ]) expect(answer(sql)).toMatch(missing)
  })
  it("a refuse migration leaves a table in public, and one that removes a table is refuse", () => {
    migration('20260101000000_init', 'CREATE TABLE "a" ("id" TEXT NOT NULL);')
    run(['--write-baseline'])
    const errors = (sql: string) => { migration('20260102000000_more', `-- migration-class: contract: reviewed for this test, nothing uses it\n${sql}`); return run().error.join('\n') }
    const T = 'CREATE TABLE "m" ("id" TEXT NOT NULL);'
    for (const sql of [T, 'CREATE TABLE public.m (id text);', 'create table "public"."m"("id" text);', `DROP TABLE "a";\n${T}`]) expect(errors(`${REFUSE}\n${sql}`)).toBe('')
    for (const sql of [
      'ALTER TABLE "a" ADD COLUMN "y" TEXT;', 'CREATE TEMP TABLE m (id text);', 'CREATE TABLE IF NOT EXISTS m (id text);', 'CREATE TABLE sails_meta.m (id text);',
      `SELECT '${T}';`, `-- ${T}`, `CREATE FUNCTION f() RETURNS void AS $$ ${T} $$ LANGUAGE sql;`, `DO $$ BEGIN ${T} END $$;`, `DO $$ BEGIN PERFORM 1; ${T} END $$;`,
      `${T}\nDROP TABLE "m";`, `${T}\nALTER TABLE m SET SCHEMA other;`, `${T}\nALTER TABLE "m" RENAME TO "n";`, `${T}\nDROP SCHEMA public CASCADE;`, `${T}\nDO $$ BEGIN DROP TABLE m; END $$;`, 'DROP TABLE "a";',
    ]) expect(errors(`${REFUSE}\n${sql}`)).toMatch(/also needs a plain CREATE TABLE/)
    for (const sql of ['DROP TABLE "a";', `DROP TABLE "a";\n${T}`, 'ALTER TABLE "a" SET SCHEMA other;', 'ALTER TABLE "a" RENAME TO "b";', 'DROP SCHEMA other CASCADE;', 'DO $$ BEGIN DROP TABLE a; END $$;']) expect(errors(`${OK}\n${sql}`)).toMatch(/removes, renames or moves a table/)
    expect(errors(`${OK}\n${T}`)).toBe('')
    expect(errors(`${OK}\nALTER TABLE "a" RENAME COLUMN "id" TO "key";`)).toBe('')
  })
  it("a migration in the published record needs no line, only its exact bytes", () => {
    migration('20260101000000_init', 'CREATE TABLE "a" ("id" TEXT NOT NULL);')
    run(['--write-baseline'])
    const sql = 'CREATE TABLE "b" ("id" TEXT NOT NULL);'
    const published = join(dir, 'published.json')
    writeFileSync(published, JSON.stringify({ schema: 1, migrations: { '20260102000000_b': { sha256: sha(sql), previousServer: 'refuse', reason: 'x' } } }))
    migration('20260102000000_b', sql)
    expect(run(['--published', published]).code).toBe(0)
    migration('20260102000000_b', `${sql}\n`)
    expect(run(['--published', published]).error.join('\n')).toMatch(/was EDITED/)
    expect(run(['--published', join(dir, 'none.json')]).code).toBe(2)
  })
  it("freezing keeps the answer about the previous server, from the SQL and from the published record", () => {
    const sql = 'CREATE TABLE "c" ("id" TEXT NOT NULL);'
    const published = join(dir, 'published.json')
    writeFileSync(published, JSON.stringify({ schema: 1, migrations: { '20260103000000_c': { sha256: sha(sql), previousServer: 'refuse', reason: 'x' } } }))
    migration('20260101000000_a', `${OK}\nCREATE TABLE "a" ("id" TEXT NOT NULL);`)
    migration('20260102000000_b', `${REFUSE}\nCREATE TABLE "b" ("id" TEXT NOT NULL);`)
    migration('20260103000000_c', sql)
    const rows = () => JSON.parse(run(['--json', '--published', published]).log.join('')).rows.map((r: { baseline: boolean; previousServer?: string }) => [r.baseline, r.previousServer])
    for (let freeze = 0; freeze < 2; freeze++) {
      expect(run(['--write-baseline', '--published', published]).code).toBe(0)
      expect(rows()).toEqual([[true, 'ok'], [true, 'refuse'], [true, 'refuse']])
    }
  })
  it('refuses a removed baseline migration, a bad directory name and a missing migration.sql', () => {
    migration('20260101000000_init', 'CREATE TABLE "a" ("id" TEXT NOT NULL);')
    run(['--write-baseline'])
    rmSync(join(dir, 'migrations', '20260101000000_init'), { recursive: true })
    expect(run().error.join('\n')).toMatch(/directory is gone/)
    mkdirSync(join(dir, 'migrations', 'not_a_timestamp'))
    mkdirSync(join(dir, 'migrations', '20260103000000_empty'))
    const r = run()
    expect(r.code).toBe(1)
    expect(r.error.join('\n')).toMatch(/not <14-digit timestamp>/)
    expect(r.error.join('\n')).toMatch(/migration.sql is missing/)
  })
  it('exits 2 when the baseline cannot be read', () => {
    expect(run().code).toBe(2)
  })
})

describe('migration lint: the repository itself', () => {
  it('the committed migrations match their frozen baseline', () => {
    const out = { log: () => undefined, error: jest.fn() }
    expect(lintMain([], out)).toBe(0)
    expect(out.error).not.toHaveBeenCalled()
  })
})

describe('compat probe: rules', () => {
  const col = (type: string, notNull: boolean, hasDefault = false) => ({ type, notNull, hasDefault })
  const snap = (columns: Record<string, ReturnType<typeof col>>, enums: string[] = []) => ({ columns, enums: new Set(enums) })
  const base = snap({ 'a.id': col('text', true), 'a.x': col('text', false) }, ['S:OPEN'])
  it('accepts expansion: new table, new nullable or defaulted column, new enum value', () => {
    expect(probeLib.diff(base, snap({ 'a.id': col('text', true), 'a.x': col('text', false), 'a.y': col('text', false), 'a.z': col('int4', true, true), 'b.id': col('text', true) }, ['S:OPEN', 'S:NEW']))).toEqual([])
  })
  it('rejects removed column, type change, new NOT NULL, new required column and removed enum value', () => {
    const problems = probeLib.diff(base, snap({ 'a.id': col('int4', true), 'a.x': col('text', true), 'a.req': col('text', true) }, []))
    expect(problems.join('\n')).toMatch(/a\.id: type text -> int4/)
    expect(problems.join('\n')).toMatch(/a\.x: became NOT NULL/)
    expect(problems.join('\n')).toMatch(/a\.req: new NOT NULL column without DEFAULT/)
    expect(problems.join('\n')).toMatch(/enum S:OPEN: value removed/)
    expect(probeLib.diff(base, snap({ 'a.id': col('text', true) }, ['S:OPEN'])).join('\n')).toMatch(/a\.x: removed/)
  })
})

const url = process.env.COMPAT_PROBE_DATABASE_URL
;(url ? describe : describe.skip)('compat probe: against a throwaway PostgreSQL', () => {
  jest.setTimeout(30000) // CREATE DATABASE on a cold server is slow
  let dir: string
  const migration = (name: string, sql: string) => { mkdirSync(join(dir, name), { recursive: true }); writeFileSync(join(dir, name, 'migration.sql'), sql) }
  const run = async (names: string[]) => {
    const baselineFile = join(dir, 'baseline.json')
    writeFileSync(baselineFile, JSON.stringify({ schema: 1, migrations: Object.fromEntries(names.map(n => [n, { class: 'additive', sha256: '' }])) }))
    const errors: string[] = []
    const code = await probeLib.main(['--dir', dir, '--baseline', baselineFile], { DATABASE_URL: url }, { log: () => undefined, error: (m: string) => errors.push(m) })
    return { code, errors }
  }
  beforeEach(() => { dir = mkdtempSync(join(tmpdir(), 'mig-probe-')); migration('20260101000000_init', 'CREATE TABLE "a" ("id" TEXT NOT NULL, "x" TEXT);') })
  afterEach(() => rmSync(dir, { recursive: true, force: true }))

  it('accepts an additive new migration', async () => {
    migration('20260102000000_more', 'ALTER TABLE "a" ADD COLUMN "y" TEXT;\nCREATE TABLE "b" ("id" TEXT NOT NULL);')
    expect((await run(['20260101000000_init'])).code).toBe(0)
  })
  it('rejects a new migration that drops a column the previous version uses', async () => {
    migration('20260102000000_drop', 'ALTER TABLE "a" DROP COLUMN "x";')
    const r = await run(['20260101000000_init'])
    expect(r.code).toBe(1)
    expect(r.errors.join('\n')).toMatch(/a\.x: removed/)
  })
  it('rejects a new required column without DEFAULT on an existing table', async () => {
    migration('20260102000000_req', 'ALTER TABLE "a" ADD COLUMN "must" TEXT NOT NULL DEFAULT \'\';\nALTER TABLE "a" ALTER COLUMN "must" DROP DEFAULT;')
    expect((await run(['20260101000000_init'])).code).toBe(1)
  })
  it('exits 2 when the baseline file is missing', async () => {
    const errors: string[] = []
    const code = await probeLib.main(['--dir', dir, '--baseline', join(dir, 'missing.json')], { DATABASE_URL: url }, { log: () => undefined, error: (m: string) => errors.push(m) })
    expect(code).toBe(2)
  })
})

// DEP-022 (CTO 31 amendments 04/05), work A: hardening of scripts/migration-lint.js and scripts/migration-compat-probe.js.
//   A-C1  the two FALSE NEGATIVES for future migrations: an apostrophe inside a `--` comment, and statements inside a DO block
//         (plus data statements inside a CTE and an aliased UPDATE, found while classifying the 25 migrations);
//   Q3    the reviewed extension: history is reconciled without touching SQL; the one historical duplicate timestamp is tolerated only for the
//         identified pair bound to names AND hashes; any other collision, including against a historical timestamp, is a violation;
//   A-C2  the compat probe still tests EVERY migration the extension reconciles (the baseline only lifts the lint annotation).
// Mutant of the old behaviour: `legacyClassify` below is the previous scanner (strings were stripped BEFORE comments, dollar bodies always blanked);
// the tests prove the new inputs are invisible to it, so a regression to that order would fail this suite.
import { mkdtempSync, mkdirSync, rmSync, writeFileSync, readFileSync } from 'fs'
import { createHash } from 'crypto'
import { tmpdir } from 'os'
import { join } from 'path'
// eslint-disable-next-line @typescript-eslint/no-var-requires
const lintLib = require('../scripts/migration-lint.js')
// eslint-disable-next-line @typescript-eslint/no-var-requires
const probeLib = require('../scripts/migration-compat-probe.js')

const { classify, main: lintMain } = lintLib
const kind = (sql: string) => classify(sql).klass
const sha = (s: string) => createHash('sha256').update(s).digest('hex')

// The OLD scanner order (the mutant): dollar bodies blanked, then strings, then comments.
function legacyStripNoise(sql: string): string {
  return sql
    .replace(/\$([A-Za-z_]*)\$[\s\S]*?\$\1\$/g, "''")
    .replace(/'(?:[^']|'')*'/g, "''")
    .replace(/\/\*[\s\S]*?\*\//g, ' ')
    .replace(/--[^\n]*/g, ' ')
}
const legacyHasDropTable = (sql: string) => /\bDROP\s+TABLE\b/i.test(legacyStripNoise(sql))
const legacyHasDelete = (sql: string) => /\bDELETE\s+FROM\b/i.test(legacyStripNoise(sql))

describe("A-C1: comments are tokenized independently of strings", () => {
  // The lone apostrophe of the comment pairs with the one in the later string literal, so the OLD scanner swallowed the DROP TABLE between them.
  const apostrophe = "-- the trade's own intent\nDROP TABLE x;\nSELECT 'a';"
  it("sees a DROP TABLE that follows an apostrophe inside a comment", () => {
    expect(kind(apostrophe)).toBe('destructive')
    expect(kind("CREATE TABLE y (id TEXT); -- it's fine\nDROP COLUMN_NOT_A_THING;\nALTER TABLE y DROP COLUMN id;")).toBe('destructive')
  })
  it("MUTANT: the previous scanner order does not see it (so reverting the order fails this suite)", () => {
    expect(legacyHasDropTable(apostrophe)).toBe(false)
  })
  it("still ignores keywords that are really inside comments or strings", () => {
    expect(kind("-- DROP TABLE a;\n/* TRUNCATE b; */\nSELECT '-- DROP TABLE c;' AS note;")).toBe('additive')
    expect(kind('/* nested /* DROP TABLE a; */ still comment DROP TABLE b; */ SELECT 1;')).toBe('additive')
  })
  it("does not treat -- inside a string as a comment that hides what follows", () => {
    expect(kind("SELECT '--'; DROP TABLE x;")).toBe('destructive')
  })
  it("keeps quoted identifiers with apostrophes or dashes intact", () => {
    expect(kind('ALTER TABLE "it\'s--odd" DROP COLUMN "x";')).toBe('destructive')
  })
})

describe("A-C1: DO blocks run at migration time", () => {
  const doDelete = 'DO $$ BEGIN DELETE FROM x; END $$;'
  it("classifies the statements inside a DO block", () => {
    expect(kind(doDelete)).toBe('destructive')
    expect(kind('DO $cut$ BEGIN UPDATE "escrows" SET "a" = 1; END $cut$;')).toBe('potentially-destructive')
  })
  it("any DO block is at least potentially-destructive, even with no recognizable statement", () => {
    const r = classify('DO $roles$ BEGIN PERFORM 1; END $roles$;')
    expect(r.klass).toBe('potentially-destructive')
    expect(r.reasons.join(' ')).toMatch(/DO block/)
    expect(kind('DO LANGUAGE plpgsql $$ BEGIN PERFORM 1; END $$;')).toBe('potentially-destructive')
  })
  it("MUTANT: the previous scanner blanked the DO body, so the DELETE was invisible", () => {
    expect(legacyHasDelete(doDelete)).toBe(false)
  })
  it("function and trigger bodies stay text, not DDL", () => {
    expect(kind('CREATE FUNCTION f() RETURNS trigger AS $$ BEGIN DELETE FROM "x"; RETURN NEW; END $$ LANGUAGE plpgsql;')).toBe('additive')
  })
})

describe("classification details found while reviewing the 25 migrations", () => {
  it("sees a DELETE or UPDATE hidden inside a CTE and an UPDATE that carries an alias", () => {
    expect(kind('WITH m AS (SELECT id FROM t) DELETE FROM "t" c USING m WHERE c.id = m.id;')).toBe('destructive')
    expect(kind('UPDATE "event_projection_claims" c SET "eventId" = 1;')).toBe('potentially-destructive')
    expect(kind('WITH m AS (\n DELETE FROM "t" WHERE a = 1 RETURNING id\n) SELECT 1;')).toBe('destructive')
  })
  it("flags rows written into an existing table, not into one created by the same migration", () => {
    expect(kind('INSERT INTO "old_table" ("id") SELECT 1;')).toBe('potentially-destructive')
    expect(kind('CREATE TABLE "n" ("id" TEXT);\nINSERT INTO "n" ("id") VALUES (\'a\');')).toBe('additive')
  })
  it("a BEFORE TRUNCATE guard trigger is not a truncation", () => {
    expect(kind('CREATE TRIGGER g BEFORE TRUNCATE ON "t" FOR EACH STATEMENT EXECUTE FUNCTION refuse();')).toBe('additive')
    expect(kind('TRUNCATE "t";')).toBe('destructive')
  })
  it("a column merely called type is not a type change, a real type change still is", () => {
    expect(classify('ALTER TABLE "escrows" ALTER COLUMN "type" DROP DEFAULT;').reasons).not.toContain('ALTER COLUMN TYPE')
    expect(kind('ALTER TABLE "a" ALTER COLUMN "x" TYPE json;')).toBe('potentially-destructive')
    expect(kind('ALTER TABLE "a" ALTER COLUMN "x" SET DATA TYPE json;')).toBe('potentially-destructive')
  })
})

describe("Q3: the reviewed extension and the identified duplicate timestamp", () => {
  let dir: string
  let baselineFile: string
  let extensionFile: string
  const A = '20261031120000_dispute_auto_proposal_generation_outbox'
  const B = '20261031120000_intent_event_outbox'
  const sqlA = 'ALTER TABLE "disputes" ADD COLUMN "g" INTEGER NOT NULL DEFAULT 0;'
  const sqlB = 'ALTER TABLE "intent_events" ADD COLUMN "e" TEXT;'
  const migration = (name: string, sql: string) => { mkdirSync(join(dir, 'migrations', name), { recursive: true }); writeFileSync(join(dir, 'migrations', name, 'migration.sql'), sql) }
  const review = { class: 'additive', reason: 'Reviewed individually: a nullable or defaulted column, nothing existing is touched.' }
  const writeExtension = (over: Record<string, unknown> = {}) => writeFileSync(extensionFile, JSON.stringify({
    schema: 1,
    source: { main: 'b323fb2afea89082cb329ed3082ad8e4573126b2' },
    expectedCount: 2,
    sunset: 'Folded into the baseline at the next release freeze, then removed.',
    allowedDuplicateTimestamps: [{ timestamp: '20261031120000', migrations: { [A]: sha(sqlA), [B]: sha(sqlB) } }],
    migrations: { [A]: { class: 'additive', sha256: sha(sqlA), reviewed: review }, [B]: { class: 'additive', sha256: sha(sqlB), reviewed: review } },
    ...over,
  }))
  const run = (extra: string[] = []) => {
    const log: string[] = []; const error: string[] = []
    const code = lintMain(['--dir', join(dir, 'migrations'), '--baseline', baselineFile, '--extension', extensionFile, ...extra], { log: (m: string) => log.push(m), error: (m: string) => error.push(m) })
    return { code, log, error }
  }
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'mig-ext-')); mkdirSync(join(dir, 'migrations'))
    baselineFile = join(dir, 'baseline.json'); extensionFile = join(dir, 'extension.json')
    migration('20260101000000_init', 'CREATE TABLE "a" ("id" TEXT NOT NULL);')
    writeFileSync(baselineFile, JSON.stringify({ schema: 1, migrations: { '20260101000000_init': { class: 'additive', sha256: sha('CREATE TABLE "a" ("id" TEXT NOT NULL);') } } }))
    migration(A, sqlA); migration(B, sqlB); writeExtension()
  })
  afterEach(() => rmSync(dir, { recursive: true, force: true }))

  it("passes with the extension: the pair is tolerated and the reconciled migrations need no annotation", () => {
    const r = run()
    expect(r.error).toEqual([])
    expect(r.code).toBe(0)
    expect(r.log.join('\n')).toMatch(/2 reconciled by the extension/)
  })
  it("the same tree WITHOUT the extension fails on the duplicate timestamp", () => {
    rmSync(extensionFile)
    const r = lintMain(['--dir', join(dir, 'migrations'), '--baseline', baselineFile, '--extension', join(dir, 'none.json')], { log: () => undefined, error: () => undefined })
    expect(r).toBe(2) // an explicit --extension that does not exist is an error, never a silent pass
    const out: string[] = []
    expect(lintMain(['--dir', join(dir, 'migrations'), '--baseline', baselineFile], { log: () => undefined, error: (m: string) => out.push(m) })).toBe(1)
    expect(out.join('\n')).toMatch(/same timestamp as/)
  })
  it("a NEW migration that collides with the timestamp of a historical one is blocked, even with the extension", () => {
    migration('20261031120000_brand_new_thing', 'CREATE TABLE "z" ("id" TEXT);')
    const r = run()
    expect(r.code).toBe(1)
    expect(r.error.join('\n')).toMatch(/same timestamp as/)
  })
  it("a NEW migration that collides with a baseline (historical) timestamp is blocked", () => {
    migration('20260101000000_other', 'CREATE TABLE "q" ("id" TEXT);')
    const r = run()
    expect(r.code).toBe(1)
    expect(r.error.join('\n')).toMatch(/20260101000000_other: same timestamp as/)
  })
  it("the pair is tolerated only while BOTH hashes match the record: a changed member is EDITED and the pair is no longer tolerated", () => {
    migration(B, sqlB + '\n-- touched')
    const r = run()
    expect(r.code).toBe(1)
    expect(r.error.join('\n')).toMatch(/was EDITED/)
    expect(r.error.join('\n')).toMatch(/same timestamp as/)
  })
  it("an extension entry whose directory is absent is not enforced (the chain branch does not contain main migrations)", () => {
    rmSync(join(dir, 'migrations', A), { recursive: true }); rmSync(join(dir, 'migrations', B), { recursive: true })
    expect(run().code).toBe(0)
  })
  it("--verify-extension checks hashes, mechanical class, the 40-hex main SHA, the count and the individual review", () => {
    expect(run(['--verify-extension']).code).toBe(0)
    writeExtension({ source: { main: 'main' } })
    expect(run(['--verify-extension']).error.join('\n')).toMatch(/40-hex main SHA/)
    writeExtension({ expectedCount: 3 })
    expect(run(['--verify-extension']).error.join('\n')).toMatch(/expectedCount is 3/)
    writeExtension({ migrations: { [A]: { class: 'destructive', sha256: sha(sqlA), reviewed: review }, [B]: { class: 'additive', sha256: sha(sqlB) } } })
    const r = run(['--verify-extension'])
    expect(r.code).toBe(1)
    expect(r.error.join('\n')).toMatch(/recorded class destructive but this script computes additive/)
    expect(r.error.join('\n')).toMatch(/individual review/)
  })
  it("--verify-extension requires the sunset: the extension is temporary, never a permanent exception", () => {
    writeExtension({ sunset: undefined })
    expect(run(['--verify-extension']).error.join('\n')).toMatch(/extension\.sunset is required/)
    writeExtension({ sunset: 'forever' })
    expect(run(['--verify-extension']).code).toBe(1)
  })
  it("the NORMAL lint enforces the extension record too, not only --verify-extension (GK C1)", () => {
    const expectViolation = (over: Record<string, unknown>, pattern: RegExp) => {
      writeExtension(over)
      const r = run()
      expect(r.code).toBe(1)
      expect(r.error.join('\n')).toMatch(pattern)
    }
    expectViolation({ source: { main: 'main' } }, /extension: extension\.source\.main must be the exact 40-hex/)
    expectViolation({ sunset: undefined }, /extension: extension\.sunset is required/)
    expectViolation({ expectedCount: 3 }, /extension: extension lists 2 migrations, expectedCount is 3/)
    expectViolation({ migrations: { [A]: { class: 'additive', sha256: sha(sqlA) }, [B]: { class: 'additive', sha256: sha(sqlB), reviewed: review } } }, /individual review/)
    expectViolation({ migrations: { [A]: { class: 'additive', sha256: sha(sqlA), reviewed: review }, [B]: { class: 'additive', sha256: sha(sqlB), reviewed: review }, '20270101000000_sneaky': { class: 'additive', sha256: sha('x'), reviewed: review } } }, /expectedCount is 2/)
    expectViolation({ allowedDuplicateTimestamps: [{ timestamp: '20261031120000', migrations: { [A]: sha(sqlA), '20261031120000_ghost': sha('g') } }] }, /duplicate pair/)
  })
  it("the normal lint refuses an entry already folded into the baseline (a stale extension must be removed) and a recorded class that no longer matches", () => {
    writeExtension({ migrations: { '20260101000000_init': { class: 'additive', sha256: sha('CREATE TABLE "a" ("id" TEXT NOT NULL);'), reviewed: review } }, expectedCount: 1, allowedDuplicateTimestamps: [] })
    expect(run().error.join('\n')).toMatch(/already in the baseline/)
    writeExtension({ migrations: { [A]: { class: 'destructive', sha256: sha(sqlA), reviewed: review }, [B]: { class: 'additive', sha256: sha(sqlB), reviewed: review } } })
    const r = run()
    expect(r.code).toBe(1)
    expect(r.error.join('\n')).toMatch(/records class destructive but this script computes additive/)
  })
  it("the extension may only add: a name already in the baseline is refused", () => {
    writeExtension({ migrations: { '20260101000000_init': { class: 'additive', sha256: sha('CREATE TABLE "a" ("id" TEXT NOT NULL);'), reviewed: review } }, expectedCount: 1, allowedDuplicateTimestamps: [] })
    expect(run(['--verify-extension']).error.join('\n')).toMatch(/already in the baseline/)
  })
})

describe("the REAL extension file is pinned: any edit fails this suite and needs a new review (GK C1, CTO \"limited to the 25\"; 26th reviewed by GK-1 2026-12-05)", () => {
  const real = JSON.parse(readFileSync(join(__dirname, '..', 'scripts', 'migration-lint.extension-20261129.json'), 'utf8'))
  const NAMES = [
    '20260921120000_settlement_result_write_once', '20260921121000_event_projection_claims', '20260921122000_settlement_status_frozen_after_result',
    '20260922135634_signature_collection_finalization_attempts', '20261031110000_projection_claims_source_transition',
    '20261031120000_dispute_auto_proposal_generation_outbox', '20261031120000_intent_event_outbox', '20261101120000_dispute_outbox_fk_restrict',
    '20261102120000_dispute_ruling_finalization_baseline', '20261103120000_dispute_ruling_finalization_held_appealed',
    '20261110120000_escrow_pending_round_retirements', '20261111120000_offer_envelopes_write_once', '20261115120000_trade_admission_trade_intent',
    '20261116120000_fee_collection_evidence_seq', '20261120120000_commitment_pairs', '20261121120000_trade_accepted_envelope',
    '20261122120000_escrow_type_drop_default', '20261122121000_deployment_mode', '20261122122000_f4_escrow_commitment_binding',
    '20261122130000_offer_capacity', '20261122131000_offer_capacity_wire', '20261122132000_offer_capacity_release',
    '20261122133000_offer_capacity_block_unblock', '20261122134000_offer_capacity_closure', '20261128160000_fee_policy_signed_document',
    '20261205120000_escrow_client_key_addr_unique', '20261207120000_commitment_pairs_v2_tag',
  ]
  it("lists exactly the 27 migrations, count 27, bound to main fdd66eb8", () => {
    expect(Object.keys(real.migrations).sort()).toEqual([...NAMES].sort())
    expect(real.expectedCount).toBe(27)
    expect(real.source.main).toBe('fdd66eb8987ef803808946b37e0a20b8e09eb075')
  })
  it("tolerates only the identified duplicate pair, bound to the entries of the extension", () => {
    expect(real.allowedDuplicateTimestamps).toHaveLength(1)
    const pair = real.allowedDuplicateTimestamps[0]
    expect(pair.timestamp).toBe('20261031120000')
    expect(Object.keys(pair.migrations).sort()).toEqual(['20261031120000_dispute_auto_proposal_generation_outbox', '20261031120000_intent_event_outbox'])
    for (const [name, hash] of Object.entries(pair.migrations)) expect(real.migrations[name].sha256).toBe(hash)
  })
  it("has an individual review on every entry and a sunset", () => {
    for (const [name, entry] of Object.entries<any>(real.migrations)) expect([name, typeof entry.reviewed.reason, entry.reviewed.reason.length >= 40]).toEqual([name, 'string', true])
    expect(real.sunset).toMatch(/release freeze/i)
  })
})

describe("A-C2: the compat probe tests every reconciled migration", () => {
  it("splitMigrations treats extension entries as NEW and only the baseline-only ones as shipped", () => {
    const names = ['a', 'b', 'c', 'd']
    const split = probeLib.splitMigrations(names, { migrations: { a: {}, b: {} } }, { migrations: { b: {}, c: {} } })
    expect(split.frozen).toEqual(['a'])
    expect(split.added).toEqual(['b', 'c', 'd'])
  })
  it("without an extension nothing changes: baseline = frozen, the rest = new", () => {
    const split = probeLib.splitMigrations(['a', 'b'], { migrations: { a: {} } })
    expect(split).toEqual({ frozen: ['a'], added: ['b'] })
  })
  it("the lint script and the probe read the same extension file name by default", () => {
    expect(readFileSync(join(__dirname, '..', 'scripts', 'migration-compat-probe.js'), 'utf8')).toContain('migration-lint.extension-20261129.json')
    expect(readFileSync(join(__dirname, '..', 'scripts', 'migration-lint.js'), 'utf8')).toContain('migration-lint.extension-20261129.json')
  })
})

/**
 * Migration 20261223200000 (offer capacity unblock freshness) against real PostgreSQL, in a scratch database migrated with
 * `prisma migrate deploy` up to the migration BEFORE it, holding a blocked Offer whose refund was already observed again:
 *   1. the raw SQL replayed on it: old evidence keeps NULL and never counts as recent; owners, permissions and roles are the same;
 *      an INSERT that does not know the column still works and is stamped;
 *   2. the unblock needs an OBSERVED_CONFIRMED row stored after the request, recent, and the last one stored for the escrow;
 *   3. the two pure checks at their exact limits;
 *   4. the evidence table refuses UPDATE, DELETE and TRUNCATE, even from its owner; the requester's login can only file a request.
 */
import { randomBytes, randomUUID } from 'crypto'
import { spawnSync } from 'child_process'
import { cpSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import path from 'path'
import { Client } from 'pg'
import { createPostgresIntegrationHarness } from './postgresTestHarness'
import { createCommitmentFixture } from './helpers/committedPairFixture'

const ROOT = path.join(__dirname, '..', '..')
const MIG_DIR = path.join(ROOT, 'prisma', 'migrations')
const MIG = '20261223200000_offer_capacity_unblock_freshness'
const fwd = (p: string) => p.replace(/\\/g, '/')
const K = (c: string) => c.repeat(64)
const T = (s: number) => new Date(Date.UTC(2026, 10, 20, 12, 0, s)).toISOString()

describe("offer capacity unblock: the refund is observed again after the request (real PostgreSQL)", () => {
  jest.setTimeout(300_000)
  const pg = createPostgresIntegrationHarness()
  const RUN = randomUUID().slice(0, 8)
  const NAME = `sails_fresh_${RUN}`
  const roles = { req: `fresh_req_${RUN}`, rev: `fresh_rev_${RUN}` }
  const savedUrl = process.env.DATABASE_URL
  const work = mkdtempSync(path.join(tmpdir(), 'sails-fresh-'))
  let admin: Client, db: Client, req: Client, rev: Client, prisma: any
  let url = '', old: Awaited<ReturnType<typeof blocked>>, oldRequest = ''

  function migrateBefore() {
    const dir = path.join(work, 'before')
    mkdirSync(path.join(dir, 'migrations'), { recursive: true })
    for (const e of readdirSync(MIG_DIR, { withFileTypes: true })) {
      if (e.isDirectory() && e.name >= MIG) continue
      cpSync(path.join(MIG_DIR, e.name), path.join(dir, 'migrations', e.name), { recursive: true })
    }
    const config = path.join(dir, 'prisma.config.mjs')
    writeFileSync(config, `export default ${JSON.stringify({ schema: fwd(path.join(ROOT, 'prisma', 'schema.prisma')), migrations: { path: fwd(path.join(dir, 'migrations')) }, datasource: { url } })}\n`)
    const r = spawnSync(process.execPath, [require.resolve('prisma/build/index.js'), 'migrate', 'deploy', '--config', config], { cwd: ROOT, encoding: 'utf8' })
    if (r.status !== 0) throw new Error(`migrate deploy before ${MIG} failed: ${r.stdout}${r.stderr}`)
  }

  /** A Gen-1 refund given back, invalidated (the Offer is blocked), then reconfirmed deep: only the freshness is missing. */
  async function blocked(seed: number) {
    const fx = await createCommitmentFixture(prisma, { seed })
    const c = await fx.committedPair()
    const esc = await fx.createTestEscrow({ type: 'MULTISIG', status: 'CREATED', multisigAddr: `tb1qfunded-${randomUUID()}`, txLockId: `lock-${seed}`, txLockVout: 0 }, { tradeId: c.tradeId, pairId: c.pairId })
    await db.query(`UPDATE escrows SET status='REFUNDED'::"EscrowStatus", "feePolicyVersionId"=(SELECT "feePolicyVersionId" FROM commitment_pairs WHERE id=$1) WHERE id=$2`, [c.pairId, esc.id])
    await db.query(`INSERT INTO escrow_funding_evidence (id,"escrowId",kind,"recordedAt") VALUES ($1,$2,'OBSERVED_CONFIRMED',$3)`, [randomUUID(), esc.id, T(1)])
    /** As the previous node version writes it: without "dbRecordedAt". Returns the row's id. */
    const ev = async (kind: string, at: string, h: number | null = 100, tip: number | null = 101) => {
      await db.query('SELECT pg_sleep(0.003)') // stamps are in milliseconds, and an equal one does not count
      const id = randomUUID()
      await db.query(`INSERT INTO escrow_release_evidence (id,"escrowId",kind,txid,"observedAtHeight","tipHeightAtObservation","recordedAt") VALUES ($1,$2,$3::"EscrowFundingEvidenceKind",'tx1',$4,$5,$6)`, [id, esc.id, kind, h, tip, at])
      return id
    }
    await ev('OBSERVED_CONFIRMED', T(2))
    expect((await db.query(`SELECT offer_capacity_try_release($1) AS r`, [c.anchorRef])).rows[0].r).toBe('RELEASED:L3_FINALIZED_SETTLEMENT')
    await ev('REORGED_INVALIDATED', T(3), null, null)
    await ev('OBSERVED_CONFIRMED', T(4))
    const open = async () => (await db.query(`SELECT id FROM offer_capacity_blocks WHERE "escrowId"=$1 AND "clearedAt" IS NULL`, [esc.id])).rows.map((r) => r.id as string)
    return { escrowId: esc.id as string, block: (await open())[0], ev, open }
  }
  const file = async (s: { block: string; escrowId: string }) => (await req.query(`SELECT offer_capacity_request_unblock($1,$2::jsonb,$3) AS id`, [s.block, JSON.stringify({ escrowId: s.escrowId }), K('a')])).rows[0].id as string
  const execute = (id: string) => rev.query(`SELECT offer_capacity_execute_unblock($1,$2,$3) AS r`, [id, K('b'), 'ab'.repeat(64)]).then((r) => r.rows[0].r as string, (e) => String(e.code))
  const code = (p: Promise<unknown>) => p.then(() => null, (e) => String(e.code))
  const evidence = async (escrowId: string) => (await db.query(`SELECT to_jsonb(x) AS r FROM escrow_release_evidence x WHERE "escrowId"=$1 ORDER BY id`, [escrowId])).rows.map((r) => r.r)
  /** Owner and permissions of every table and function of the schema, and every role with its memberships. */
  const authority = async () => ({
    objects: (await db.query(`SELECT 'T ' || c.relname AS name, pg_get_userbyid(c.relowner) AS owner, c.relacl::text AS acl FROM pg_class c WHERE c.relnamespace='public'::regnamespace AND c.relkind='r'
      UNION ALL SELECT 'F ' || p.oid::regprocedure::text, pg_get_userbyid(p.proowner), p.proacl::text FROM pg_proc p WHERE p.pronamespace='public'::regnamespace ORDER BY 1`)).rows as Array<{ name: string; acl: string | null }>,
    roles: (await db.query(`SELECT r.rolname, r.rolsuper, r.rolcanlogin, (SELECT array_agg(m.roleid::regrole::text ORDER BY 1) FROM pg_auth_members m WHERE m.member = r.oid) AS member_of FROM pg_roles r WHERE r.rolname LIKE 'sails\\_%' OR r.rolname LIKE '%${RUN}' ORDER BY 1`)).rows,
  })

  beforeAll(async () => {
    await pg.probe()
    if (!pg.isAvailable()) return
    const base = new URL(savedUrl as string), au = new URL(base.toString()); au.pathname = '/postgres'
    admin = new Client({ connectionString: au.toString() }); await admin.connect()
    await admin.query(`CREATE DATABASE ${NAME}`)
    base.pathname = '/' + NAME; url = base.toString()
    migrateBefore()
    db = new Client({ connectionString: url }); await db.connect()
    // both logins exactly as docs/DEPLOYMENT.md 6.3 describes them
    await db.query(`CREATE ROLE ${roles.req} LOGIN PASSWORD 'p'`)
    await db.query(`GRANT EXECUTE ON FUNCTION public.offer_capacity_request_unblock(text, jsonb, text) TO ${roles.req}`)
    await db.query(`CREATE ROLE ${roles.rev} LOGIN PASSWORD 'p' IN ROLE sails_capacity_reviewer`)
    ;[req, rev] = [roles.req, roles.rev].map((r) => { const u = new URL(url); u.username = r; u.password = 'p'; return new Client({ connectionString: u.toString() }) })
    await Promise.all([req.connect(), rev.connect()])
    process.env.DATABASE_URL = url
    jest.resetModules()
    ;({ prisma } = require('../../src/common/database'))
    old = await blocked(0x21)
    oldRequest = await file(old)
    await old.ev('OBSERVED_CONFIRMED', T(5)) // after the request, but stored before the migration
  }, 300_000)

  afterAll(async () => {
    process.env.DATABASE_URL = savedUrl
    if (prisma) await prisma.$disconnect()
    for (const c of [req, rev, db]) if (c) await c.end().catch(() => undefined)
    if (admin) {
      await admin.query(`DROP DATABASE IF EXISTS ${NAME} WITH (FORCE)`).catch(() => undefined)
      for (const r of Object.values(roles)) await admin.query(`DROP ROLE IF EXISTS ${r}`).catch(() => undefined)
      await admin.end()
    }
    rmSync(work, { recursive: true, force: true })
  })

  it("1. upgrade: old rows are unchanged with a NULL stamp and never count; authority is the same; an INSERT without the column is stamped and unblocks", async () => {
    pg.requirePostgres('upgrade')
    const [rows, before] = [await evidence(old.escrowId), await authority()]
    await db.query(readFileSync(path.join(MIG_DIR, MIG, 'migration.sql'), 'utf8'))
    expect(await evidence(old.escrowId)).toEqual(rows.map((r) => ({ ...r, dbRecordedAt: null })))
    const after = await authority()
    const NEW = ['F escrow_release_evidence_stamp()', 'F offer_capacity_observation_is_fresh(timestamp with time zone,timestamp with time zone,timestamp with time zone)', 'F offer_capacity_observation_is_latest(timestamp with time zone,timestamp with time zone[])']
    expect(after.objects.filter((o) => !NEW.includes(o.name))).toEqual(before.objects)
    expect(after.roles).toEqual(before.roles)
    const added = after.objects.filter((o) => NEW.includes(o.name))
    expect(added.map((o) => o.name)).toEqual(NEW)
    for (const o of added) expect(o.acl).not.toMatch(/[{,]=/) // nothing for PUBLIC
    expect(await execute(oldRequest)).toBe('E2520')
    expect(await old.open()).toEqual([old.block])
    await old.ev('OBSERVED_CONFIRMED', T(6))
    expect(await execute(oldRequest)).toBe('EXECUTED')
    expect(await old.open()).toEqual([])
  })

  it("2. the database sets the stamp whatever the client sends, and leaves recordedAt as sent", async () => {
    pg.requirePostgres('stamp')
    const id = randomUUID()
    const { rows: [r] } = await db.query(`INSERT INTO escrow_release_evidence (id,"escrowId",kind,"recordedAt","dbRecordedAt") VALUES ($1,$2,'OBSERVED_CONFIRMED','2099-01-01','2099-01-01Z')
      RETURNING "dbRecordedAt" <= clock_timestamp() AND "dbRecordedAt" > clock_timestamp() - interval '1 minute' AS now, "recordedAt" = '2099-01-01' AS sent`, [id, old.escrowId])
    expect(r).toEqual({ now: true, sent: true })
  })

  it("3. a RECONFIRMED row, however recent and deep, is refused; the next OBSERVED_CONFIRMED is accepted, in a session of any time zone", async () => {
    pg.requirePostgres('kind and time zone')
    const s = await blocked(0x22), id = await file(s)
    expect(await execute(id)).toBe('E2520') // the last row is a confirmed one, but stored before the request
    await s.ev('RECONFIRMED', T(5))
    expect(await execute(id)).toBe('E2520')
    await rev.query(`SET TIME ZONE 'Pacific/Kiritimati'`)
    try {
      expect(await execute(id)).toBe('E2520')
      await s.ev('OBSERVED_CONFIRMED', T(6))
      expect(await execute(id)).toBe('EXECUTED')
    } finally { await rev.query('RESET TIME ZONE') }
  })

  it("4. an invalidation stored later is not hidden by an earlier recordedAt of a node with a late clock", async () => {
    pg.requirePostgres('late clock')
    const s = await blocked(0x23)
    await s.ev('OBSERVED_CONFIRMED', T(9)) // the row the proof reads, stored before the request
    const id = await file(s)
    await s.ev('OBSERVED_CONFIRMED', T(7), 100, 100) // a later, shallow one does not lend it its stamp
    expect(await execute(id)).toBe('E2520')
    await s.ev('OBSERVED_CONFIRMED', T(10))
    await s.ev('REORGED_INVALIDATED', T(8), null, null)
    expect(await execute(id)).toBe('E2520')
    expect(await s.open()).toEqual([s.block])
  })

  it("5. a reviewer transaction opened before the observation still accepts it (the clock is read when it executes)", async () => {
    pg.requirePostgres('open transaction')
    const s = await blocked(0x24), id = await file(s)
    await rev.query('BEGIN')
    try {
      await rev.query('SELECT now()')
      await s.ev('OBSERVED_CONFIRMED', T(5))
      expect(await execute(id)).toBe('EXECUTED')
    } finally { await rev.query('COMMIT') }
    expect(await s.open()).toEqual([])
  })

  it("6. the pure checks at their limits: later than the request, not in the future, at most 15 minutes; the last stamp, never a tie", async () => {
    pg.requirePostgres('limits')
    const at = '2026-12-23T12:00:00.000Z', plus = (ms: number) => new Date(Date.parse(at) + ms).toISOString()
    const fresh = async (stamp: string | null, asked: string | null, now: string | null) => (await db.query(`SELECT offer_capacity_observation_is_fresh($1,$2,$3) AS r`, [stamp, asked, now])).rows[0].r
    const MIN15 = 900_000
    expect(await Promise.all([MIN15 - 1, MIN15, MIN15 + 1].map((ms) => fresh(at, plus(-1), plus(ms))))).toEqual([true, true, false])
    expect([await fresh(at, at, plus(5)), await fresh(plus(1), at, plus(5)), await fresh(at, plus(-1), at), await fresh(plus(1), at, at)]).toEqual([false, true, true, false])
    expect([await fresh(null, at, at), await fresh(at, null, at), await fresh(at, plus(-1), null)]).not.toContain(true)
    const latest = async (stamp: string | null, others: Array<string | null> | null) => (await db.query(`SELECT offer_capacity_observation_is_latest($1,$2::timestamptz[]) AS r`, [stamp, others])).rows[0].r
    expect([await latest(at, [plus(-1)]), await latest(at, [plus(-1), at]), await latest(at, [plus(1), null]), await latest(at, null), await latest(at, [null])]).toEqual([true, false, false, true, true])
    expect(await latest(null, null)).not.toBe(true)
  })

  it("7. evidence is append-only even for the owner of the table: UPDATE, DELETE and TRUNCATE are refused and nothing changes", async () => {
    pg.requirePostgres('append-only')
    const rows = await evidence(old.escrowId)
    expect(rows.length).toBeGreaterThan(0)
    for (const set of [`"dbRecordedAt"=clock_timestamp()`, `kind='OBSERVED_CONFIRMED'`, `"observedAtHeight"=1`]) expect(await code(db.query(`UPDATE escrow_release_evidence SET ${set} WHERE "escrowId"=$1`, [old.escrowId]))).toBe('23000')
    expect(await code(db.query(`DELETE FROM escrow_release_evidence WHERE "escrowId"=$1`, [old.escrowId]))).toBe('23000')
    for (const sql of ['TRUNCATE escrow_release_evidence', 'TRUNCATE escrow_release_evidence CASCADE']) expect(await code(db.query(sql))).toBe('23000')
    expect(await evidence(old.escrowId)).toEqual(rows)
  })

  it("8. the requester's own login files a request, and can neither read nor write evidence, nor execute", async () => {
    pg.requirePostgres('requester')
    const s = await blocked(0x25), id = await file(s)
    expect(id).toMatch(/^[0-9a-f-]{36}$/)
    expect(await code(req.query(`SELECT 1 FROM escrow_release_evidence`))).toBe('42501')
    expect(await code(req.query(`INSERT INTO escrow_release_evidence (id,"escrowId",kind) VALUES ($1,$2,'OBSERVED_CONFIRMED')`, [randomBytes(8).toString('hex'), s.escrowId]))).toBe('42501')
    expect(await code(req.query(`SELECT offer_capacity_execute_unblock($1,$2,$3)`, [id, K('b'), 'ab'.repeat(64)]))).toBe('42501')
  })
})

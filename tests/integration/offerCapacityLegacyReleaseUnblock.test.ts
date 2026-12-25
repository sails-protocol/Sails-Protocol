/**
 * Offer capacity given back by the release rule BEFORE 20261222130000, which also released a COMPLETED and a SPLIT Gen-1 escrow,
 * against real PostgreSQL: a scratch database migrated up to that rule, the two releases made there, then the remaining migrations.
 * The release sweep itself then sees the payout gone (the Offer is blocked) and confirmed again, and, once an unblock is requested,
 * records the new observation the unblock needs. The unblock clears the block and gives no capacity back.
 */
import { randomBytes, randomUUID } from 'crypto'
import { spawnSync } from 'child_process'
import { cpSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import path from 'path'
import { Client } from 'pg'
import { createPostgresIntegrationHarness } from './postgresTestHarness'
import { createCommitmentFixture } from './helpers/committedPairFixture'

const ROOT = path.join(__dirname, '..', '..')
const MIG_DIR = path.join(ROOT, 'prisma', 'migrations')
const OUTCOME_RULE = '20261222130000_offer_capacity_outcome_rule'
const fwd = (p: string) => p.replace(/\\/g, '/')
const hex32 = () => randomBytes(32).toString('hex')
const T = (s: number) => new Date(Date.UTC(2026, 10, 20, 12, 0, s)).toISOString()
const NEED = 2 // the fixture's fee policy

describe("offer capacity given back by the previous rule: the unblock after a reorg (real PostgreSQL)", () => {
  jest.setTimeout(300_000)
  const pg = createPostgresIntegrationHarness()
  const RUN = randomUUID().slice(0, 8)
  const NAME = `sails_legacy_release_${RUN}`
  const roles = { req: `legacy_req_${RUN}`, rev: `legacy_rev_${RUN}` }
  const savedUrl = process.env.DATABASE_URL
  const savedFetch = global.fetch
  const work = mkdtempSync(path.join(tmpdir(), 'sails-legacy-release-'))
  let admin: Client, db: Client, req: Client, rev: Client, prisma: any
  let url = ''
  const made: Record<string, Awaited<ReturnType<typeof releasedByOldRule>>> = {}

  /** `prisma migrate deploy` of every migration, or only of those before `before`. */
  function migrate(name: string, before?: string) {
    const dir = path.join(work, name)
    mkdirSync(path.join(dir, 'migrations'), { recursive: true })
    for (const e of readdirSync(MIG_DIR, { withFileTypes: true })) {
      if (before && e.isDirectory() && e.name >= before) continue
      cpSync(path.join(MIG_DIR, e.name), path.join(dir, 'migrations', e.name), { recursive: true })
    }
    const config = path.join(dir, 'prisma.config.mjs')
    writeFileSync(config, `export default ${JSON.stringify({ schema: fwd(path.join(ROOT, 'prisma', 'schema.prisma')), migrations: { path: fwd(path.join(dir, 'migrations')) }, datasource: { url } })}\n`)
    const r = spawnSync(process.execPath, [require.resolve('prisma/build/index.js'), 'migrate', 'deploy', '--config', config], { cwd: ROOT, encoding: 'utf8' })
    if (r.status !== 0) throw new Error(`migrate deploy (${name}) failed: ${r.stdout}${r.stderr}`)
  }

  async function releasedByOldRule(seed: number, status: string) {
    const fx = await createCommitmentFixture(prisma, { seed })
    const c = await fx.committedPair()
    const txid = hex32(), lock = hex32()
    const esc = await fx.createTestEscrow({ type: 'MULTISIG', status: 'CREATED', multisigAddr: `tb1qfunded-${randomUUID()}`, txLockId: lock, txLockVout: 0 }, { tradeId: c.tradeId, pairId: c.pairId })
    await db.query(`UPDATE escrows SET status=$1::"EscrowStatus", "txReleaseId"=$2, "feePolicyVersionId"=(SELECT "feePolicyVersionId" FROM commitment_pairs WHERE id=$3) WHERE id=$4`, [status, txid, c.pairId, esc.id])
    await db.query(`INSERT INTO escrow_funding_evidence (id,"escrowId",kind,"recordedAt") VALUES ($1,$2,'OBSERVED_CONFIRMED',$3)`, [randomUUID(), esc.id, T(1)])
    await db.query(`INSERT INTO escrow_release_evidence (id,"escrowId",kind,txid,"observedAtHeight","tipHeightAtObservation","recordedAt") VALUES ($1,$2,'OBSERVED_CONFIRMED',$3,100,102,$4)`, [randomUUID(), esc.id, txid, T(2)])
    expect((await db.query(`SELECT offer_capacity_try_release($1) AS r`, [c.anchorRef])).rows[0].r).toBe('RELEASED:L3_FINALIZED_SETTLEMENT')
    return { escrowId: esc.id as string, anchorRef: c.anchorRef as string, txid, lock }
  }
  type Made = Awaited<ReturnType<typeof releasedByOldRule>>

  /** The explorer: the payout of `s` in block `height` (null = gone, its deposit unspent); a failed read for any other escrow. */
  function explorer(s: Made, tip: number, height: number | null, canonical = (h: number) => h.toString(16).padStart(64, '0')) {
    const tx = new (require('bitcoinjs-lib').Transaction)()
    tx.addInput(Buffer.alloc(32, 0xee), 0); tx.addOutput(Buffer.from(`0014${'22'.repeat(20)}`, 'hex'), 1000n)
    const ok = (body: unknown) => ({ ok: true, status: 200, json: async () => body, text: async () => String(body) })
    global.fetch = jest.fn(async (u: string) => {
      if (u.includes('/blocks/tip/height')) return ok(tip)
      if (u.includes('/block-height/')) return ok(canonical(Number(u.split('/block-height/')[1])))
      if (u.includes(`/tx/${s.lock}/outspend/0`)) return ok({ spent: height !== null, txid: s.txid })
      if (u.includes(`/tx/${s.txid}/hex`)) return height === null ? { ...ok(''), ok: false, status: 404 } : ok(tx.toHex())
      if (u.includes(`/tx/${s.txid}/status`)) return ok({ confirmed: true, block_height: height, block_hash: height!.toString(16).padStart(64, '0') })
      return { ...ok({}), ok: false, status: 400 }
    }) as any
  }
  const sweep = async () => require('../../src/modules/open-settlement/multisig-release-reorg-sweep').sweepMultisigReleaseReorgs()
  const kinds = async (s: Made) => (await db.query(`SELECT kind::text AS k FROM escrow_release_evidence WHERE "escrowId"=$1 ORDER BY "recordedAt", id`, [s.escrowId])).rows.map((r) => r.k)
  const openBlock = async (s: Made) => (await db.query(`SELECT id FROM offer_capacity_blocks WHERE "escrowId"=$1 AND "clearedAt" IS NULL`, [s.escrowId])).rows.map((r) => r.id as string)
  const execute = (id: string) => rev.query(`SELECT offer_capacity_execute_unblock($1,$2,$3) AS r`, [id, 'b'.repeat(64), 'ab'.repeat(64)]).then((r) => r.rows[0].r as string, (e) => String(e.code))
  /** The Offer's declared capacity and every reservation of it. */
  const capacity = async (s: Made) => (await db.query(`SELECT to_jsonb(c) AS c, (SELECT jsonb_agg(to_jsonb(r) ORDER BY r.id) FROM offer_capacity_reservations r WHERE r."ownerPublicKey"=c."ownerPublicKey" AND r."logicalOfferId"=c."logicalOfferId") AS r
    FROM offer_capacity c JOIN offer_capacity_reservations x ON x."ownerPublicKey"=c."ownerPublicKey" AND x."logicalOfferId"=c."logicalOfferId" WHERE x."tradeIntentId"=$1`, [s.anchorRef])).rows

  beforeAll(async () => {
    await pg.probe()
    if (!pg.isAvailable()) return
    const base = new URL(savedUrl as string), au = new URL(base.toString()); au.pathname = '/postgres'
    admin = new Client({ connectionString: au.toString() }); await admin.connect()
    await admin.query(`CREATE DATABASE ${NAME}`)
    base.pathname = '/' + NAME; url = base.toString()
    migrate('before', OUTCOME_RULE)
    db = new Client({ connectionString: url }); await db.connect()
    process.env.DATABASE_URL = url
    jest.resetModules()
    ;({ prisma } = require('../../src/common/database'))
    made.COMPLETED = await releasedByOldRule(0x31, 'COMPLETED')
    made.SPLIT = await releasedByOldRule(0x32, 'SPLIT')
    migrate('all')
    await db.query(`CREATE ROLE ${roles.req} LOGIN PASSWORD 'p'`)
    await db.query(`GRANT EXECUTE ON FUNCTION public.offer_capacity_request_unblock(text, jsonb, text) TO ${roles.req}`)
    await db.query(`CREATE ROLE ${roles.rev} LOGIN PASSWORD 'p' IN ROLE sails_capacity_reviewer`)
    ;[req, rev] = [roles.req, roles.rev].map((r) => { const u = new URL(url); u.username = r; u.password = 'p'; return new Client({ connectionString: u.toString() }) })
    await Promise.all([req.connect(), rev.connect()])
  }, 300_000)

  afterAll(async () => {
    process.env.DATABASE_URL = savedUrl
    global.fetch = savedFetch
    if (prisma) await prisma.$disconnect()
    for (const c of [req, rev, db]) if (c) await c.end().catch(() => undefined)
    if (admin) {
      await admin.query(`DROP DATABASE IF EXISTS ${NAME} WITH (FORCE)`).catch(() => undefined)
      for (const r of Object.values(roles)) await admin.query(`DROP ROLE IF EXISTS ${r}`).catch(() => undefined)
      await admin.end()
    }
    rmSync(work, { recursive: true, force: true })
  })

  it.each([
    ['COMPLETED', "confirmed again already deep", 104 + NEED - 1, 'E2520'],
    ['SPLIT', "confirmed again still shallow", 104, 'E2518'],
  ])("%s, %s: the sweep records the observation the unblock needs, the block is cleared and no capacity is given back", async (status, _label, tip, refusal) => {
    pg.requirePostgres('previous release rule')
    const s = made[status]
    const before = await capacity(s)
    expect(before).toHaveLength(1)
    expect(before[0].r).toEqual([expect.objectContaining({ state: 'RELEASED', releaseKind: 'L3_FINALIZED_SETTLEMENT' })])

    explorer(s, 103, null)
    expect((await sweep()).requiresManualReview.map((r: any) => r.escrowId)).toContain(s.escrowId)
    const [block, ...more] = await openBlock(s)
    expect([typeof block, more]).toEqual(['string', []])
    explorer(s, tip, 104)
    expect((await sweep()).reconfirmed).toContain(s.escrowId)
    const seen = ['OBSERVED_CONFIRMED', 'REORGED_INVALIDATED', 'RECONFIRMED']
    await sweep() // no request: nothing recorded
    expect(await kinds(s)).toEqual(seen)

    const request = (await req.query(`SELECT offer_capacity_request_unblock($1,$2::jsonb,$3) AS id`, [block, JSON.stringify({ escrowId: s.escrowId }), 'a'.repeat(64)])).rows[0].id as string
    expect(await execute(request)).toBe(refusal)
    explorer(s, 104 + NEED - 2, 104); await sweep() // shallow
    explorer(s, 104 + NEED - 1, 104, () => 'cd'.repeat(32)); await sweep() // not in the canonical chain
    expect(await kinds(s)).toEqual(seen)
    expect(await execute(request)).toBe(refusal)
    expect(await openBlock(s)).toEqual([block])

    explorer(s, 104 + NEED - 1, 104)
    expect((await sweep()).capacity).toEqual([]) // never asks for its capacity
    expect(await kinds(s)).toEqual([...seen, 'OBSERVED_CONFIRMED'])
    expect(await execute(request)).toBe('EXECUTED')
    expect(await openBlock(s)).toEqual([])
    await sweep()
    expect(await kinds(s)).toHaveLength(4) // no block left: not observed again
    expect(await capacity(s)).toEqual(before)
  })
})

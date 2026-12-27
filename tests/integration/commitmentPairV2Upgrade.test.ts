/**
 * DEP-022 / migration 20261207120000 against real PostgreSQL, in a scratch database:
 *   1. migrated with `prisma migrate deploy` up to the migration BEFORE it (the previous release's schema), with V1 pairs stored by the service;
 *   2. upgraded by the REAL `deploy/self-host/sails-node update`, whose migration job here runs `prisma migrate deploy` on that database, and
 *      whose new server never becomes ready: no automatic rollback, and `sails-node rollback` refuses too (the kit reads the real _prisma_migrations);
 *   3. after the upgrade the V1 rows are unchanged, a pending V1 pair still commits, and a V2 pair commits once the owner has declared its capacity
 *      again for the offer revision (the V1 declaration stored before the upgrade does not bind a V2 pair).
 * A `docker` shim stands in for Docker only; the new image ships this checkout's migrations. The previous server binary itself is not executed: the proof is that the kit never starts it.
 */
import nacl from 'tweetnacl'
import { randomUUID } from 'crypto'
import { spawnSync } from 'child_process'
import { chmodSync, cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import path from 'path'
import { Client } from 'pg'
import { createPostgresIntegrationHarness } from './postgresTestHarness'

const ROOT = path.join(__dirname, '..', '..')
const MIG_DIR = path.join(ROOT, 'prisma', 'migrations')
const V2 = '20261207120000_commitment_pairs_v2_tag'
const fwd = (p: string) => p.replace(/\\/g, '/')

const hex = (b: Uint8Array) => Buffer.from(b).toString('hex')
const maker = nacl.sign.keyPair(), taker = nacl.sign.keyPair(), arbiter = nacl.sign.keyPair()
const sign = (digestHex: string, k: nacl.SignKeyPair) => hex(nacl.sign.detached(new Uint8Array(Buffer.from(digestHex, 'hex')), k.secretKey))
const iso = (ms: number) => new Date(ms).toISOString()

describe("commitment pairs: upgrade to V2 with V1 pairs stored, and no way back (real PostgreSQL)", () => {
  jest.setTimeout(300_000)
  const pg = createPostgresIntegrationHarness()
  const NAME = `sails_v2_upg_${randomUUID().slice(0, 8)}`
  const savedUrl = process.env.DATABASE_URL
  const work = mkdtempSync(path.join(tmpdir(), 'sails-v2-upg-'))
  const home = path.join(work, 'home'), shim = path.join(work, 'bin'), calls = path.join(work, 'calls.log')
  let admin: Client, db: Client, prisma: any, svcMod: any, tc: any, ac: any
  let url = '', makerId = '', takerId = '', feePolicyVersionId = '', feePolicyDigest = '', legacyOfferId = '', envelopeDigest = '', envelopeId = ''
  const logicalOfferId = `v2-upg-${randomUUID().slice(0, 8)}`
  let v1Rows = '', pending: { pairId: string; makerSign: (id: string) => any }

  /** The previous release's schema: the repo's migrations minus V2 and later, applied by `prisma migrate deploy` (a temporary config: the repo's one fixes the migrations folder). */
  function migrateBeforeV2() {
    const dir = path.join(work, 'before-v2')
    mkdirSync(path.join(dir, 'migrations'), { recursive: true })
    for (const e of readdirSync(MIG_DIR, { withFileTypes: true })) {
      if (e.isDirectory() && e.name >= V2) continue
      cpSync(path.join(MIG_DIR, e.name), path.join(dir, 'migrations', e.name), { recursive: true })
    }
    const config = path.join(dir, 'prisma.config.mjs')
    writeFileSync(config, `export default ${JSON.stringify({ schema: fwd(path.join(ROOT, 'prisma', 'schema.prisma')), migrations: { path: fwd(path.join(dir, 'migrations')) }, datasource: { url } })}
`)
    const r = spawnSync(process.execPath, [require.resolve('prisma/build/index.js'), 'migrate', 'deploy', '--config', config], { cwd: ROOT, encoding: 'utf8' })
    if (r.status !== 0) throw new Error(`migrate deploy before V2 failed: ${r.stdout}${r.stderr}`)
  }

  /** The shim: `psql -Atc` questions about _prisma_migrations go to the real database; the migrate job really migrates it; new2 is never ready. */
  function writeShim() {
    mkdirSync(shim, { recursive: true })
    writeFileSync(path.join(shim, 'q.js'), `const { Client } = require(${JSON.stringify(require.resolve('pg'))})
const c = new Client({ connectionString: process.env.SHIM_DATABASE_URL })
c.connect().then(() => c.query({ text: process.argv[2], rowMode: 'array' })).then((r) => { for (const [v] of r.rows) if (v !== null) console.log(v); return c.end() }).catch((e) => { console.error(e.message); process.exit(1) })
`)
    writeFileSync(path.join(shim, 'migrate.js'), `const { spawnSync } = require('child_process')
const env = { ...process.env, DATABASE_URL: process.env.SHIM_DATABASE_URL, MIGRATION_DATABASE_URL: process.env.SHIM_DATABASE_URL }
process.exit(spawnSync(process.execPath, [${JSON.stringify(require.resolve('prisma/build/index.js'))}, 'migrate', 'deploy'], { cwd: ${JSON.stringify(ROOT)}, env, stdio: 'inherit' }).status ?? 1)
`)
    writeFileSync(path.join(shim, 'docker'), `#!/usr/bin/env bash
echo "\${SAILS_SERVER_IMAGE:-} | $*" >>"$CALL_LOG"
case "$*" in
  *"ps -q --status running server"*) echo abc123 ;;
  *rolsuper*) echo t ;;
  *pg_dump*) echo PGDMP-stand-in ;;
  *'readdirSync("prisma/migrations")'*) ls ${JSON.stringify(fwd(MIG_DIR))} ;;
  *to_regclass*|*"from public._prisma_migrations"*) exec "$SHIM_NODE" "$SHIM_DIR/q.js" "\${@: -1}" ;;
  *"run --rm --name "*" migrate") exec "$SHIM_NODE" "$SHIM_DIR/migrate.js" ;;
  *"exec -T server"*) [ "$SAILS_SERVER_IMAGE" != sails-server:new2 ] || exit 1 ;;
esac
exit 0
`)
    chmodSync(path.join(shim, 'docker'), 0o755)
    mkdirSync(path.join(home, 'secrets'), { recursive: true })
    mkdirSync(path.join(home, 'backups'))
    for (const [f, line] of [['server.env', 'A=1'], ['admin.env', 'A=1'], ['db.env', 'DATABASE_URL=postgresql://sails_runtime:x@postgres:5432/sails'], ['migrate.env', 'MIGRATION_DATABASE_URL=postgresql://sails_migrator:x@postgres:5432/sails']]) {
      writeFileSync(path.join(home, 'secrets', f), line + '\n')
    }
  }

  function sailsNode(...args: string[]) {
    // PATH is set inside bash so the shim wins on Linux (CI) and on Git Bash alike.
    const r = spawnSync('bash', ['-c', 'PATH="$(cd "$SHIM_DIR" && pwd):$PATH" exec bash deploy/self-host/sails-node "$@"', 'sails-node', ...args], {
      cwd: ROOT, encoding: 'utf8',
      env: { ...process.env, SHIM_DIR: fwd(shim), SHIM_NODE: fwd(process.execPath), SHIM_DATABASE_URL: url, CALL_LOG: fwd(calls), SAILS_NODE_HOME: fwd(home), SAILS_READY_TIMEOUT: '2', SAILS_MIGRATE_TIMEOUT: '120' },
    })
    return { status: r.status, out: `${r.stdout}${r.stderr}` }
  }
  const previousStarted = () => /^sails-server:old1 \| .*up -d/m.test(readFileSync(calls, 'utf8'))

  /** A pair as a device makes it (V1, or V2 with its payment-destination digest), the taker's two signatures included. */
  async function fresh(version: 1 | 2) {
    const intent = await prisma.intent.create({ data: { type: 'TradeIntent', participantId: takerId, moduleId: 'openp2p', payload: {}, status: 'PENDING' } })
    await prisma.trade.create({ data: { offerId: legacyOfferId, sellerId: makerId, buyerId: takerId, asset: 'BTC', amount: '0.005', status: 'PENDING', priceUsd: '65000', totalUsd: '325', tradeIntentId: intent.id, acceptedEnvelopeId: envelopeId } })
    const now = Date.now()
    const commitment = {
      anchorRef: intent.id, offerEnvelopeDigest: envelopeDigest, offerLogicalId: logicalOfferId, offerRevision: 1,
      makerPublicKey: hex(maker.publicKey), takerPublicKey: hex(taker.publicKey), side: 'SELL', asset: 'BTC', rail: 'MULTISIG', network: 'bitcoin-testnet',
      amount: '0.00500000', priceUsd: '65000.00000000', paymentMethod: 'PIX', feePolicyVersionId, feePolicyDigest,
      proposedAt: iso(now - 5_000), expiresAt: iso(now + 1_800_000),
      ...(version === 2 ? { commitmentVersion: 2, paymentDestinationDigest: 'ab'.repeat(32) } : {}),
    }
    const policy = { policyVersion: '1', capability: 'FIXED_ARBITER_COMMITMENT', rail: 'MULTISIG', hosting: 'PARTIES_HOLD_COPIES_HOST_CONVENIENCE_FAILOVER_OPEN', mode: 'trusted-list', arbiterSelection: 'fixed', appeal: 'NONE_SCRIPT_FIXED', liveness: 'NONE_UNDER_CURRENT_SCRIPT' }
    const cd = tc.hashTradeCommitment(commitment)
    const arbitration = {
      commitmentDigest: cd, commitmentDomainTag: `sails-trade-commitment-v${version}`, anchorRef: intent.id, makerPublicKey: commitment.makerPublicKey,
      takerPublicKey: commitment.takerPublicKey, rail: 'MULTISIG', arbitrationCapability: 'FIXED_ARBITER_COMMITMENT',
      arbitrationPolicyDigest: ac.hashArbitrationPolicy(policy), arbiterRef: hex(arbiter.publicKey), proposedAt: commitment.proposedAt, expiresAt: commitment.expiresAt,
    }
    const ad = ac.hashArbitrationCommitment(arbitration)
    return {
      proposeInput: () => ({ participantId: takerId, idempotencyKey: randomUUID(), trade: { commitment, declaredDigest: cd, takerSignature: sign(cd, taker) }, arbitration: { commitment: arbitration, declaredDigest: ad, policy, takerSignature: sign(ad, taker) } }),
      makerSign: (pairId: string) => ({ participantId: makerId, idempotencyKey: randomUUID(), pairId, role: 'maker', tradeSignature: sign(cd, maker), arbitrationSignature: sign(ad, maker) }),
    }
  }
  const service = () => new svcMod.CommitmentPairService({ enabledRails: () => new Set(['MULTISIG']) })
  const dump = async (ids?: string[]) => JSON.stringify((await db.query(`SELECT to_jsonb(p) AS r FROM commitment_pairs p ${ids ? 'WHERE id = ANY($1)' : ''} ORDER BY id`, ids ? [ids] : [])).rows)
  const applied = async () => (await db.query(`SELECT migration_name FROM _prisma_migrations WHERE finished_at IS NOT NULL AND rolled_back_at IS NULL`)).rows.map((r) => r.migration_name as string)
  const v1Ids: string[] = []

  beforeAll(async () => {
    await pg.probe()
    if (!pg.isAvailable()) return
    const base = new URL(savedUrl as string)
    const au = new URL(base.toString()); au.pathname = '/postgres'
    admin = new Client({ connectionString: au.toString() }); await admin.connect()
    await admin.query(`CREATE DATABASE ${NAME}`)
    base.pathname = '/' + NAME; url = base.toString()
    migrateBeforeV2()
    db = new Client({ connectionString: url }); await db.connect()

    process.env.DATABASE_URL = url
    jest.resetModules() // the harness probe already loaded the config, with the lane's database
    ;({ prisma } = require('../../src/common/database'))
    svcMod = require('../../src/modules/open-p2p/commitment-pair.service')
    tc = require('../../src/modules/open-p2p/trade-commitment')
    ac = require('../../src/modules/open-p2p/arbitration-commitment')
    const envMod = require('../../src/modules/open-liquidity/offer-envelope')
    const mk = async (k: nacl.SignKeyPair) => (await prisma.user.create({ data: { publicKey: hex(k.publicKey), displayName: `v2upg-${randomUUID()}` } })).id
    makerId = await mk(maker); takerId = await mk(taker)
    const terms = { protocolFeeRate: '0.004', payerModel: 'SELLER_PAYS', economicBasis: 'SELLER_DELIVERED_VALUE', requiredConfirmations: 2 }
    feePolicyVersionId = (await prisma.feePolicyVersion.create({ data: { label: 'v2upg', railScope: 'V2UPG_FIXTURE', status: 'PUBLISHED', publishedAt: new Date(), createdBy: 'test', ...terms } })).id
    feePolicyDigest = tc.feePolicyDigestV1({ ...terms, smallTradeRule: {} })
    legacyOfferId = (await prisma.offer.create({ data: { userId: makerId, asset: 'BTC', side: 'SELL', priceUsd: '65000', minAmount: '0.001', maxAmount: '0.01', paymentMethod: 'PIX' } })).id
    const now = Date.now()
    const content = {
      logicalOfferId, ownerPublicKey: hex(maker.publicKey), asset: 'BTC', side: 'SELL', priceUsd: '65000.00000000', minAmount: '0.00100000', maxAmount: '0.02000000',
      paymentMethod: 'PIX', revision: 1, createdAt: iso(now - 120_000), revisedAt: iso(now - 60_000), expiresAt: iso(now + 86_400_000), status: 'ACTIVE',
    }
    const { offerEnvelopeRepository } = require('../../src/modules/open-liquidity/offer-envelope-repository')
    expect((await offerEnvelopeRepository.ingest({ ...content, signature: envMod.signOfferEnvelope(content, hex(maker.secretKey)) })).accepted).toBe(true)
    envelopeDigest = envMod.hashOfferEnvelope(content).toString('hex')
    envelopeId = (await prisma.offerEnvelope.findFirst({ where: { logicalOfferId } })).id
    const cap = { ownerPublicKey: hex(maker.publicKey), logicalOfferId, asset: 'BTC', capacityTotal: '1.00000000', capacityRevision: 1, networkId: 'testnet', issuedAt: iso(now) }
    const capSig = require('../../src/modules/open-liquidity/offer-capacity-declaration').signOfferCapacity(cap, hex(maker.secretKey))
    await prisma.$executeRaw`INSERT INTO "offer_capacity" ("ownerPublicKey","logicalOfferId","capacityTotal","capacityRevision","declaredAt","declaration","declarationSignature")
      VALUES (${cap.ownerPublicKey}, ${logicalOfferId}, ${cap.capacityTotal}::numeric, 1, ${new Date(cap.issuedAt)}, ${JSON.stringify(cap)}::jsonb, ${capSig})`
    writeShim()
  }, 300_000)

  afterAll(async () => {
    process.env.DATABASE_URL = savedUrl
    if (prisma) await prisma.$disconnect()
    if (db) await db.end().catch(() => undefined)
    if (admin) { await admin.query(`DROP DATABASE IF EXISTS ${NAME} WITH (FORCE)`).catch(() => undefined); await admin.end() }
    rmSync(work, { recursive: true, force: true })
  })

  it("1. before the upgrade: V1 pairs are stored (one COMMITTED, one pending) and the previous schema refuses a V2 pair", async () => {
    pg.requirePostgres('v1 stored')
    expect(await applied()).not.toContain(V2)
    const a = await fresh(1), pa = await service().proposePair(a.proposeInput())
    expect(await service().signPair(a.makerSign(pa.pairId))).toMatchObject({ state: 'COMMITTED' })
    const b = await fresh(1), pb = await service().proposePair(b.proposeInput())
    pending = { pairId: pb.pairId, makerSign: b.makerSign }
    v1Ids.push(pa.pairId, pb.pairId)
    await expect(service().proposePair((await fresh(2)).proposeInput())).rejects.toThrow(/commitment_pairs_k4_binding_check/)
    v1Rows = await dump()
    expect(JSON.parse(v1Rows)).toHaveLength(2)
  })

  it("2. `sails-node update` applies V2, the new server never gets ready: the previous server is NOT started again", async () => {
    pg.requirePostgres('update')
    writeFileSync(path.join(home, 'state'), 'current=old1\ncurrent_creds=new\n')
    writeFileSync(calls, '')
    const r = sailsNode('update', 'new2')
    expect(r.status).not.toBe(0)
    expect(await applied()).toContain(V2) // the migration job really ran on this database
    expect(r.out).toContain(V2)
    expect(r.out).toContain('is NOT restarted')
    expect(previousStarted()).toBe(false)
    // The refusal is recorded by name, and no snapshot is left for a rollback to be judged by.
    expect(readFileSync(path.join(home, 'rollback-refused'), 'utf8')).toContain(V2)
    expect(existsSync(path.join(home, 'applied-before'))).toBe(false)
  })

  it("3. `sails-node rollback` refuses and names V2; with every migration already known before the update it would start (control)", async () => {
    pg.requirePostgres('rollback')
    const state = 'current=new2\ncurrent_creds=new\nprevious=old1\nprevious_creds=new\n'
    writeFileSync(path.join(home, 'state'), state)
    writeFileSync(calls, '')
    const refused = sailsNode('rollback')
    expect(refused.status).not.toBe(0)
    expect(refused.out).toContain(V2)
    expect(previousStarted()).toBe(false)

    rmSync(path.join(home, 'rollback-refused'))
    writeFileSync(path.join(home, 'applied-before'), `${(await applied()).join('\n')}\n`)
    const control = sailsNode('rollback')
    expect(control).toMatchObject({ status: 0 })
    expect(previousStarted()).toBe(true)
  })

  it("4. after the upgrade: the V1 rows are unchanged, the pending V1 pair commits, and a V2 pair commits once capacity is declared again", async () => {
    pg.requirePostgres('after upgrade')
    expect(await dump(v1Ids)).toBe(v1Rows)
    expect(await service().signPair(pending.makerSign(pending.pairId))).toMatchObject({ state: 'COMMITTED' })
    const c = await fresh(2), pc = await service().proposePair(c.proposeInput())
    await expect(service().signPair(c.makerSign(pc.pairId))).rejects.toThrow(/E25_OFFER_CAPACITY_UNBOUND \(version\)/)
    const declaration = require('../../src/modules/open-liquidity/offer-capacity-declaration')
    const capV2 = { ownerPublicKey: hex(maker.publicKey), logicalOfferId, asset: 'BTC', capacityTotal: '0.02000000', capacityRevision: 2, networkId: 'testnet', issuedAt: iso(Date.now()), offerEnvelopeDigest: envelopeDigest, offerRevision: 1 }
    await require('../../src/modules/open-liquidity/offer-capacity.service').declareOfferCapacity({ sessionPublicKey: capV2.ownerPublicKey, networkId: 'testnet', declaration: { ...capV2, signature: declaration.signOfferCapacity(capV2, hex(maker.secretKey)) } })
    expect(await service().signPair(c.makerSign(pc.pairId))).toMatchObject({ state: 'COMMITTED' })
    const row = (await db.query(`SELECT trade->'commitmentVersion' AS v, arbitration->>'commitmentDomainTag' AS tag FROM commitment_pairs WHERE id=$1`, [pc.pairId])).rows[0]
    expect(row).toEqual({ v: 2, tag: 'sails-trade-commitment-v2' })
  })
})

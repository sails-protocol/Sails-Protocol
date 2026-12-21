/**
 * Migration 20261219120000 (commitment_pairs_k4_binding_check accepts V3) against real PostgreSQL, in a scratch database:
 *   1. migrated with `prisma migrate deploy` up to the migration BEFORE it, with V1 and V2 pairs committed by the service;
 *      that schema refuses a V3 pair;
 *   2. the migration's RAW SQL file replayed on that database: the V1/V2 rows are byte-for-byte unchanged and a V3 pair commits;
 *   3. wrong version/tag combinations stay refused by that CHECK (V3 with the V2 tag, V2 with the V3 tag, an unknown version,
 *      the version as a string), each beside a control copy that is accepted;
 *   4. rollback limit: once a V3 pair exists, restoring the previous CHECK is refused and leaves the new one in place.
 * The rail is MULTISIG for every version: the CHECK reads no rail, and the service enables only the rails it is given.
 */
import nacl from 'tweetnacl'
import { randomBytes, randomUUID } from 'crypto'
import { spawnSync } from 'child_process'
import { cpSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import path from 'path'
import { Client } from 'pg'
import { createPostgresIntegrationHarness } from './postgresTestHarness'

const ROOT = path.join(__dirname, '..', '..')
const MIG_DIR = path.join(ROOT, 'prisma', 'migrations')
const V3 = '20261219120000_commitment_pairs_v3_tag'
const V2 = '20261207120000_commitment_pairs_v2_tag'
const fwd = (p: string) => p.replace(/\\/g, '/')
const hex = (b: Uint8Array) => Buffer.from(b).toString('hex')
const maker = nacl.sign.keyPair(), taker = nacl.sign.keyPair(), arbiter = nacl.sign.keyPair()
const sign = (digestHex: string, k: nacl.SignKeyPair) => hex(nacl.sign.detached(new Uint8Array(Buffer.from(digestHex, 'hex')), k.secretKey))
const iso = (ms: number) => new Date(ms).toISOString()

describe("commitment pairs: the V3 arm of the K4 CHECK (real PostgreSQL, raw SQL replay)", () => {
  jest.setTimeout(300_000)
  const pg = createPostgresIntegrationHarness()
  const NAME = `sails_v3_upg_${randomUUID().slice(0, 8)}`
  const savedUrl = process.env.DATABASE_URL
  const work = mkdtempSync(path.join(tmpdir(), 'sails-v3-upg-'))
  let admin: Client, db: Client, prisma: any, svcMod: any, tc: any, ac: any
  let url = '', makerId = '', takerId = '', feePolicyVersionId = '', feePolicyDigest = '', legacyOfferId = '', envelopeDigest = '', envelopeId = ''
  const logicalOfferId = `v3-upg-${randomUUID().slice(0, 8)}`
  const before: string[] = []
  let beforeRows = '', v3PairId = ''

  function migrateBeforeV3() {
    const dir = path.join(work, 'before-v3')
    mkdirSync(path.join(dir, 'migrations'), { recursive: true })
    for (const e of readdirSync(MIG_DIR, { withFileTypes: true })) {
      if (e.isDirectory() && e.name >= V3) continue
      cpSync(path.join(MIG_DIR, e.name), path.join(dir, 'migrations', e.name), { recursive: true })
    }
    const config = path.join(dir, 'prisma.config.mjs')
    writeFileSync(config, `export default ${JSON.stringify({ schema: fwd(path.join(ROOT, 'prisma', 'schema.prisma')), migrations: { path: fwd(path.join(dir, 'migrations')) }, datasource: { url } })}\n`)
    const r = spawnSync(process.execPath, [require.resolve('prisma/build/index.js'), 'migrate', 'deploy', '--config', config], { cwd: ROOT, encoding: 'utf8' })
    if (r.status !== 0) throw new Error(`migrate deploy before V3 failed: ${r.stdout}${r.stderr}`)
  }

  /** A pair as a device makes it, V1, V2 or V3, with the taker's two signatures. */
  async function fresh(version: 1 | 2 | 3) {
    const intent = await prisma.intent.create({ data: { type: 'TradeIntent', participantId: takerId, moduleId: 'openp2p', payload: {}, status: 'PENDING' } })
    await prisma.trade.create({ data: { offerId: legacyOfferId, sellerId: makerId, buyerId: takerId, asset: 'BTC', amount: '0.005', status: 'PENDING', priceUsd: '65000', totalUsd: '325', tradeIntentId: intent.id, acceptedEnvelopeId: envelopeId } })
    const now = Date.now()
    const commitment = {
      anchorRef: intent.id, offerEnvelopeDigest: envelopeDigest, offerLogicalId: logicalOfferId, offerRevision: 1,
      makerPublicKey: hex(maker.publicKey), takerPublicKey: hex(taker.publicKey), side: 'SELL', asset: 'BTC', rail: 'MULTISIG', network: 'bitcoin-testnet',
      amount: '0.00500000', priceUsd: '65000.00000000', paymentMethod: 'PIX', feePolicyVersionId, feePolicyDigest,
      proposedAt: iso(now - 5_000), expiresAt: iso(now + 1_800_000),
      ...(version >= 2 ? { commitmentVersion: version, paymentDestinationDigest: 'ab'.repeat(32) } : {}),
      ...(version === 3 ? { paymentWindowMinutes: 30 } : {}),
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
  const commit = async (version: 1 | 2 | 3) => { const f = await fresh(version); const p = await service().proposePair(f.proposeInput()); expect(await service().signPair(f.makerSign(p.pairId))).toMatchObject({ state: 'COMMITTED' }); return p.pairId as string }
  const dump = async (ids: string[]) => JSON.stringify((await db.query(`SELECT to_jsonb(p) AS r FROM commitment_pairs p WHERE id = ANY($1) ORDER BY id`, [ids])).rows)
  const checkDef = async () => (await db.query(`SELECT pg_get_constraintdef(oid) AS d FROM pg_constraint WHERE conname = 'commitment_pairs_k4_binding_check'`)).rows[0].d as string
  /** Inserts a copy of pair `id` under a new anchor, with `version` (jsonb, or null to drop the key) and `tag`; returns the error, if any. */
  async function copyWith(id: string, version: string | null, tag: string): Promise<{ code?: string; constraint?: string; message?: string } | null> {
    const anchor = (await prisma.intent.create({ data: { type: 'TradeIntent', participantId: takerId, moduleId: 'openp2p', payload: {}, status: 'PENDING' } })).id as string
    await prisma.trade.create({ data: { offerId: legacyOfferId, sellerId: makerId, buyerId: takerId, asset: 'BTC', amount: '0.005', status: 'PENDING', priceUsd: '65000', totalUsd: '325', tradeIntentId: anchor, acceptedEnvelopeId: envelopeId } }) // the anchor is an admitted trade (FK)
    const versionExpr = version === null ? `(p.trade - 'commitmentVersion')` : `jsonb_set(p.trade, '{commitmentVersion}', '${version}'::jsonb)`
    try {
      await db.query(`INSERT INTO commitment_pairs SELECT (jsonb_populate_record(p, jsonb_build_object(
          'id', $2::text, 'anchorRef', $3::text, 'idempotencyKey', $2::text, 'commitmentDigest', $5::text, 'arbitrationCommitmentDigest', $6::text,
          -- as the taker proposes it (a trigger admits only that): taker signed, maker not yet
          'state', 'PARTIALLY_SIGNED', 'committedAnchorRef', NULL, 'makerTradeSig', NULL, 'makerArbitrationSig', NULL, 'makerReceivedAt', NULL, 'takerReceivedAt', date_trunc('milliseconds', clock_timestamp()),
          'trade', jsonb_set(${versionExpr}, '{anchorRef}', to_jsonb($3::text)),
          'arbitration', jsonb_set(jsonb_set(jsonb_set(p.arbitration, '{anchorRef}', to_jsonb($3::text)), '{commitmentDomainTag}', to_jsonb($4::text)), '{commitmentDigest}', to_jsonb($5::text))))).*
        FROM commitment_pairs p WHERE p.id = $1`, [id, randomUUID(), anchor, tag, randomBytes(32).toString('hex'), randomBytes(32).toString('hex')])
      return null
    } catch (e) {
      return { code: (e as { code?: string }).code, constraint: (e as { constraint?: string }).constraint, message: (e as Error).message }
    }
  }

  beforeAll(async () => {
    await pg.probe()
    if (!pg.isAvailable()) return
    const base = new URL(savedUrl as string)
    const au = new URL(base.toString()); au.pathname = '/postgres'
    admin = new Client({ connectionString: au.toString() }); await admin.connect()
    await admin.query(`CREATE DATABASE ${NAME}`)
    base.pathname = '/' + NAME; url = base.toString()
    migrateBeforeV3()
    db = new Client({ connectionString: url }); await db.connect()

    process.env.DATABASE_URL = url
    jest.resetModules()
    ;({ prisma } = require('../../src/common/database'))
    svcMod = require('../../src/modules/open-p2p/commitment-pair.service')
    tc = require('../../src/modules/open-p2p/trade-commitment')
    ac = require('../../src/modules/open-p2p/arbitration-commitment')
    const envMod = require('../../src/modules/open-liquidity/offer-envelope')
    const mk = async (k: nacl.SignKeyPair) => (await prisma.user.create({ data: { publicKey: hex(k.publicKey), displayName: `v3upg-${randomUUID()}` } })).id
    makerId = await mk(maker); takerId = await mk(taker)
    const terms = { protocolFeeRate: '0.004', payerModel: 'SELLER_PAYS', economicBasis: 'SELLER_DELIVERED_VALUE', requiredConfirmations: 2 }
    feePolicyVersionId = (await prisma.feePolicyVersion.create({ data: { label: 'v3upg', railScope: 'V3UPG_FIXTURE', status: 'PUBLISHED', publishedAt: new Date(), createdBy: 'test', ...terms } })).id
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
    const declaration = require('../../src/modules/open-liquidity/offer-capacity-declaration')
    const cap = { ownerPublicKey: hex(maker.publicKey), logicalOfferId, asset: 'BTC', capacityTotal: '1.00000000', capacityRevision: 1, networkId: 'testnet', issuedAt: iso(now) }
    await prisma.$executeRaw`INSERT INTO "offer_capacity" ("ownerPublicKey","logicalOfferId","capacityTotal","capacityRevision","declaredAt","declaration","declarationSignature")
      VALUES (${cap.ownerPublicKey}, ${logicalOfferId}, ${cap.capacityTotal}::numeric, 1, ${new Date(cap.issuedAt)}, ${JSON.stringify(cap)}::jsonb, ${declaration.signOfferCapacity(cap, hex(maker.secretKey))})`
  }, 300_000)

  afterAll(async () => {
    process.env.DATABASE_URL = savedUrl
    if (prisma) await prisma.$disconnect()
    if (db) await db.end().catch(() => undefined)
    if (admin) { await admin.query(`DROP DATABASE IF EXISTS ${NAME} WITH (FORCE)`).catch(() => undefined); await admin.end() }
    rmSync(work, { recursive: true, force: true })
  })

  it("1. before the migration: V1 and V2 pairs commit, and the previous CHECK refuses a V3 pair", async () => {
    pg.requirePostgres('before v3')
    before.push(await commit(1))
    // V2 (and V3) pairs reserve capacity of a declaration bound to the envelope revision (the V1 declaration does not bind them).
    const declaration = require('../../src/modules/open-liquidity/offer-capacity-declaration')
    const capV2 = { ownerPublicKey: hex(maker.publicKey), logicalOfferId, asset: 'BTC', capacityTotal: '0.02000000', capacityRevision: 2, networkId: 'testnet', issuedAt: iso(Date.now()), offerEnvelopeDigest: envelopeDigest, offerRevision: 1 }
    await require('../../src/modules/open-liquidity/offer-capacity.service').declareOfferCapacity({ sessionPublicKey: capV2.ownerPublicKey, networkId: 'testnet', declaration: { ...capV2, signature: declaration.signOfferCapacity(capV2, hex(maker.secretKey)) } })
    before.push(await commit(2))
    await expect(service().proposePair((await fresh(3)).proposeInput())).rejects.toThrow(/commitment_pairs_k4_binding_check/)
    beforeRows = await dump(before)
    expect(JSON.parse(beforeRows)).toHaveLength(2)
    expect(await checkDef()).not.toContain('sails-trade-commitment-v3')
  })

  it("2. the raw SQL of the migration, replayed: V1/V2 rows unchanged, a V3 pair commits", async () => {
    pg.requirePostgres('replay')
    await db.query(readFileSync(path.join(MIG_DIR, V3, 'migration.sql'), 'utf8'))
    expect(await checkDef()).toContain('sails-trade-commitment-v3')
    expect(await dump(before)).toBe(beforeRows)
    v3PairId = await commit(3)
    const row = (await db.query(`SELECT trade->'commitmentVersion' AS v, trade->'paymentWindowMinutes' AS w, arbitration->>'commitmentDomainTag' AS tag FROM commitment_pairs WHERE id=$1`, [v3PairId])).rows[0]
    expect(row).toEqual({ v: 3, w: 30, tag: 'sails-trade-commitment-v3' })
    // A replay (the SQL run again) changes nothing for the stored rows.
    await db.query(readFileSync(path.join(MIG_DIR, V3, 'migration.sql'), 'utf8'))
    expect(await dump(before)).toBe(beforeRows)
  })

  it.each<[string, string | null, string]>([
    ['V3 with the V2 tag', '3', 'sails-trade-commitment-v2'],
    ['V2 with the V3 tag', '2', 'sails-trade-commitment-v3'],
    ['V1 (no version) with the V3 tag', null, 'sails-trade-commitment-v3'],
    ['an unknown version 4 with the V3 tag', '4', 'sails-trade-commitment-v3'],
    ['the version as a string "3"', '"3"', 'sails-trade-commitment-v3'],
  ])("3. %s is refused by the K4 CHECK", async (_n, version, tag) => {
    pg.requirePostgres('wrong combinations')
    expect(await copyWith(v3PairId, version, tag)).toMatchObject({ code: '23514', constraint: 'commitment_pairs_k4_binding_check' })
  })

  it.each<[string, string | null, string]>([
    ['V3 with the V3 tag', '3', 'sails-trade-commitment-v3'],
    ['V2 with the V2 tag', '2', 'sails-trade-commitment-v2'],
  ])("3. control: a copy as %s is accepted (the copy itself is valid)", async (_n, version, tag) => {
    pg.requirePostgres('controls')
    expect(await copyWith(v3PairId, version, tag)).toBeNull()
  })

  it("4. rollback limit: with a V3 pair stored, restoring the previous CHECK is refused and the new CHECK stays", async () => {
    pg.requirePostgres('rollback limit')
    const previous = readFileSync(path.join(MIG_DIR, V2, 'migration.sql'), 'utf8')
    const body = previous.slice(previous.indexOf('SET lock_timeout'), previous.indexOf('RESET lock_timeout')) // the executable part of 20261207120000, not its header comment
    await db.query('BEGIN')
    await expect(db.query(body)).rejects.toMatchObject({ code: '23514', constraint: 'commitment_pairs_k4_binding_check' })
    await db.query('ROLLBACK')
    expect(await checkDef()).toContain('sails-trade-commitment-v3')
    expect((await db.query(`SELECT count(*)::int AS n FROM commitment_pairs WHERE trade->'commitmentVersion' = '3'::jsonb`)).rows[0].n).toBeGreaterThan(0)
  })
})

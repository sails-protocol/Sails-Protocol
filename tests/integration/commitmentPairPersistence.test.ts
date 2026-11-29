/**
 * E25/E26 F3 (CTO 28 Despacho 021, P63) - commitment-pair persistence against REAL PostgreSQL.
 * Service: src/modules/open-p2p/commitment-pair.service.ts. Database guards: migration 20261120120000.
 * Fixtures are built fresh at run time (windows relative to now), signed with deterministic Ed25519 seeds; no Redis.
 */
import nacl from 'tweetnacl'
import { randomUUID } from 'crypto'
import { spawn } from 'child_process'
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import path from 'path'
import { Client } from 'pg'
import { createPostgresIntegrationHarness } from './postgresTestHarness'

const hex = (b: Uint8Array) => Buffer.from(b).toString('hex')
const kp = (byte: number) => nacl.sign.keyPair.fromSeed(new Uint8Array(32).fill(byte))
const maker = kp(0x41), taker = kp(0x42), stranger = kp(0x43), arbiter = kp(0x44)
const sign = (digestHex: string, k: nacl.SignKeyPair) => hex(nacl.sign.detached(new Uint8Array(Buffer.from(digestHex, 'hex')), k.secretKey))
const iso = (ms: number) => new Date(ms).toISOString()
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))

describe('E25/E26 F3 - commitment pair persistence (real PostgreSQL)', () => {
  jest.setTimeout(300_000) // OS-process cases spawn ts-node workers; slow under machine load
  const pg = createPostgresIntegrationHarness()
  let prisma: any, svcMod: any, envMod: any, offerRepo: any, tc: any, ac: any
  let makerId: string, takerId: string, strangerId: string, feePolicyVersionId: string, feePolicyDigest: string, legacyOfferId: string
  const RUN = randomUUID().slice(0, 8)
  let revision = 1
  let logicalOfferId = `f3-offer-${RUN}` // D-1 window tests switch to a fresh Offer each (a tombstone is final)

  beforeAll(async () => {
    await pg.probe()
    if (!pg.isAvailable()) return
    ;({ prisma } = require('../../src/common/database'))
    svcMod = require('../../src/modules/open-p2p/commitment-pair.service')
    envMod = require('../../src/modules/open-liquidity/offer-envelope')
    ;({ offerEnvelopeRepository: offerRepo } = require('../../src/modules/open-liquidity/offer-envelope-repository'))
    tc = require('../../src/modules/open-p2p/trade-commitment')
    ac = require('../../src/modules/open-p2p/arbitration-commitment')
    const mk = async (k: nacl.SignKeyPair) => (await prisma.user.upsert({ where: { publicKey: hex(k.publicKey) }, update: {}, create: { publicKey: hex(k.publicKey), displayName: 'f3' } })).id
    makerId = await mk(maker); takerId = await mk(taker); strangerId = await mk(stranger)
    const fp = await prisma.feePolicyVersion.create({
      data: { label: `f3-fee-${RUN}`, railScope: `F3_FIXTURE-${RUN}`, status: 'PUBLISHED', publishedAt: new Date(), protocolFeeRate: '0.004', payerModel: 'SELLER_PAYS', economicBasis: 'SELLER_DELIVERED_VALUE', requiredConfirmations: 2, createdBy: 'f3-test' },
    })
    feePolicyVersionId = fp.id
    feePolicyDigest = tc.feePolicyDigestV1({ protocolFeeRate: '0.004', payerModel: 'SELLER_PAYS', economicBasis: 'SELLER_DELIVERED_VALUE', requiredConfirmations: 2, smallTradeRule: {} })
    legacyOfferId = (await prisma.offer.create({
      data: { userId: makerId, asset: 'BTC', side: 'SELL', priceUsd: '65000', minAmount: '0.001', maxAmount: '0.01', paymentMethod: 'PIX' },
    })).id
    await publishOffer('ACTIVE')
  })

  /** D025: an E21-admitted trade (its OWN Intent in tradeIntentId); the maker sells (side SELL), the taker buys. Returns the anchor. */
  async function admitTrade(o: { sellerId?: string; buyerId?: string; asset?: string; amount?: string; status?: string } = {}): Promise<string> {
    const intent = await prisma.intent.create({ data: { type: 'TradeIntent', participantId: takerId, moduleId: 'openp2p', payload: {}, status: 'PENDING' } })
    // M-1b: the COMMITTED transition resolves the Offer through trades.acceptedEnvelopeId (R1): the envelope this trade accepted.
    const accepted = await prisma.offerEnvelope.findFirst({ where: { ownerPublicKey: hex(maker.publicKey), logicalOfferId, revision } })
    await prisma.trade.create({
      data: { offerId: legacyOfferId, sellerId: o.sellerId ?? makerId, buyerId: o.buyerId ?? takerId, asset: o.asset ?? 'BTC', amount: o.amount ?? '0.005', status: o.status ?? 'PENDING', priceUsd: '65000', totalUsd: '325', tradeIntentId: intent.id, acceptedEnvelopeId: (o.asset ?? 'BTC') === 'BTC' ? accepted?.id : undefined }, // R1 refuses an envelope whose asset differs from the trade's: that mismatching trade stays unbound (the F3 guard refuses it first)
    })
    return intent.id
  }

  afterAll(async () => { if (prisma) await prisma.$disconnect() })

  let envelopeDigest = ''
  async function publishOffer(status: 'ACTIVE' | 'CANCELLED', bump = false, priceUsd = '65000.00000000') {
    if (bump) revision++
    const now = Date.now()
    const content = {
      logicalOfferId, ownerPublicKey: hex(maker.publicKey), asset: 'BTC', side: 'SELL', priceUsd,
      minAmount: '0.00100000', maxAmount: '0.01000000', paymentMethod: 'PIX', revision,
      createdAt: iso(now - 120_000), revisedAt: iso(now - 60_000 + revision), expiresAt: iso(now + 86_400_000), status,
    }
    const signature = envMod.signOfferEnvelope(content, hex(maker.secretKey))
    const r = await offerRepo.ingest({ ...content, signature })
    expect(r.accepted).toBe(true)
    envelopeDigest = envMod.hashOfferEnvelope(content).toString('hex')
    // M-1b: every COMMITTED transition reserves capacity; this suite's Offer declares a large, REAL owner-signed one (once).
    const capContent = { ownerPublicKey: hex(maker.publicKey), logicalOfferId, asset: 'BTC', capacityTotal: '1000000.00000000', capacityRevision: 1, networkId: 'testnet', issuedAt: iso(Date.now()) }
    const capSig = require('../../src/modules/open-liquidity/offer-capacity-declaration').signOfferCapacity(capContent, hex(maker.secretKey))
    await prisma.$executeRaw`INSERT INTO "offer_capacity" ("ownerPublicKey","logicalOfferId","capacityTotal","capacityRevision","declaredAt","declaration","declarationSignature")
      VALUES (${capContent.ownerPublicKey}, ${logicalOfferId}, ${capContent.capacityTotal}::numeric, 1, ${new Date(capContent.issuedAt)}, ${JSON.stringify(capContent)}::jsonb, ${capSig}) ON CONFLICT DO NOTHING`
  }

  const POLICY: Record<string, any> = {
    FIXED_ARBITER_COMMITMENT: { mode: 'trusted-list', arbiterSelection: 'fixed', appeal: 'NONE_SCRIPT_FIXED', liveness: 'NONE_UNDER_CURRENT_SCRIPT' },
    UNKNOWN: { mode: 'none', arbiterSelection: 'unproven', appeal: 'NONE_UNPROVEN', liveness: 'NONE_UNPROVEN' },
  }
  /** A fresh pair: TradeCommitmentV1 + ArbitrationCommitmentV1 + policy, with the taker's two signatures. */
  async function fresh(opts: { rail?: string; capability?: string; anchorRef?: string; ttlMs?: number } = {}) {
    const rail = opts.rail ?? 'MULTISIG', capability = opts.capability ?? 'FIXED_ARBITER_COMMITMENT'
    const now = Date.now()
    const commitment = {
      anchorRef: opts.anchorRef ?? await admitTrade(), offerEnvelopeDigest: envelopeDigest, offerLogicalId: logicalOfferId, offerRevision: revision,
      makerPublicKey: hex(maker.publicKey), takerPublicKey: hex(taker.publicKey), side: 'SELL', asset: 'BTC', rail, network: 'bitcoin-testnet',
      amount: '0.00500000', priceUsd: '65000.00000000', paymentMethod: 'PIX', feePolicyVersionId, feePolicyDigest,
      proposedAt: iso(now - 5_000), expiresAt: iso(now + (opts.ttlMs ?? 1_800_000)),
    }
    const policy = { policyVersion: '1', capability, rail, hosting: 'PARTIES_HOLD_COPIES_HOST_CONVENIENCE_FAILOVER_OPEN', ...POLICY[capability] }
    const cd = tc.hashTradeCommitment(commitment)
    const arbitration = {
      commitmentDigest: cd, commitmentDomainTag: 'sails-trade-commitment-v1', anchorRef: commitment.anchorRef,
      makerPublicKey: commitment.makerPublicKey, takerPublicKey: commitment.takerPublicKey, rail, arbitrationCapability: capability,
      arbitrationPolicyDigest: ac.hashArbitrationPolicy(policy), arbiterRef: capability === 'UNKNOWN' ? 'UNPROVEN' : hex(arbiter.publicKey),
      proposedAt: commitment.proposedAt, expiresAt: commitment.expiresAt,
    }
    const ad = ac.hashArbitrationCommitment(arbitration)
    const proposeInput = (key = randomUUID()) => ({
      participantId: takerId, idempotencyKey: key,
      trade: { commitment, declaredDigest: cd, takerSignature: sign(cd, taker) },
      arbitration: { commitment: arbitration, declaredDigest: ad, policy, takerSignature: sign(ad, taker) },
    })
    const makerSign = (pairId: string, key = randomUUID()) => ({ participantId: makerId, idempotencyKey: key, pairId, role: 'maker', tradeSignature: sign(cd, maker), arbitrationSignature: sign(ad, maker) })
    return { commitment, arbitration, policy, cd, ad, proposeInput, makerSign }
  }
  const service = () => new svcMod.CommitmentPairService({ enabledRails: () => new Set(['MULTISIG', 'WDK_USDT_EVM']) })
  const refusedWith = async (p: Promise<unknown>, code: string) => { await expect(p).rejects.toMatchObject({ code }) }

  it('propose (taker) -> PARTIALLY_SIGNED; maker signs -> COMMITTED, executable, one stamp per party from the database clock', async () => {
    pg.requirePostgres('F3 happy path')
    const s = service(); const f = await fresh()
    const p = await s.proposePair(f.proposeInput())
    expect(p).toMatchObject({ state: 'PARTIALLY_SIGNED', executable: false, reason: null, commitmentDigest: f.cd, arbitrationCommitmentDigest: f.ad })
    const c = await s.signPair(f.makerSign(p.pairId))
    expect(c).toMatchObject({ pairId: p.pairId, state: 'COMMITTED', executable: true })
    const row = await prisma.commitmentPair.findUnique({ where: { id: p.pairId } })
    expect(row).toMatchObject({ committedAnchorRef: f.commitment.anchorRef, capability: 'FIXED_ARBITER_COMMITMENT', rail: 'MULTISIG' })
    expect(row.makerReceivedAt.getTime()).toBeGreaterThanOrEqual(row.takerReceivedAt.getTime())
    // Both from the database clock: the stamp is read once, before admission; createdAt is clock_timestamp() at the INSERT.
    expect(row.createdAt.getTime()).toBeGreaterThanOrEqual(row.takerReceivedAt.getTime())
    expect(row.createdAt.getTime() - row.takerReceivedAt.getTime()).toBeLessThan(10_000)
  })

  it('idempotency: the same key + body re-reads the pair as it is NOW; the same key with another body is refused; another participant\'s key is independent', async () => {
    pg.requirePostgres('F3 idempotency')
    const s = service(); const f = await fresh(); const key = randomUUID()
    const p = await s.proposePair(f.proposeInput(key))
    await s.signPair(f.makerSign(p.pairId))
    expect(await s.proposePair(f.proposeInput(key))).toMatchObject({ pairId: p.pairId, state: 'COMMITTED' }) // re-read, not a cached PARTIALLY_SIGNED
    const other = await fresh()
    await expect(s.proposePair({ ...other.proposeInput(key) })).rejects.toMatchObject({ code: 'VALIDATION_ERROR' })
    const claims = await prisma.idempotencyKey.findMany({ where: { key } })
    expect(claims).toHaveLength(1)
    expect(claims[0]).toMatchObject({ status: 'COMPLETED', resultRef: p.pairId, scope: 'commitment_pair.propose', participantId: takerId })
  })

  it('authorship: only the participant whose registered key is the role key may propose or sign (E25_NOT_A_PARTY)', async () => {
    pg.requirePostgres('F3 authorship')
    const s = service(); const f = await fresh()
    await refusedWith(s.proposePair({ ...f.proposeInput(), participantId: strangerId }), 'E25_NOT_A_PARTY')
    const p = await s.proposePair(f.proposeInput())
    await refusedWith(s.signPair({ ...f.makerSign(p.pairId), participantId: takerId }), 'E25_NOT_A_PARTY')
  })

  it('P22: an UNKNOWN-rail pair is stored PROPOSED with its reason and stays a non-executable proposal after both parties sign', async () => {
    pg.requirePostgres('F3 UNKNOWN')
    const s = service(); const f = await fresh({ rail: 'WDK_USDT_EVM', capability: 'UNKNOWN' })
    const p = await s.proposePair(f.proposeInput())
    expect(p).toMatchObject({ state: 'PROPOSED', executable: false, reason: 'E26_CAPABILITY_UNPROVEN' })
    expect(await s.signPair(f.makerSign(p.pairId))).toMatchObject({ state: 'PROPOSED', executable: false, reason: 'E26_CAPABILITY_UNPROVEN' })
    const { readiness } = await prisma.$transaction((tx: any) => svcMod.lockPairForEffect(tx, { pairId: p.pairId }))
    expect(readiness).toEqual({ ok: false, code: 'E26_CAPABILITY_UNPROVEN' })
  })

  it('lockPairForEffect: only a COMMITTED pair is ready; PARTIALLY_SIGNED is E25_NOT_COMMITTED', async () => {
    pg.requirePostgres('F3 readiness')
    const s = service(); const f = await fresh()
    const p = await s.proposePair(f.proposeInput())
    expect((await prisma.$transaction((tx: any) => svcMod.lockPairForEffect(tx, { pairId: p.pairId }))).readiness).toEqual({ ok: false, code: 'E25_NOT_COMMITTED' })
    await s.signPair(f.makerSign(p.pairId))
    expect((await prisma.$transaction((tx: any) => svcMod.lockPairForEffect(tx, { pairId: p.pairId }))).readiness).toMatchObject({ ok: true, gate: 'COMMITMENT_PAIR_COMMITTED' })
    const byAnchor = await prisma.$transaction((tx: any) => svcMod.lockPairForEffect(tx, { anchorRef: f.commitment.anchorRef }))
    expect(byAnchor.row.id).toBe(p.pairId)
    expect(byAnchor.t).toBeInstanceOf(Date)
    expect((await prisma.$transaction((tx: any) => svcMod.lockPairForEffect(tx, { anchorRef: randomUUID() }))).readiness).toEqual({ ok: false, code: 'E25_COMMITMENT_MISSING' })
  })

  it('T3: an offer revised after the proposal refuses the maker\'s signature (the CURRENT signed state is read at every operation)', async () => {
    pg.requirePostgres('F3 T3')
    const s = service(); const f = await fresh()
    const p = await s.proposePair(f.proposeInput())
    await publishOffer('ACTIVE', true)
    await refusedWith(s.signPair(f.makerSign(p.pairId)), 'E25_OFFER_ENVELOPE_INVALID')
  })

  it('C5: a signature received at or after expiresAt is refused (database clock, exclusive limit)', async () => {
    pg.requirePostgres('F3 C5')
    const s = service(); const f = await fresh({ ttlMs: 20_000 })
    const p = await s.proposePair(f.proposeInput())
    await sleep(Math.max(0, Date.parse(f.commitment.expiresAt) - Date.now()) + 1_000) // until expiresAt has passed
    await refusedWith(s.signPair(f.makerSign(p.pairId)), 'E25_EXPIRED')
    expect((await prisma.commitmentPair.findUnique({ where: { id: p.pairId } })).state).toBe('PARTIALLY_SIGNED')
  })

  it('C3: withdraw x final signature on the same pair - one wins, never both (row lock)', async () => {
    pg.requirePostgres('F3 C3')
    const s = service(); const f = await fresh()
    const p = await s.proposePair(f.proposeInput())
    const proof = sign(svcMod.withdrawProofDigest(f.cd, f.ad), taker)
    const results = await Promise.allSettled([
      s.signPair(f.makerSign(p.pairId)),
      s.withdrawPair({ participantId: takerId, idempotencyKey: randomUUID(), pairId: p.pairId, role: 'taker', proof }),
    ])
    expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1)
    const final = (await prisma.commitmentPair.findUnique({ where: { id: p.pairId } })).state
    expect(['COMMITTED', 'WITHDRAWN']).toContain(final)
    const lost = results.find((r) => r.status === 'rejected') as PromiseRejectedResult
    expect(lost.reason.code).toBe(final === 'COMMITTED' ? 'E25_ANCHOR_ALREADY_COMMITTED' : 'E25_COMMITMENT_SUPERSEDED')
  })

  it('B8: withdraw needs the party\'s proof; after WITHDRAWN no signature is accepted; after COMMITTED no withdrawal', async () => {
    pg.requirePostgres('F3 B8')
    const s = service(); const f = await fresh()
    const p = await s.proposePair(f.proposeInput())
    await refusedWith(s.withdrawPair({ participantId: takerId, idempotencyKey: randomUUID(), pairId: p.pairId, role: 'taker', proof: sign(svcMod.withdrawProofDigest(f.cd, f.ad), stranger) }), 'E25_SIGNATURE_INVALID')
    expect(await s.withdrawPair({ participantId: takerId, idempotencyKey: randomUUID(), pairId: p.pairId, role: 'taker', proof: sign(svcMod.withdrawProofDigest(f.cd, f.ad), taker) })).toMatchObject({ state: 'WITHDRAWN' })
    await refusedWith(s.signPair(f.makerSign(p.pairId)), 'E25_COMMITMENT_SUPERSEDED')
    const g = await fresh(); const q = await s.proposePair(g.proposeInput()); await s.signPair(g.makerSign(q.pairId))
    await refusedWith(s.withdrawPair({ participantId: makerId, idempotencyKey: randomUUID(), pairId: q.pairId, role: 'maker', proof: sign(svcMod.withdrawProofDigest(g.cd, g.ad), maker) }), 'E25_ANCHOR_ALREADY_COMMITTED')
  })

  // ── The database guards themselves, by direct SQL (the service is bypassed on purpose) ───────────────────────
  async function partiallySigned() {
    const f = await fresh(); const p = await service().proposePair(f.proposeInput())
    return { f, id: p.pairId }
  }
  const rawRefused = async (sql: Promise<unknown>) => { await expect(sql).rejects.toThrow() }

  it('K1: COMMITTED without both parties (or for a non-executable capability) is refused by a CHECK', async () => {
    pg.requirePostgres('F3 K1')
    const { f, id } = await partiallySigned()
    await rawRefused(prisma.$executeRaw`UPDATE "commitment_pairs" SET "state" = 'COMMITTED', "committedAnchorRef" = ${f.commitment.anchorRef} WHERE "id" = ${id}`)
  })

  it('K4: a copy or a binding field diverging from the canonical object is refused (and the objects are immutable)', async () => {
    pg.requirePostgres('F3 K4')
    const { id } = await partiallySigned()
    await rawRefused(prisma.$executeRaw`UPDATE "commitment_pairs" SET "rail" = 'MOCK' WHERE "id" = ${id}`)
    await rawRefused(prisma.$executeRaw`UPDATE "commitment_pairs" SET "trade" = jsonb_set("trade", '{amount}', '"0.00600000"') WHERE "id" = ${id}`)
    await rawRefused(prisma.$executeRaw`UPDATE "commitment_pairs" SET "reason" = 'E26_CAPABILITY_UNPROVEN' WHERE "id" = ${id}`)
  })

  it('write-once: a stored signature or stamp cannot be changed or cleared; a pair is never deleted nor truncated', async () => {
    pg.requirePostgres('F3 write-once')
    const { id } = await partiallySigned()
    await rawRefused(prisma.$executeRaw`UPDATE "commitment_pairs" SET "takerTradeSig" = ${'0'.repeat(128)} WHERE "id" = ${id}`)
    await rawRefused(prisma.$executeRaw`UPDATE "commitment_pairs" SET "takerTradeSig" = NULL, "takerArbitrationSig" = NULL, "takerReceivedAt" = NULL WHERE "id" = ${id}`)
    await rawRefused(prisma.$executeRaw`DELETE FROM "commitment_pairs" WHERE "id" = ${id}`)
    await rawRefused(prisma.$executeRaw`TRUNCATE "commitment_pairs"`)
    expect(await prisma.commitmentPair.count({ where: { id } })).toBe(1)
  })

  it('write-once alone: on a non-executable PROPOSED pair (PROPOSED -> PROPOSED is a legal transition) a stored signature still cannot be replaced', async () => {
    pg.requirePostgres('F3 write-once PROPOSED')
    const f = await fresh({ rail: 'WDK_USDT_EVM', capability: 'UNKNOWN' })
    const p = await service().proposePair(f.proposeInput())
    await rawRefused(prisma.$executeRaw`UPDATE "commitment_pairs" SET "takerTradeSig" = ${sign(f.cd, stranger)} WHERE "id" = ${p.pairId}`)
    expect((await prisma.commitmentPair.findUnique({ where: { id: p.pairId } })).takerTradeSig).toBe(f.proposeInput().trade.takerSignature)
  })

  // Sentinel of mutant M8 (no date_trunc), accepted by the GK as an equivalent: a JS Date carries no sub-millisecond, so
  // the driver already truncates. If a driver ever kept microseconds, this identity would break and flag it.
  it('(A) the stored stamp IS the instant the admission used (read once, truncated to the column precision): over 12 operations', async () => {
    pg.requirePostgres('F3 stamp identity')
    const s = service()
    for (let n = 0; n < 6; n++) {
      const f = await fresh(); const pk = randomUUID(); const mk = randomUUID()
      const p = await s.proposePair(f.proposeInput(pk)); await s.signPair(f.makerSign(p.pairId, mk))
      const row = await prisma.commitmentPair.findUnique({ where: { id: p.pairId } })
      const claim = async (key: string) => (await prisma.idempotencyKey.findFirst({ where: { key } })).completedAt.getTime()
      expect([n, row.takerReceivedAt.getTime()]).toEqual([n, await claim(pk)])
      expect([n, row.makerReceivedAt.getTime()]).toEqual([n, await claim(mk)])
    }
  })

  it('(A) stamp window: a maker stamp that is not this transaction\'s database clock (an application-supplied past instant) is refused', async () => {
    pg.requirePostgres('F3 stamp window')
    const { f, id } = await partiallySigned()
    const past = new Date(Date.now() - 60_000)
    await rawRefused(prisma.$executeRaw`UPDATE "commitment_pairs" SET "makerTradeSig" = ${sign(f.cd, maker)}, "makerArbitrationSig" = ${sign(f.ad, maker)},
      "makerReceivedAt" = ${past}, "state" = 'COMMITTED', "committedAnchorRef" = ${f.commitment.anchorRef} WHERE "id" = ${id}`)
  })

  it('(A) stamp window: even a stamp taken from THIS transaction database clock is refused by the trigger once it is >= expiresAt', async () => {
    pg.requirePostgres('F3 stamp expiry')
    const f = await fresh({ ttlMs: 20_000 }); const p = await service().proposePair(f.proposeInput())
    await sleep(Math.max(0, Date.parse(f.commitment.expiresAt) - Date.now()) + 1_000) // until expiresAt has passed
    await rawRefused(prisma.$executeRaw`UPDATE "commitment_pairs" SET "makerTradeSig" = ${sign(f.cd, maker)}, "makerArbitrationSig" = ${sign(f.ad, maker)},
      "makerReceivedAt" = date_trunc('milliseconds', clock_timestamp()), "state" = 'COMMITTED', "committedAnchorRef" = ${f.commitment.anchorRef} WHERE "id" = ${p.pairId}`)
    expect((await prisma.commitmentPair.findUnique({ where: { id: p.pairId } })).state).toBe('PARTIALLY_SIGNED')
  })

  it('B-1: the runtime role may only INSERT/SELECT and UPDATE the signing/state columns; never the canonical pair, never DELETE/TRUNCATE', async () => {
    pg.requirePostgres('F3 B-1 privileges')
    // Only where scripts/db/runtime-grants.sql was applied to THIS database (it records sails_meta.runtime_table_class):
    // roles are cluster-wide, grants are per database. The "restricted runtime role" lane applies it and runs this.
    const [{ applied }] = await prisma.$queryRaw`SELECT (to_regclass('sails_meta.runtime_table_class') IS NOT NULL AND EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'sails_runtime')) AS applied`
    if (!applied) return
    const col = async (c: string) => (await prisma.$queryRaw`SELECT has_column_privilege('sails_runtime', 'public.commitment_pairs', ${c}, 'UPDATE') AS ok`)[0].ok
    const tbl = async (priv: string) => (await prisma.$queryRaw`SELECT has_table_privilege('sails_runtime', 'public.commitment_pairs', ${priv}) AS ok`)[0].ok
    for (const c of ['state', 'committedAnchorRef', 'makerTradeSig', 'makerArbitrationSig', 'makerReceivedAt', 'takerTradeSig', 'takerArbitrationSig', 'takerReceivedAt', 'withdrawnBy', 'withdrawProof']) expect([c, await col(c)]).toEqual([c, true])
    for (const c of ['trade', 'arbitration', 'policy', 'commitmentDigest', 'arbitrationCommitmentDigest', 'anchorRef', 'rail', 'capability', 'reason', 'feePolicyVersionId', 'createdAt']) expect([c, await col(c)]).toEqual([c, false])
    expect([await tbl('SELECT'), await tbl('INSERT'), await tbl('DELETE'), await tbl('TRUNCATE')]).toEqual([true, true, false, false])
  })

  it('terminal: a COMMITTED pair accepts no further UPDATE; a pair is born taker-only (T1)', async () => {
    pg.requirePostgres('F3 terminal')
    const s = service(); const f = await fresh()
    const p = await s.proposePair(f.proposeInput()); await s.signPair(f.makerSign(p.pairId))
    await rawRefused(prisma.$executeRaw`UPDATE "commitment_pairs" SET "state" = 'EXPIRED', "committedAnchorRef" = NULL WHERE "id" = ${p.pairId}`)
    const g = await fresh()
    await rawRefused(prisma.$executeRaw`INSERT INTO "commitment_pairs" ("id","anchorRef","commitmentDigest","arbitrationCommitmentDigest","trade","arbitration","policy","feePolicyVersionId","rail","capability","state","makerTradeSig","makerArbitrationSig","makerReceivedAt")
      VALUES (${randomUUID()}, ${g.commitment.anchorRef}, ${g.cd}, ${g.ad}, ${JSON.stringify(g.commitment)}::jsonb, ${JSON.stringify(g.arbitration)}::jsonb, ${JSON.stringify(g.policy)}::jsonb,
              ${feePolicyVersionId}, 'MULTISIG', 'FIXED_ARBITER_COMMITMENT', 'PARTIALLY_SIGNED', ${sign(g.cd, maker)}, ${sign(g.ad, maker)}, clock_timestamp())`)
  })

  // ── D-1 and "the pair is never partial": a real OS process SIGKILLed at three points of signPair() ───────────
  const WORKER = path.join(__dirname, 'commitmentPairKill.worker.ts')
  async function killAt(point: string, input: unknown): Promise<string> {
    const dir = mkdtempSync(path.join(tmpdir(), 'f3kill-'))
    const child = spawn(process.execPath, ['-r', 'ts-node/register/transpile-only', WORKER], {
      cwd: path.join(__dirname, '..', '..'),
      env: { ...process.env, SYNC_DIR: dir, KILL_AT: point, SIGN_INPUT: JSON.stringify(input), ENABLED_RAILS: JSON.stringify(['MULTISIG', 'WDK_USDT_EVM']) },
      stdio: ['ignore', 'ignore', 'pipe'],
    })
    let stderr = ''
    child.stderr!.on('data', (d: Buffer) => { stderr = (stderr + d.toString()).slice(-5_000) })
    const exited = new Promise<void>((r) => child.on('exit', () => r()))
    for (let i = 0; i < 600 && !existsSync(path.join(dir, 'arrived')); i++) {
      if (child.exitCode !== null) throw new Error(`worker exited before ${point}: ${stderr}`)
      await sleep(100)
    }
    const arrived = JSON.parse(readFileSync(path.join(dir, 'arrived'), 'utf8')).point
    child.kill('SIGKILL')
    await exited
    rmSync(dir, { recursive: true, force: true })
    return arrived
  }

  for (const point of ['after-pair-update', 'after-claim'] as const) {
    it(`SIGKILL inside the transaction (${point}): nothing persists - the pair is unchanged and no claim exists; the retry with the same key commits once`, async () => {
      pg.requirePostgres(`F3 SIGKILL ${point}`)
      const s = service(); const f = await fresh()
      const p = await s.proposePair(f.proposeInput())
      const input = f.makerSign(p.pairId)
      expect(await killAt(point, input)).toBe(point)
      const row = await prisma.commitmentPair.findUnique({ where: { id: p.pairId } })
      expect(row).toMatchObject({ state: 'PARTIALLY_SIGNED', makerTradeSig: null, makerReceivedAt: null, committedAnchorRef: null })
      expect(await prisma.idempotencyKey.count({ where: { key: input.idempotencyKey } })).toBe(0)
      expect(await s.signPair(input)).toMatchObject({ pairId: p.pairId, state: 'COMMITTED' })
      expect(await prisma.idempotencyKey.count({ where: { key: input.idempotencyKey } })).toBe(1)
    })
  }

  it('SIGKILL after COMMIT, before the answer: the effect and its claim both persisted; the retry re-reads the pair (no second effect)', async () => {
    pg.requirePostgres('F3 SIGKILL after-commit')
    const s = service(); const f = await fresh()
    const p = await s.proposePair(f.proposeInput())
    const input = f.makerSign(p.pairId)
    expect(await killAt('after-commit', input)).toBe('after-commit')
    const row = await prisma.commitmentPair.findUnique({ where: { id: p.pairId } })
    expect(row.state).toBe('COMMITTED')
    const stamp = row.makerReceivedAt.getTime()
    expect(await s.signPair(input)).toMatchObject({ pairId: p.pairId, state: 'COMMITTED' })
    expect((await prisma.commitmentPair.findUnique({ where: { id: p.pairId } })).makerReceivedAt.getTime()).toBe(stamp)
    expect(await prisma.idempotencyKey.count({ where: { key: input.idempotencyKey } })).toBe(1)
  })

  /** A worker process running one signPair(); with hold, it waits at `point` until released (a real 2-session barrier). */
  function startWorker(label: string, point: string, input: unknown, hold: boolean) {
    const dir = mkdtempSync(path.join(tmpdir(), `f3-${label}-`))
    const child = spawn(process.execPath, ['-r', 'ts-node/register/transpile-only', WORKER], {
      cwd: path.join(__dirname, '..', '..'),
      env: { ...process.env, SYNC_DIR: dir, KILL_AT: point, HOLD: hold ? '1' : '0', PGAPPNAME: `f3-${label}-${RUN}`, SIGN_INPUT: JSON.stringify(input), ENABLED_RAILS: JSON.stringify(['MULTISIG', 'WDK_USDT_EVM']) },
      stdio: ['ignore', 'ignore', 'pipe'],
    })
    let stderr = ''
    child.stderr!.on('data', (d: Buffer) => { stderr = (stderr + d.toString()).slice(-5_000) })
    const exited = new Promise<void>((r) => child.on('exit', () => r()))
    const waitFile = async (name: string) => {
      for (let i = 0; i < 600 && !existsSync(path.join(dir, name)); i++) {
        if (child.exitCode !== null && !existsSync(path.join(dir, name))) throw new Error(`worker ${label} exited without ${name}: ${stderr}`)
        await sleep(100)
      }
      return readFileSync(path.join(dir, name), 'utf8')
    }
    return {
      arrived: () => waitFile('arrived'),
      release: () => writeFileSync(path.join(dir, 'go'), 'go'),
      /** Ends a held worker that a failed assertion left behind (it would otherwise keep its transaction open). */
      stop: () => { if (child.exitCode === null) child.kill('SIGKILL') },
      result: async () => { await exited; const r = JSON.parse(await waitFile('result')); rmSync(dir, { recursive: true, force: true }); return r },
    }
  }

  it('C2 with a real barrier: session A holds its uncommitted COMMITTED UPDATE; session B, same anchor, is seen WAITING on it; A commits and B loses (M-1b reservation: E25_OFFER_CAPACITY_ANCHOR_RESERVED, before the F3 unique index)', async () => {
    pg.requirePostgres('F3 C2 barrier')
    const s = service(); const anchorRef = await admitTrade()
    const a = await fresh({ anchorRef }), b = await fresh({ anchorRef, ttlMs: 1_700_000 }) // two pairs, different digests, one anchor
    const pa = await s.proposePair(a.proposeInput()); const pb = await s.proposePair(b.proposeInput())
    const A = startWorker('A', 'after-pair-update', a.makerSign(pa.pairId), true)
    expect(JSON.parse(await A.arrived()).point).toBe('after-pair-update')
    const B = startWorker('B', 'none', b.makerSign(pb.pairId), false)
    let waiting = false
    for (let i = 0; i < 300 && !waiting; i++) {
      const [{ n }] = await prisma.$queryRaw`SELECT count(*)::int AS n FROM pg_stat_activity WHERE application_name = ${`f3-B-${RUN}`} AND wait_event_type = 'Lock'`
      waiting = n > 0; if (!waiting) await sleep(50)
    }
    A.release()
    const [ra, rb] = await Promise.all([A.result(), B.result()])
    process.stdout.write(`[evidence] ${JSON.stringify({ label: 'F3 C2 barrier', bWaitedOnA: waiting, a: ra, b: rb })}
`)
    expect(waiting).toBe(true)
    expect(ra).toMatchObject({ ok: true, view: { state: 'COMMITTED' } })
    // M-1b: the capacity reservation (unique per trade anchor) is taken inside the same BEFORE UPDATE chain, ahead of the committedAnchorRef unique index,
    // so the loser now meets E25_OFFER_CAPACITY_ANCHOR_RESERVED. The anchor still ends with exactly ONE COMMITTED pair (asserted below).
    expect(rb).toEqual({ ok: false, code: 'E25_OFFER_CAPACITY_ANCHOR_RESERVED' })
    expect(await prisma.commitmentPair.count({ where: { anchorRef, state: 'COMMITTED' } })).toBe(1)
  })

  /** Session B: a separate real connection that holds the pair row FOR UPDATE until told to write and commit. */
  async function holdRow(pairId: string) {
    const b = new Client({ connectionString: pg.getUrl() }); await b.connect()
    await b.query('BEGIN'); await b.query('SELECT "id" FROM "commitment_pairs" WHERE "id" = $1 FOR UPDATE', [pairId])
    return b
  }
  async function waitForLockWaiter(): Promise<boolean> {
    for (let i = 0; i < 300; i++) {
      const [{ n }] = await prisma.$queryRaw`SELECT count(*)::int AS n FROM pg_stat_activity WHERE wait_event_type = 'Lock' AND query ILIKE '%commitment_pairs%' AND datname = current_database()`
      if (n > 0) return true
      await sleep(50)
    }
    return false
  }

  it('M6 barrier: B holds the pair row and withdraws it while the signPair of A waits on the lock; A then re-reads WITHDRAWN and gets E25_COMMITMENT_SUPERSEDED (never a raw constraint error)', async () => {
    pg.requirePostgres('F3 M6 withdraw barrier')
    const s = service(); const f = await fresh()
    const p = await s.proposePair(f.proposeInput())
    const b = await holdRow(p.pairId)
    const a = s.signPair(f.makerSign(p.pairId)).then(() => null, (e: { code?: string; message?: string }) => e)
    const waited = await waitForLockWaiter()
    await b.query(`UPDATE "commitment_pairs" SET "state" = 'WITHDRAWN', "withdrawnBy" = 'taker', "withdrawProof" = $2 WHERE "id" = $1`, [p.pairId, sign(svcMod.withdrawProofDigest(f.cd, f.ad), taker)])
    await b.query('COMMIT'); await b.end()
    const err = await a
    expect(waited).toBe(true)
    expect(err).toMatchObject({ code: 'E25_COMMITMENT_SUPERSEDED' })
    expect(await prisma.commitmentPair.findUnique({ where: { id: p.pairId } })).toMatchObject({ state: 'WITHDRAWN', makerTradeSig: null, makerReceivedAt: null })
  })

  it('M6 barrier (variant): B completes the maker signature while A, the same role with another key, waits; A gets E25_ROLE_ALREADY_SIGNED', async () => {
    pg.requirePostgres('F3 M6 role barrier')
    const s = service(); const f = await fresh()
    const p = await s.proposePair(f.proposeInput())
    const b = await holdRow(p.pairId)
    const a = s.signPair(f.makerSign(p.pairId)).then(() => null, (e: { code?: string }) => e)
    const waited = await waitForLockWaiter()
    await b.query(`UPDATE "commitment_pairs" SET "makerTradeSig" = $2, "makerArbitrationSig" = $3, "makerReceivedAt" = date_trunc('milliseconds', clock_timestamp()),
      "state" = 'COMMITTED', "committedAnchorRef" = "anchorRef" WHERE "id" = $1`, [p.pairId, sign(f.cd, maker), sign(f.ad, maker)])
    await b.query('COMMIT'); await b.end()
    const err = await a
    expect(waited).toBe(true)
    expect(err).toMatchObject({ code: 'E25_ROLE_ALREADY_SIGNED' })
    expect((await prisma.commitmentPair.findUnique({ where: { id: p.pairId } })).state).toBe('COMMITTED')
  })

  it('D025 anchor: a pair exists only on an E21-admitted trade own Intent - an unknown uuid or an Offer Intent is refused (E25_ANCHOR_NOT_ADMITTED), also on a raw INSERT', async () => {
    pg.requirePostgres('F3 anchor admitted')
    const s = service()
    const offerIntent = await prisma.intent.create({ data: { type: 'OfferIntent', participantId: makerId, moduleId: 'openliquidity', payload: {}, status: 'PENDING' } })
    await prisma.offer.create({ data: { userId: makerId, asset: 'BTC', side: 'SELL', priceUsd: '65000', minAmount: '0.001', maxAmount: '0.01', paymentMethod: 'PIX', intentId: offerIntent.id } })
    for (const anchorRef of [randomUUID(), offerIntent.id]) {
      const f = await fresh({ anchorRef })
      await refusedWith(s.proposePair(f.proposeInput()), 'E25_ANCHOR_NOT_ADMITTED')
      expect(await prisma.commitmentPair.count({ where: { anchorRef } })).toBe(0)
    }
    const g = await fresh({ anchorRef: offerIntent.id })
    await expect(prisma.$executeRaw`INSERT INTO "commitment_pairs" ("id","anchorRef","commitmentDigest","arbitrationCommitmentDigest","trade","arbitration","policy","feePolicyVersionId","rail","capability","state")
      VALUES (${randomUUID()}, ${g.commitment.anchorRef}, ${g.cd}, ${g.ad}, ${JSON.stringify(g.commitment)}::jsonb, ${JSON.stringify(g.arbitration)}::jsonb, ${JSON.stringify(g.policy)}::jsonb,
        ${feePolicyVersionId}, 'MULTISIG', 'FIXED_ARBITER_COMMITMENT', 'PROPOSED')`).rejects.toThrow(/commitment_pairs_anchorRef_fkey/)
  })

  it('D025 anchor: the pair binds to THAT trade - another trade parties, swapped roles, another asset or amount, a COMPLETED/CANCELLED/DISPUTED trade are refused (E25_ANCHOR_MISMATCH)', async () => {
    pg.requirePostgres('F3 anchor parties')
    const s = service()
    const others = [
      await admitTrade({ sellerId: strangerId }),            // a trade of other people (stranger sells to the taker)
      await admitTrade({ sellerId: takerId, buyerId: makerId }), // the same two people, roles swapped
      await admitTrade({ asset: 'LIQUID_BTC' }),
      await admitTrade({ amount: '0.006' }),
      await admitTrade({ amount: '0.00500001' }),               // numeric, not text: 8 decimals compared exactly
      await admitTrade({ status: 'CANCELLED' }),
      await admitTrade({ status: 'COMPLETED' }),
      await admitTrade({ status: 'DISPUTED' }),                  // the pair precedes escrow and dispute
    ]
    for (const anchorRef of others) {
      const f = await fresh({ anchorRef })
      await refusedWith(s.proposePair(f.proposeInput()), 'E25_ANCHOR_MISMATCH')
      expect(await prisma.commitmentPair.count({ where: { anchorRef } })).toBe(0)
    }
    const ok = await fresh({ anchorRef: await admitTrade({ amount: '0.00500000', status: 'ACTIVE' }) }) // control: same value, other text form, live
    await expect(s.proposePair(ok.proposeInput())).resolves.toMatchObject({ state: 'PARTIALLY_SIGNED' })
  })

  // D-1 envelope window (GK_spec_teste_barreira_atomicidade). signPair reads the offer's latest signed envelope OUTSIDE
  // its transaction, then admits and writes COMMITTED inside it. A newer envelope (a tombstone or a revision) of the
  // same offer, ingested and committed between the two, is not seen. W1/W2 CHARACTERIZE that documented residual under
  // the current design (they assert COMMITTED); they are not a security property. Production code is unchanged.
  async function newOffer() {
    logicalOfferId = `f3-offer-${RUN}-${randomUUID().slice(0, 6)}`; revision = 1
    await publishOffer('ACTIVE')
  }
  const latestOf = async () => {
    const l = await offerRepo.getLatest(hex(maker.publicKey), logicalOfferId)
    return { revision: l?.row?.revision ?? null, status: l?.row?.status ?? l?.status ?? null }
  }
  /** Sessions of the worker inside a transaction (or running a statement): none may exist at the before-tx barrier. */
  const workerBusy = async (label: string): Promise<number> => {
    const [{ n }] = await prisma.$queryRaw`SELECT count(*)::int AS n FROM pg_stat_activity
      WHERE application_name = ${`f3-${label}-${RUN}`} AND state IN ('active', 'idle in transaction', 'idle in transaction (aborted)')`
    return n
  }
  const reservationsOf = (pairId: string) => prisma.offerCapacityReservation.count({ where: { commitmentPairId: pairId } })

  for (const variant of ['tombstone', 'revision'] as const) {
    const id = variant === 'tombstone' ? 'W1' : 'W2'
    it(`D-1 window (documented residual): ${id}, a ${variant === 'tombstone' ? 'tombstone' : 'newer active revision'} committed between signPair's envelope read and its transaction is not seen; the pair still COMMITS`, async () => {
      pg.requirePostgres(`D-1 ${id}`)
      await newOffer()
      const s = service(); const f = await fresh()
      const p = await s.proposePair(f.proposeInput())
      const label = `d1${id}`
      const W = startWorker(label, 'before-tx', f.makerSign(p.pairId), true)
      // A failed assertion below must not leave the held worker alive with an open transaction (it would hang the lane).
      try {
      const arrived = JSON.parse(await W.arrived())
      // The barrier is in the window: the envelope was read once (r1, ACTIVE), and no transaction of the worker is open.
      expect(arrived).toMatchObject({ point: 'before-tx', getLatestCalls: 1, revisionsRead: [1], statusesRead: ['ACTIVE'] })
      const busyAtBarrier = await workerBusy(label)
      expect(busyAtBarrier).toBe(0)
      // Session B (this process): ingest and COMMIT the newer envelope; it is the latest before the worker resumes.
      if (variant === 'tombstone') await publishOffer('CANCELLED', true)
      else await publishOffer('ACTIVE', true, '66000.00000000')
      const latestAtRelease = await latestOf()
      expect(latestAtRelease).toEqual({ revision: 2, status: variant === 'tombstone' ? 'CANCELLED' : 'ACTIVE' })
      W.release()
      const result = await W.result()
      const reservations = await reservationsOf(p.pairId)
      const pairState = (await prisma.commitmentPair.findUnique({ where: { id: p.pairId } })).state
      process.stdout.write(`[evidence] ${JSON.stringify({ label: `D-1 ${id}`, arrived, busyAtBarrier, latestAtRelease, result, reservations, pairState })}
`)
      expect(result).toMatchObject({ ok: true, view: { state: 'COMMITTED' }, afterTxEnvelopeRead: false })
      expect(pairState).toBe('COMMITTED')
      expect(reservations).toBe(1)
      } finally { W.stop() }
    }, 120_000) // below the file's 300 s and far below the job timeout: a stuck barrier fails fast, it never hangs the lane
  }

  it("D-1 window control W0: the tombstone committed BEFORE signPair starts is seen; the maker signature is refused and nothing is reserved", async () => {
    pg.requirePostgres('D-1 W0')
    await newOffer()
    const s = service(); const f = await fresh()
    const p = await s.proposePair(f.proposeInput())
    await publishOffer('CANCELLED', true)
    const latestBefore = await latestOf()
    expect(latestBefore).toEqual({ revision: 2, status: 'CANCELLED' })
    const W = startWorker('d1W0', 'none', f.makerSign(p.pairId), false)
    const result = await W.result()
    const reservations = await reservationsOf(p.pairId)
    const pairState = (await prisma.commitmentPair.findUnique({ where: { id: p.pairId } })).state
    process.stdout.write(`[evidence] ${JSON.stringify({ label: 'D-1 W0', latestBefore, result, reservations, pairState })}
`)
    expect(result).toMatchObject({ ok: false, code: 'E25_OFFER_ENVELOPE_INVALID' })
    expect(pairState).toBe('PARTIALLY_SIGNED')
    expect(reservations).toBe(0)
  })

  // Only if the CTO chooses B or C, in the same PR as the production change (GK spec §3/§4):
  it.todo("D-1 W3 (design B only): HOLD at after-tx-envelope-read, ingest the tombstone, release: COMMITTED under READ COMMITTED (B narrows the window, does not close it)")
  it.todo("D-1 W1/W2 under design B (re-read getLatest inside the transaction): refused (E25_OFFER_ENVELOPE_INVALID or equivalent), 0 reservations; the mutant 'revert to A' leaves W1 red")
  it.todo("D-1 W1/W2 under design C (serialize ingest and COMMITTED per offer): one order only, never both; never 'tombstone committed before the pair commit' together with 'pair COMMITTED' (by real commit order)")
})

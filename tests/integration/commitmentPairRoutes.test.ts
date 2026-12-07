/**
 * E25/E26 F4 against real PostgreSQL: the node's canonical terms, the taker's proposal, the maker's signature, reads and
 * withdrawal, only for the trade's parties (docs/E25_COMMITMENT_PAIR_API.md). MULTISIG on regtest with a ruling key, the
 * signed-Offer journey on. Signatures are real Ed25519 over the real digests, made the way a device does.
 */
import { randomUUID, randomBytes } from 'crypto'
import nacl from 'tweetnacl'
import { createPostgresIntegrationHarness } from './postgresTestHarness'
import { closeTestRedis } from './identityTestHelpers'

const hex = (b: Uint8Array) => Buffer.from(b).toString('hex')
const RULING = nacl.sign.keyPair()

describe('commitment pair routes (real PostgreSQL)', () => {
  jest.setTimeout(180_000)
  const pg = createPostgresIntegrationHarness()
  const saved = { ...process.env }
  let prisma: any, tradeService: any, terms: typeof import('../../src/modules/open-p2p/commitment-terms')
  let tc: any, ac: any, env: any, cap: any, svc: any
  let createdPolicyId: string | undefined
  let app: any, redis: any

  beforeAll(async () => {
    // Set before the product is loaded: config is read at import time.
    Object.assign(process.env, { MOCK_ESCROW: 'true', REQUIRE_SIGNED_OFFER: 'true', MULTISIG_NETWORK: 'regtest', ARBITER_RULING_PUBLIC_KEY: hex(RULING.publicKey) })
    await pg.probe()
    if (!pg.isAvailable()) return
    ;({ prisma } = require('../../src/common/database'))
    ;({ tradeService } = require('../../src/modules/open-p2p/trade.service'))
    const { intentEngine } = require('../../src/core/intent-engine')
    intentEngine.registerHandler(require('../../src/modules/open-p2p/intent-handler').OpenP2PTradeIntentHandler)
    terms = require('../../src/modules/open-p2p/commitment-terms')
    tc = require('../../src/modules/open-p2p/trade-commitment')
    ac = require('../../src/modules/open-p2p/arbitration-commitment')
    env = require('../../src/modules/open-liquidity/offer-envelope.service')
    cap = require('../../src/modules/open-liquidity/offer-capacity-declaration')
    svc = require('../../src/modules/open-p2p/commitment-pair.service')
    ;({ redis } = require('../../src/common/redis'))
    app = await require('../../src/app').buildApp({ registerSwaggerUi: false })
    await app.ready()
    const { feePolicyService } = require('../../src/modules/open-settlement/fee-policy.service')
    if (!(await feePolicyService.findLivePolicyForRail('MULTISIG'))) {
      createdPolicyId = (await prisma.feePolicyVersion.create({ data: { label: `e25-${randomUUID().slice(0, 8)}`, railScope: 'MULTISIG', status: 'PUBLISHED', publishedAt: new Date(), protocolFeeRate: '0.004', payerModel: 'SELLER_PAYS', economicBasis: 'SELLER_DELIVERED_VALUE', requiredConfirmations: 2, createdBy: 'test' } })).id
    }
  })
  afterAll(async () => {
    process.env = saved
    await app?.close()
    // The lane shares one database: a live MULTISIG policy left behind would be committed to by later suites' escrows.
    if (createdPolicyId) await prisma.feePolicyVersion.update({ where: { id: createdPolicyId }, data: { status: 'RETIRED', retiredAt: new Date() } })
    if (prisma) await prisma.$disconnect()
    await closeTestRedis()
  })

  const sign = (digest: string, k: nacl.SignKeyPair) => hex(nacl.sign.detached(new Uint8Array(Buffer.from(digest, 'hex')), k.secretKey))

  /** A BTC SELL Offer with a signed revision and a capacity, and a trade a taker accepted on that revision. */
  /** A BTC SELL Offer with a signed revision 1 (maxAmount 1). */
  async function signedOffer() {
    const maker = nacl.sign.keyPair(), taker = nacl.sign.keyPair(), stranger = nacl.sign.keyPair()
    const user = (k: nacl.SignKeyPair) => prisma.user.create({ data: { publicKey: hex(k.publicKey), displayName: `u-${randomUUID()}` } })
    const [m, t, s] = [await user(maker), await user(taker), await user(stranger)]
    const offer = await prisma.offer.create({ data: { userId: m.id, asset: 'BTC', side: 'SELL', priceUsd: '100', minAmount: '0.001', maxAmount: '1', paymentMethod: 'PIX' } })
    const now = new Date().toISOString()
    const content: any = {
      logicalOfferId: offer.id, ownerPublicKey: m.publicKey, asset: 'BTC', side: 'SELL', priceUsd: '100.00000000', minAmount: '0.00100000',
      maxAmount: '1.00000000', paymentMethod: 'PIX', revision: 1, createdAt: now, revisedAt: now, expiresAt: new Date(Date.now() + 3_600_000).toISOString(), status: 'ACTIVE',
    }
    const { id: envelopeId, contentDigest } = await env.publishOfferEnvelope(m.id, offer.id, { ...content, signature: require('../../src/modules/open-liquidity/offer-envelope').signOfferEnvelope(content, hex(maker.secretKey)) })
    return { maker, taker, stranger, m, t, s, offer, envelopeId, contentDigest }
  }

  /**
   * The owner declares capacity through the real HTTP route, as a device does. V2 by default: bound to revision 1, exactly
   * its maxAmount. `capacityOver` changes signed fields; `extraBody` adds unsigned keys to the request body.
   */
  async function declareCapacity(o: Awaited<ReturnType<typeof signedOffer>>, capacityOver: Record<string, unknown> = {}, extraBody: Record<string, unknown> = {}) {
    const decl: any = { ownerPublicKey: o.m.publicKey, logicalOfferId: o.offer.id, asset: 'BTC', capacityTotal: '1.00000000', capacityRevision: 1, networkId: 'regtest', issuedAt: new Date().toISOString(), offerEnvelopeDigest: o.contentDigest, offerRevision: 1, ...capacityOver }
    const token = `e25-${randomUUID()}`
    await redis.set(`auth:session:${token}`, o.m.id, 'EX', 600)
    const { logicalOfferId: _offerId, ...body } = decl
    return app.inject({ method: 'POST', url: `/v1/liquidity/offers/${o.offer.id}/capacity`, headers: { authorization: `Bearer ${token}` }, payload: { ...body, signature: cap.signOfferCapacity(decl, hex(o.maker.secretKey)), ...extraBody } })
  }

  async function acceptedTrade(capacityOver: Record<string, unknown> = {}) {
    const o = await signedOffer()
    const { maker, taker, stranger, m, t, s, offer, envelopeId } = o
    expect((await declareCapacity(o, capacityOver)).statusCode).toBe(200)
    const trade = await tradeService.createTrade({ offerId: offer.id, counterpartyId: t.id, amount: '0.005', acceptedEnvelopeId: envelopeId })
    return { maker, taker, stranger, makerId: m.id, takerId: t.id, strangerId: s.id, tradeId: trade.id as string, envelopeId }
  }

  /** What a device does with the node's terms: fill the destination digest, compute both digests, sign. */
  function signTerms(x: any, k: nacl.SignKeyPair, over: Record<string, unknown> = {}, arbOver: Record<string, unknown> = {}) {
    const instruction = { method: 'PIX', fields: { keyType: 'EVP', key: randomUUID() } }
    const commitment = { ...x.trade, paymentDestinationDigest: tc.paymentDestinationDigestV1(hex(randomBytes(32)), instruction), ...over }
    const cd = tc.hashTradeCommitment(commitment)
    const arbitration = { ...x.arbitration.commitment, commitmentDigest: cd, ...arbOver }
    const ad = ac.hashArbitrationCommitment(arbitration)
    return { cd, ad, body: { idempotencyKey: randomUUID(), trade: { commitment, declaredDigest: cd, takerSignature: sign(cd, k) }, arbitration: { commitment: arbitration, declaredDigest: ad, takerSignature: sign(ad, k) } } }
  }

  it("the journey: terms, the taker proposes, the maker signs (a role in the body cannot override the session's), COMMITTED; an escrow binds to the pair", async () => {
    pg.requirePostgres('journey')
    const f = await acceptedTrade()
    const x: any = await terms.commitmentTerms(f.tradeId, f.takerId)
    expect(x.trade).toMatchObject({ commitmentVersion: 2, rail: 'MULTISIG', network: 'regtest', amount: '0.00500000', makerPublicKey: hex(f.maker.publicKey), takerPublicKey: hex(f.taker.publicKey) })
    expect(Date.parse(x.trade.expiresAt) - Date.parse(x.trade.proposedAt)).toBe(terms.COMMITMENT_PENDING_MS)
    expect(x.arbitration.commitment.arbiterRef).toBe(hex(RULING.publicKey))
    expect(x.arbitration.policy).toEqual(terms.ARBITRATION_POLICIES.MULTISIG)
    expect(x.offerEnvelope.logicalOfferId).toBeTruthy()

    const s = signTerms(x, f.taker)
    const proposed = await terms.proposeCommitmentPair(f.tradeId, f.takerId, s.body as any)
    expect(proposed.state).toBe('PARTIALLY_SIGNED')
    expect((await terms.proposeCommitmentPair(f.tradeId, f.takerId, s.body as any)).pairId).toBe(proposed.pairId) // replay

    const [listed] = await terms.listCommitmentPairs(f.tradeId, f.makerId)
    expect(listed).toMatchObject({ pairId: proposed.pairId, signed: { maker: false, taker: true }, expiresAt: x.trade.expiresAt })
    // A role or participant smuggled into the body never overrides the server-derived ones (the route's schema refuses them too).
    const smuggled = { role: 'taker', participantId: f.takerId, pairId: 'another' }
    const committed = await terms.signCommitmentPair(proposed.pairId, f.makerId, { ...smuggled, idempotencyKey: randomUUID(), tradeSignature: sign(s.cd, f.maker), arbitrationSignature: sign(s.ad, f.maker) } as any)
    expect(committed).toMatchObject({ state: 'COMMITTED', executable: true })
    expect((await prisma.escrow.create({ data: { tradeId: f.tradeId, type: 'MULTISIG', lockedAmount: '0.005', asset: 'BTC', commitmentPairId: proposed.pairId } })).id).toBeTruthy()
    await expect(terms.withdrawCommitmentPair(proposed.pairId, f.takerId, { idempotencyKey: randomUUID(), proof: sign(svc.withdrawProofDigest(s.cd, s.ad), f.taker) }))
      .rejects.toMatchObject({ code: 'E25_ANCHOR_ALREADY_COMMITTED' })
  })

  it("a correctly signed ruling from another registered arbiter is refused on a pair-bound escrow; the committed arbiter key passes that check", async () => {
    pg.requirePostgres('arbiterRef')
    const f = await acceptedTrade()
    const s = signTerms(await terms.commitmentTerms(f.tradeId, f.takerId), f.taker)
    const { pairId } = await terms.proposeCommitmentPair(f.tradeId, f.takerId, s.body as any)
    await terms.signCommitmentPair(pairId, f.makerId, { idempotencyKey: randomUUID(), tradeSignature: sign(s.cd, f.maker), arbitrationSignature: sign(s.ad, f.maker) } as any)
    const txLockId = randomBytes(32).toString('hex') // the outpoint is unique across the shared database
    const escrow = await prisma.escrow.create({ data: { tradeId: f.tradeId, type: 'MULTISIG', status: 'DISPUTED', lockedAmount: '0.005', asset: 'BTC', commitmentPairId: pairId, txLockId, txLockVout: 0 } })
    const other = nacl.sign.keyPair()
    const arbiter = async (k: nacl.SignKeyPair) => (await prisma.user.create({ data: { publicKey: hex(k.publicKey), displayName: `arb-${randomUUID()}` } })).id
    const [otherId, committedId] = [await arbiter(other), await arbiter(RULING)]
    const dispute = await prisma.dispute.create({ data: { tradeId: f.tradeId, escrowId: escrow.id, openedBy: f.takerId, reason: 'r', arbiterId: otherId } })
    const { DisputeService } = require('../../src/modules/open-settlement/dispute.service')
    const disputeService = new DisputeService({} as any) // resolveDispute reads no provider before the checks under test
    const { signAuthorityDecision } = require('../../src/modules/open-settlement/arbitration-authority')
    const rule = (id: string, k: nacl.SignKeyPair) => {
      const issuedAt = new Date().toISOString()
      const payload = { disputeId: dispute.id, escrowId: escrow.id, appealRound: 0, authorityId: id, outcome: 'REFUND', buyerBps: null, issuedAt, version: 2, outpoint: `${txLockId}:0` }
      return disputeService.resolveDispute(dispute.id, id, 'REFUND', undefined, undefined, undefined, signAuthorityDecision(payload, k.secretKey), issuedAt, 2)
    }

    await expect(rule(otherId, other)).rejects.toThrow(/not the arbiter key committed/)
    expect(await prisma.dispute.findUnique({ where: { id: dispute.id } })).toMatchObject({ status: 'OPENED', ruling: null, authoritySignature: null })

    await prisma.dispute.update({ where: { id: dispute.id }, data: { arbiterId: committedId } })
    const outcome = await rule(committedId, RULING).catch((e: Error) => e)
    expect(String((outcome as Error)?.message)).not.toMatch(/not the arbiter key committed/)
  })

  describe("the maker's capacity declaration must be V2, for the accepted revision, exactly its maximum, before the pair concludes", () => {
    const cases: Array<[string, Record<string, unknown>, string]> = [
      ["refuses a declaration made for another Offer revision", { offerRevision: 2 }, 'offerRevision'],
      ["refuses a declaration bound to another envelope digest", { offerEnvelopeDigest: 'ee'.repeat(32) }, 'offerEnvelopeDigest'],
      ["refuses a capacity above the revision's maxAmount", { capacityTotal: '1.00000001' }, 'capacityTotal'],
      ["refuses a capacity below the revision's maxAmount", { capacityTotal: '0.99999999' }, 'capacityTotal'],
      ["refuses a V1 declaration, with no fallback", { offerEnvelopeDigest: undefined, offerRevision: undefined }, 'version'],
    ]
    it.each(cases)("%s", async (_title, capacityOver, field) => {
      pg.requirePostgres('capacity')
      const f = await acceptedTrade(capacityOver)
      const s = signTerms(await terms.commitmentTerms(f.tradeId, f.takerId), f.taker)
      const { pairId } = await terms.proposeCommitmentPair(f.tradeId, f.takerId, s.body as any)
      // The maker signs through the real HTTP route, as a device does.
      const token = `e25-${randomUUID()}`
      await redis.set(`auth:session:${token}`, f.makerId, 'EX', 600)
      const res = await app.inject({ method: 'POST', url: `/v1/openp2p/commitment-pairs/${pairId}/sign`, headers: { authorization: `Bearer ${token}` }, payload: { idempotencyKey: randomUUID(), tradeSignature: sign(s.cd, f.maker), arbitrationSignature: sign(s.ad, f.maker) } })
      expect(res.statusCode).toBe(409)
      expect(JSON.parse(res.body)).toMatchObject({ error: 'E25_OFFER_CAPACITY_UNBOUND', details: { field } })
      expect(await prisma.commitmentPair.findUnique({ where: { id: pairId } })).toMatchObject({ state: 'PARTIALLY_SIGNED', makerTradeSig: null })
      expect(await prisma.offerCapacityReservation.count({ where: { commitmentPairId: pairId } })).toBe(0)
    })
  })

  describe("POST /v1/liquidity/offers/:logicalOfferId/capacity", () => {
    const stored = (o: Awaited<ReturnType<typeof signedOffer>>) =>
      prisma.offerCapacity.findUnique({ where: { ownerPublicKey_logicalOfferId: { ownerPublicKey: o.m.publicKey, logicalOfferId: o.offer.id } } })

    it("accepts a signed V2 declaration and persists its offerEnvelopeDigest and offerRevision", async () => {
      pg.requirePostgres('capacity route')
      const o = await signedOffer()
      const res = await declareCapacity(o)
      expect(res.statusCode).toBe(200)
      expect((await stored(o))?.declaration).toMatchObject({ offerEnvelopeDigest: o.contentDigest, offerRevision: 1, capacityTotal: '1.00000000' })
    })

    it("refuses a V2 body with an unknown key, and one with only one of the two V2 fields; nothing is stored", async () => {
      pg.requirePostgres('capacity route')
      const o = await signedOffer()
      expect((await declareCapacity(o, {}, { note: 'x' })).statusCode).toBe(400)
      expect((await declareCapacity(o, { offerRevision: undefined })).statusCode).toBe(400)
      expect(await stored(o)).toBeNull()
    })

    it("keeps V1 as before: a V1 declaration is accepted, an unknown key is still ignored, and no V2 field is stored", async () => {
      pg.requirePostgres('capacity route')
      const o = await signedOffer()
      const res = await declareCapacity(o, { offerEnvelopeDigest: undefined, offerRevision: undefined }, { note: 'x' })
      expect(res.statusCode).toBe(200)
      const declaration = (await stored(o))?.declaration as Record<string, unknown>
      expect(declaration).toMatchObject({ capacityTotal: '1.00000000', capacityRevision: 1 })
      expect(declaration).not.toHaveProperty('offerEnvelopeDigest')
      expect(declaration).not.toHaveProperty('note')
    })
  })

  it("only the trade's parties: everyone else reads 404 on terms, list, sign and withdraw", async () => {
    pg.requirePostgres('parties only')
    const f = await acceptedTrade()
    const x: any = await terms.commitmentTerms(f.tradeId, f.takerId)
    const { pairId } = await terms.proposeCommitmentPair(f.tradeId, f.takerId, signTerms(x, f.taker).body as any)
    const sig = 'ab'.repeat(64)
    for (const call of [
      () => terms.commitmentTerms(f.tradeId, f.strangerId),
      () => terms.listCommitmentPairs(f.tradeId, f.strangerId),
      () => terms.signCommitmentPair(pairId, f.strangerId, { idempotencyKey: randomUUID(), tradeSignature: sig, arbitrationSignature: sig }),
      () => terms.withdrawCommitmentPair(pairId, f.strangerId, { idempotencyKey: randomUUID(), proof: sig }),
    ]) await expect(call()).rejects.toMatchObject({ statusCode: 404 })
  })

  it("refuses a V1 commitment, a pending window over 15 minutes, another arbiter key, another network than the node's, the maker as proposer, and writes nothing", async () => {
    pg.requirePostgres('refusals')
    const f = await acceptedTrade()
    const x: any = await terms.commitmentTerms(f.tradeId, f.takerId)
    const long = new Date(Date.parse(x.trade.proposedAt) + terms.COMMITMENT_PENDING_MS + 1).toISOString()
    const v1 = { ...x.trade }; delete v1.commitmentVersion
    const cases: Array<[any, string]> = [
      [signTerms({ ...x, trade: v1 }, f.taker).body, 'E25_COMMITMENT_VERSION_REQUIRED'],
      [signTerms(x, f.taker, { expiresAt: long }, { expiresAt: long }).body, 'E25_NONCANONICAL_FIELD'],
      [signTerms(x, f.taker, {}, { arbiterRef: hex(nacl.sign.keyPair().publicKey) }).body, 'E26_ARBITER_REF_INVALID'],
    ]
    for (const [body, code] of cases) await expect(terms.proposeCommitmentPair(f.tradeId, f.takerId, body)).rejects.toMatchObject({ code })
    // Another network than the node's, even signed by the taker over a well-formed commitment.
    await expect(terms.proposeCommitmentPair(f.tradeId, f.takerId, signTerms(x, f.taker, { network: 'bitcoin-testnet' }).body as any))
      .rejects.toMatchObject({ code: 'E25_NONCANONICAL_FIELD', details: { field: 'network' } })
    await expect(terms.proposeCommitmentPair(f.tradeId, f.makerId, signTerms(x, f.maker).body as any)).rejects.toMatchObject({ code: 'E25_NOT_A_PARTY' })
    const anchor = (await prisma.trade.findUnique({ where: { id: f.tradeId } })).tradeIntentId
    expect(await prisma.commitmentPair.count({ where: { anchorRef: anchor } })).toBe(0)
  })

  it("withdraw before COMMITTED; a superseded accepted revision refuses new terms", async () => {
    pg.requirePostgres('withdraw and superseded')
    const f = await acceptedTrade()
    const x: any = await terms.commitmentTerms(f.tradeId, f.takerId)
    const s = signTerms(x, f.taker)
    const { pairId } = await terms.proposeCommitmentPair(f.tradeId, f.takerId, s.body as any)
    const withdrawn = await terms.withdrawCommitmentPair(pairId, f.makerId, { idempotencyKey: randomUUID(), proof: sign(svc.withdrawProofDigest(s.cd, s.ad), f.maker) })
    expect(withdrawn.state).toBe('WITHDRAWN')

    const row = await prisma.offerEnvelope.findUnique({ where: { id: f.envelopeId } })
    const c: any = { ...require('../../src/modules/open-liquidity/offer-envelope-repository').offerEnvelopeRepository.reconstructSignedEnvelope(row), revision: 2 }
    delete c.signature
    await env.publishOfferEnvelope(f.makerId, row.logicalOfferId, { ...c, signature: require('../../src/modules/open-liquidity/offer-envelope').signOfferEnvelope(c, hex(f.maker.secretKey)) })
    await expect(terms.commitmentTerms(f.tradeId, f.takerId)).rejects.toMatchObject({ code: 'E25_OFFER_ENVELOPE_INVALID' })
  })

  it("a revision published after the proposal and before COMMITTED: the maker's signature cannot close the pair on the old revision", async () => {
    pg.requirePostgres('republish before COMMITTED')
    const f = await acceptedTrade()
    const x: any = await terms.commitmentTerms(f.tradeId, f.takerId)
    const s = signTerms(x, f.taker)
    const { pairId } = await terms.proposeCommitmentPair(f.tradeId, f.takerId, s.body as any)

    const row = await prisma.offerEnvelope.findUnique({ where: { id: f.envelopeId } })
    const c: any = { ...require('../../src/modules/open-liquidity/offer-envelope-repository').offerEnvelopeRepository.reconstructSignedEnvelope(row), revision: 2 }
    delete c.signature
    await env.publishOfferEnvelope(f.makerId, row.logicalOfferId, { ...c, signature: require('../../src/modules/open-liquidity/offer-envelope').signOfferEnvelope(c, hex(f.maker.secretKey)) })

    await expect(terms.signCommitmentPair(pairId, f.makerId, { idempotencyKey: randomUUID(), tradeSignature: sign(s.cd, f.maker), arbitrationSignature: sign(s.ad, f.maker) }))
      .rejects.toMatchObject({ statusCode: 409 })
    expect((await prisma.commitmentPair.findUnique({ where: { id: pairId } })).state).not.toBe('COMMITTED')
    // Going on needs a new explicit acceptance: the trade's terms stay refused, so nothing signed is carried over.
    await expect(terms.commitmentTerms(f.tradeId, f.takerId)).rejects.toMatchObject({ code: 'E25_OFFER_ENVELOPE_INVALID' })
  })

  it("the database binds version and tag: V2 with the v1 tag, V1 with the v2 tag, a string or other version are refused", async () => {
    pg.requirePostgres('K4 version and tag')
    const f = await acceptedTrade()
    const x: any = await terms.commitmentTerms(f.tradeId, f.takerId)
    const { pairId } = await terms.proposeCommitmentPair(f.tradeId, f.takerId, signTerms(x, f.taker).body as any)
    const row = await prisma.commitmentPair.findUnique({ where: { id: pairId } })
    const { trade, arbitration } = row
    const noVersion = { ...trade }; delete noVersion.commitmentVersion
    const cases: Array<[any, string]> = [
      [trade, 'sails-trade-commitment-v1'],
      [noVersion, 'sails-trade-commitment-v2'],
      [{ ...trade, commitmentVersion: '2' }, 'sails-trade-commitment-v2'],
      [{ ...trade, commitmentVersion: 3 }, 'sails-trade-commitment-v2'],
    ]
    for (const [i, [t, tag]] of cases.entries()) {
      // A PROPOSED copy without signatures and with digests of its own, so only the CHECK decides.
      const digest = String(i).repeat(64)
      await expect(prisma.commitmentPair.create({ data: {
        anchorRef: row.anchorRef, commitmentDigest: digest, arbitrationCommitmentDigest: 'f'.repeat(63) + i, trade: t,
        arbitration: { ...arbitration, commitmentDigest: digest, commitmentDomainTag: tag }, policy: row.policy, feePolicyVersionId: row.feePolicyVersionId,
        rail: row.rail, capability: row.capability, state: 'PROPOSED',
      } })).rejects.toThrow(/commitment_pairs_k4_binding_check/)
    }
  })
})

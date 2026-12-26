/**
 * BTC journey: a trade accepts only an owner-signed revision of the Offer (real PostgreSQL, REQUIRE_SIGNED_OFFER on).
 * The taker's path end to end: the owner publishes a signed envelope, the taker reads it, verifies it with the SDK and
 * sends the id of the revision it showed. Refused, with no trade and no Intent written: no revision, a revision of
 * another Offer, a superseded revision. Offers of other assets keep today's admission. Discovery shows a taker only BTC
 * Offers with such a revision; the owner still sees the pending one.
 */
import { randomUUID } from 'crypto'
import nacl from 'tweetnacl'
import { createPostgresIntegrationHarness } from './postgresTestHarness'
import { verifyOfferEnvelope } from '../../packages/sails-sdk/src/modules/offer-envelope'

describe('signed Offer required for BTC trades (real PostgreSQL)', () => {
  jest.setTimeout(180_000)
  const pg = createPostgresIntegrationHarness()
  let prisma: any, tradeService: any, liquidityRouter: any, envelopes: typeof import('../../src/modules/open-liquidity/offer-envelope.service')
  let sign: typeof import('../../src/modules/open-liquidity/offer-envelope').signOfferEnvelope
  const saved = process.env.REQUIRE_SIGNED_OFFER

  beforeAll(async () => {
    process.env.MOCK_ESCROW = 'true'
    process.env.REQUIRE_SIGNED_OFFER = 'true' // set before the product is loaded: config is read at import time
    await pg.probe()
    if (!pg.isAvailable()) return
    ;({ prisma } = require('../../src/common/database'))
    ;({ tradeService } = require('../../src/modules/open-p2p/trade.service'))
    ;({ liquidityRouter } = require('../../src/modules/open-liquidity/liquidity.service'))
    const { intentEngine } = require('../../src/core/intent-engine')
    intentEngine.registerHandler(require('../../src/modules/open-p2p/intent-handler').OpenP2PTradeIntentHandler)
    envelopes = require('../../src/modules/open-liquidity/offer-envelope.service')
    sign = require('../../src/modules/open-liquidity/offer-envelope').signOfferEnvelope
  })
  afterAll(async () => {
    if (saved === undefined) delete process.env.REQUIRE_SIGNED_OFFER
    else process.env.REQUIRE_SIGNED_OFFER = saved
    if (prisma) await prisma.$disconnect()
  })

  const hex = (b: Uint8Array) => Buffer.from(b).toString('hex')

  async function maker(asset = 'BTC') {
    const kp = nacl.sign.keyPair()
    const user = await prisma.user.create({ data: { publicKey: hex(kp.publicKey), displayName: `maker-${randomUUID()}` } })
    const offer = await prisma.offer.create({ data: { userId: user.id, asset, side: 'SELL', priceUsd: '100', minAmount: '0.001', maxAmount: '1', paymentMethod: 'PIX' } })
    const publish = async (over: Record<string, unknown> = {}) => {
      const now = new Date().toISOString()
      const content: any = {
        logicalOfferId: offer.id, ownerPublicKey: hex(kp.publicKey), asset, side: 'SELL', priceUsd: '100.00000000',
        minAmount: '0.00100000', maxAmount: '1.00000000', paymentMethod: 'PIX', revision: 1, createdAt: now, revisedAt: now,
        expiresAt: new Date(Date.now() + 3_600_000).toISOString(), status: 'ACTIVE', ...over,
      }
      return envelopes.publishOfferEnvelope(user.id, offer.id, { ...content, signature: sign(content, hex(kp.secretKey)) })
    }
    return { user, offer, publish }
  }
  const taker = () => prisma.user.create({ data: { publicKey: hex(nacl.sign.keyPair().publicKey) } })
  const nothingWritten = async (offerId: string) => {
    expect(await prisma.trade.count({ where: { offerId } })).toBe(0)
  }

  it("the taker's path: read the signed revision, verify it with the SDK, accept that revision", async () => {
    pg.requirePostgres('signed offer accepted')
    const m = await maker()
    await m.publish()
    const latest: any = await envelopes.latestOfferEnvelope(m.offer.id)
    expect(latest.status).toBe('RESOLVED')
    const verdict = verifyOfferEnvelope(latest.envelope, { offerId: m.offer.id, ownerPublicKey: m.user.publicKey })
    expect(verdict.valid).toBe(true)
    const buyer = await taker()
    const trade = await tradeService.createTrade({ offerId: m.offer.id, counterpartyId: buyer.id, amount: '0.005', acceptedEnvelopeId: latest.envelopeId })
    expect((await prisma.trade.findUnique({ where: { id: trade.id } })).acceptedEnvelopeId).toBe(latest.envelopeId)
  })

  it("no revision: refused with SIGNED_OFFER_REQUIRED, nothing written", async () => {
    pg.requirePostgres('signed offer missing')
    const m = await maker()
    await m.publish()
    const buyer = await taker()
    await expect(tradeService.createTrade({ offerId: m.offer.id, counterpartyId: buyer.id, amount: '0.005' }))
      .rejects.toMatchObject({ statusCode: 400, code: 'SIGNED_OFFER_REQUIRED' })
    await nothingWritten(m.offer.id)
  })

  it("a revision of another Offer of the same owner, with the same terms, is refused", async () => {
    pg.requirePostgres('signed offer of another offer')
    const m = await maker()
    const sibling = await prisma.offer.create({ data: { userId: m.user.id, asset: 'BTC', side: 'SELL', priceUsd: '100', minAmount: '0.001', maxAmount: '1', paymentMethod: 'PIX' } })
    const { id } = await m.publish()
    const buyer = await taker()
    await expect(tradeService.createTrade({ offerId: sibling.id, counterpartyId: buyer.id, amount: '0.005', acceptedEnvelopeId: id }))
      .rejects.toThrow(/is not an acceptable revision/)
    await nothingWritten(sibling.id)
  })

  it("a superseded revision (the owner signed a newer one) is refused", async () => {
    pg.requirePostgres('superseded revision')
    const m = await maker()
    const { id: old } = await m.publish()
    await m.publish({ revision: 2, priceUsd: '100.00000000' })
    const buyer = await taker()
    await expect(tradeService.createTrade({ offerId: m.offer.id, counterpartyId: buyer.id, amount: '0.005', acceptedEnvelopeId: old }))
      .rejects.toThrow(/is not an acceptable revision/)
    await nothingWritten(m.offer.id)
  })

  it("an Offer of another asset keeps today's admission without a revision", async () => {
    pg.requirePostgres('non-BTC legacy admission')
    const m = await maker('USDT_ERC20')
    const buyer = await taker()
    const trade = await tradeService.createTrade({ offerId: m.offer.id, counterpartyId: buyer.id, amount: '0.005' })
    expect(trade.acceptedEnvelopeId ?? null).toBeNull()
  })

  describe("discovery shows a taker only BTC Offers with a current signed revision", () => {
    const listed = async (id: string) => {
      const page = await liquidityRouter.getAggregatedOffers('BTC', 'SELL', { limit: 50, offset: 0 })
      return { inPage: page.offers.some((o: any) => o.id === id), total: page.total }
    }

    it("an Offer with a resolved, active revision of its own terms is listed and matched", async () => {
      pg.requirePostgres('signed offer listed')
      const m = await maker()
      await m.publish()
      expect((await listed(m.offer.id)).inPage).toBe(true)
      expect(await liquidityRouter.findBestMatch('BTC', 'BUY', '0.005')).not.toBeNull()
    })

    it("hidden from the taker: no revision, other terms, expired, cancelled, equivocated; the owner still sees each", async () => {
      pg.requirePostgres('unsigned offers hidden')
      const none = await maker()
      const otherTerms = await maker(); await otherTerms.publish({ priceUsd: '101.00000000' })
      const expired = await maker(); await expired.publish({ expiresAt: new Date(Date.now() + 1500).toISOString() })
      const cancelled = await maker(); await cancelled.publish(); await cancelled.publish({ revision: 2, status: 'CANCELLED' })
      const equivocated = await maker(); await equivocated.publish(); await equivocated.publish({ maxAmount: '0.50000000' })
      await new Promise((r) => setTimeout(r, 2000))
      const before = (await listed(none.offer.id)).total
      for (const m of [none, otherTerms, expired, cancelled, equivocated]) {
        expect((await listed(m.offer.id)).inPage).toBe(false)
        expect((await liquidityRouter.getOffersByUser(m.user.id)).map((o: any) => o.id)).toContain(m.offer.id)
      }
      await none.publish()
      expect(await listed(none.offer.id)).toEqual({ inPage: true, total: before + 1 })
    })

    it("an Offer of another asset is listed without a revision", async () => {
      pg.requirePostgres('non-BTC listed')
      const m = await maker('USDT_ERC20')
      // Cheapest first, 50 a page: other files leave cheaper offers of this asset in the shared database.
      await prisma.offer.update({ where: { id: m.offer.id }, data: { priceUsd: '0.01' } })
      const page = await liquidityRouter.getAggregatedOffers('USDT_ERC20', 'SELL', { limit: 50, offset: 0 })
      expect(page.offers.map((o: any) => o.id)).toContain(m.offer.id)
    })
  })
})

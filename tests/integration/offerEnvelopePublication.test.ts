/**
 * Publication of the owner-signed OfferEnvelope, against real PostgreSQL (nothing mocked): who may publish, what is
 * refused without writing a row, idempotency, equivocation, the caps under concurrency and what a read returns.
 */
import { randomUUID } from 'crypto'
import nacl from 'tweetnacl'
import { createPostgresIntegrationHarness } from './postgresTestHarness'

describe('OfferEnvelope publication (real PostgreSQL)', () => {
  jest.setTimeout(120_000)
  const pg = createPostgresIntegrationHarness()
  let prisma: any, service: typeof import('../../src/modules/open-liquidity/offer-envelope.service')
  let sign: typeof import('../../src/modules/open-liquidity/offer-envelope').signOfferEnvelope
  beforeAll(async () => {
    await pg.probe()
    if (!pg.isAvailable()) return
    ;({ prisma } = require('../../src/common/database'))
    service = require('../../src/modules/open-liquidity/offer-envelope.service')
    sign = require('../../src/modules/open-liquidity/offer-envelope').signOfferEnvelope
  })
  afterAll(async () => { if (prisma) await prisma.$disconnect() })

  const hex = (b: Uint8Array) => Buffer.from(b).toString('hex')

  async function maker() {
    const kp = nacl.sign.keyPair()
    const user = await prisma.user.create({ data: { publicKey: hex(kp.publicKey), displayName: `maker-${randomUUID()}` } })
    const offer = await prisma.offer.create({ data: { userId: user.id, asset: 'BTC', side: 'SELL', priceUsd: '100', minAmount: '0.001', maxAmount: '1', paymentMethod: 'PIX' } })
    const envelope = (over: Record<string, unknown> = {}, key = kp) => {
      const now = new Date().toISOString()
      const content: any = {
        logicalOfferId: offer.id, ownerPublicKey: hex(key.publicKey), asset: 'BTC', side: 'SELL', priceUsd: '100.00000000',
        minAmount: '0.00100000', maxAmount: '1.00000000', paymentMethod: 'PIX', revision: 1, createdAt: now, revisedAt: now,
        expiresAt: new Date(Date.now() + 3_600_000).toISOString(), status: 'ACTIVE', ...over,
      }
      return { ...content, signature: sign(content, hex(key.secretKey)) }
    }
    return { user, offer, envelope }
  }
  const rows = (offerId: string) => prisma.offerEnvelope.count({ where: { logicalOfferId: offerId } })

  it('publishes, reads back with the id a trade accepts, and is idempotent', async () => {
    pg.requirePostgres('publish and read')
    const m = await maker()
    const env = m.envelope()
    const first = await service.publishOfferEnvelope(m.user.id, m.offer.id, env)
    expect((await service.publishOfferEnvelope(m.user.id, m.offer.id, env)).id).toBe(first.id)
    expect(await rows(m.offer.id)).toBe(1)
    const latest: any = await service.latestOfferEnvelope(m.offer.id)
    expect(latest).toEqual({ status: 'RESOLVED', envelopeId: first.id, contentDigest: first.contentDigest, envelope: env })
  })

  it("refuses to publish on another participant's Offer, even signed with the caller's own key", async () => {
    pg.requirePostgres('foreign offer')
    const victim = await maker()
    const other = await maker()
    const otherKey = nacl.sign.keyPair()
    await prisma.user.update({ where: { id: other.user.id }, data: { publicKey: hex(otherKey.publicKey) } })
    await expect(service.publishOfferEnvelope(other.user.id, victim.offer.id, victim.envelope({}, otherKey))).rejects.toMatchObject({ statusCode: 404 })
    expect(await rows(victim.offer.id)).toBe(0)
  })

  it("never returns an envelope signed by a key other than the Offer owner's, even when one is stored for the same Offer id", async () => {
    pg.requirePostgres('stranger fact')
    const m = await maker()
    const stranger = nacl.sign.keyPair()
    const { offerEnvelopeRepository } = require('../../src/modules/open-liquidity/offer-envelope-repository')
    expect(await offerEnvelopeRepository.ingest(m.envelope({ revision: 9 }, stranger))).toMatchObject({ accepted: true })
    await expect(service.latestOfferEnvelope(m.offer.id)).rejects.toMatchObject({ statusCode: 404 })
    const mine = await service.publishOfferEnvelope(m.user.id, m.offer.id, m.envelope())
    expect(await service.latestOfferEnvelope(m.offer.id)).toMatchObject({ envelopeId: mine.id })
  })

  it('refuses a wrong key, a wrong offer id, a bad signature and an expiry outside the window, writing nothing', async () => {
    pg.requirePostgres('refusals')
    const m = await maker()
    const cases: Array<[any, number]> = [
      [m.envelope({}, nacl.sign.keyPair()), 403],
      [m.envelope({ logicalOfferId: randomUUID() }), 400],
      [{ ...m.envelope(), priceUsd: '101.00000000' }, 400],
      [m.envelope({ expiresAt: new Date(Date.now() - 1000).toISOString() }), 400],
      [m.envelope({ expiresAt: new Date(Date.now() + 31 * 86_400_000).toISOString() }), 400],
    ]
    for (const [env, statusCode] of cases) {
      await expect(service.publishOfferEnvelope(m.user.id, m.offer.id, env)).rejects.toMatchObject({ statusCode })
    }
    expect(await rows(m.offer.id)).toBe(0)
    await expect(service.latestOfferEnvelope(m.offer.id)).rejects.toMatchObject({ statusCode: 404 })
  })

  it('reports equivocation and lets a later revision resolve it; a later ACTIVE revision replaces a CANCELLED one', async () => {
    pg.requirePostgres('equivocation and cancel')
    const m = await maker()
    const publish = (over: Record<string, unknown>) => service.publishOfferEnvelope(m.user.id, m.offer.id, m.envelope(over))
    await publish({ priceUsd: '100.00000000' })
    expect(await publish({ priceUsd: '101.00000000' })).toMatchObject({ equivocationDetected: true })
    expect(await service.latestOfferEnvelope(m.offer.id)).toEqual({ status: 'EQUIVOCATED', revision: 1 })
    await publish({ revision: 2, status: 'CANCELLED' })
    expect(await service.latestOfferEnvelope(m.offer.id)).toMatchObject({ envelope: { revision: 2, status: 'CANCELLED' } })
    await publish({ revision: 3 })
    expect(await service.latestOfferEnvelope(m.offer.id)).toMatchObject({ envelope: { revision: 3, status: 'ACTIVE' } })
  })

  // Few publishers at the edge of the cap: a wide burst only measures the connection pool (transactions that cannot
  // start in time fail with another error), not the cap.
  it('holds the per-offer revision cap under concurrent publication', async () => {
    pg.requirePostgres('cap under concurrency')
    const m = await maker()
    const publish = (revision: number) => service.publishOfferEnvelope(m.user.id, m.offer.id, m.envelope({ revision }))
    const free = 2
    for (let i = 0; i < service.MAX_ENVELOPES_PER_OFFER - free; i++) await publish(i)
    const results = await Promise.all(Array.from({ length: 6 }, (_, i) =>
      publish(100 + i).then(() => 'ok', (e: any) => String(e.code))))
    expect(results.sort()).toEqual([...Array(6 - free).fill('ENVELOPE_LIMIT'), ...Array(free).fill('ok')])
    expect(await rows(m.offer.id)).toBe(service.MAX_ENVELOPES_PER_OFFER)
  })
})

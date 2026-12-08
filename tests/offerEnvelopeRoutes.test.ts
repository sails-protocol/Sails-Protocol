// Route wiring of the OfferEnvelope publication: session required, strict body, budget per participant, and a read takes
// nothing from the client but the Offer id. The service behaviour is proved in tests/integration/offerEnvelopePublication.
import Fastify from 'fastify'

const counts = new Map<string, number>()
jest.mock('../src/common/redis', () => ({
  redis: { incr: jest.fn(async (k: string) => { counts.set(k, (counts.get(k) ?? 0) + 1); return counts.get(k) }), pexpire: jest.fn(), pttl: jest.fn(async () => 1000) },
}))
jest.mock('../src/common/middleware/auth', () => ({
  requireAuth: async (req: any, reply: any) => {
    if (!req.headers['x-participant']) return reply.code(401).send()
    req.participantId = req.headers['x-participant']
  },
}))
jest.mock('../src/modules/open-liquidity/liquidity.service', () => ({ liquidityRouter: {} }))
jest.mock('../src/modules/open-liquidity/offer-capacity.service', () => ({ declareOfferCapacity: jest.fn() }))
jest.mock('../src/common/database', () => ({ prisma: {} }))
const publish = jest.fn(async (..._a: unknown[]) => ({ id: 'e1', contentDigest: 'd' }))
const latest = jest.fn(async (..._a: unknown[]) => ({ status: 'EQUIVOCATED', revision: 1 }))
jest.mock('../src/modules/open-liquidity/offer-envelope.service', () => ({ publishOfferEnvelope: publish, latestOfferEnvelope: latest }))

import { liquidityRoutes } from '../src/modules/open-liquidity/liquidity.routes'

const body = {
  logicalOfferId: 'o1', ownerPublicKey: 'a', asset: 'BTC', side: 'SELL', priceUsd: '1', minAmount: '1', maxAmount: '1',
  paymentMethod: 'PIX', revision: 1, createdAt: 'x', revisedAt: 'x', expiresAt: 'x', status: 'ACTIVE', signature: 's',
}

describe('OfferEnvelope routes', () => {
  const app = Fastify()
  beforeAll(async () => { await app.register(liquidityRoutes); await app.ready() })
  afterAll(async () => { await app.close() })
  const post = (participant: string | undefined, payload: object = body) =>
    app.inject({ method: 'POST', url: '/v1/liquidity/offers/o1/envelopes', payload, headers: participant ? { 'x-participant': participant } : {} })

  it('requires a session on both routes', async () => {
    expect((await post(undefined)).statusCode).toBe(401)
    expect((await app.inject({ method: 'GET', url: '/v1/liquidity/offers/o1/envelopes/latest' })).statusCode).toBe(401)
    expect(publish).not.toHaveBeenCalled()
    expect(latest).not.toHaveBeenCalled()
  })

  it('passes the session participant and the path Offer id, and refuses an unknown field', async () => {
    expect((await post('p1')).statusCode).toBe(201)
    expect(publish).toHaveBeenCalledWith('p1', 'o1', body)
    publish.mockClear()
    expect((await post('p1', { ...body, extra: 1 })).statusCode).not.toBe(201)
    expect(publish).not.toHaveBeenCalled()
  })

  it('reads by Offer id only: a client-supplied owner key is not passed on', async () => {
    await app.inject({ method: 'GET', url: '/v1/liquidity/offers/o1/envelopes/latest?ownerPublicKey=ff', headers: { 'x-participant': 'p1' } })
    expect(latest.mock.calls[0]).toEqual(['o1'])
  })

  it('limits publication to 10 per minute per participant, not per address', async () => {
    for (let i = 0; i < 10; i++) expect((await post('p2')).statusCode).toBe(201)
    expect((await post('p2')).statusCode).toBe(429)
    expect((await post('p3')).statusCode).toBe(201)
  })
})

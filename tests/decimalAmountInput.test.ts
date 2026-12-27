// Amounts sent by a client are plain decimals that a Decimal(24, 8) column stores exactly, on every route that takes one,
// and the server writes its own amounts in that same form, so what a client reads can be sent back.
// Isolated file: its own app and rate-limit budget (see liquidityDiscoverPagination.test.ts).
import type { FastifyInstance } from 'fastify'
import { Prisma } from '@prisma/client'
import { positiveDecimalString } from '../src/common/validation'

jest.mock('@tetherto/wdk-wallet-evm', () => ({
  __esModule: true,
  default: class FakeWalletManagerEvm {},
}))

jest.mock('@arkade-os/sdk', () => ({
  SeedIdentity: { fromSeed: jest.fn() },
  MultisigTapscript: { encode: jest.fn() },
  CSVMultisigTapscript: { encode: jest.fn() },
  VtxoScript: class FakeVtxoScript {},
  RestArkProvider: class FakeRestArkProvider {},
  RestIndexerProvider: class FakeRestIndexerProvider {},
  buildOffchainTx: jest.fn(),
  combineTapscriptSigs: jest.fn(),
  verifyTapscriptSignatures: jest.fn(),
}))

jest.mock('@scure/btc-signer', () => ({ Transaction: { fromPSBT: jest.fn() } }))

jest.mock('../src/infrastructure/p2p/pear.service', () => ({
  pearNodeRegistry: { start: jest.fn(), stop: jest.fn(), get: jest.fn(), getStatus: jest.fn() },
}))

jest.mock('../src/common/events/event-bus', () => ({
  eventBus: { emit: jest.fn().mockResolvedValue(undefined), on: jest.fn(), onDurable: jest.fn() },
}))

// buildApp() needs a real-shaped redis client (session store, rate limiting).
const redisStore = new Map<string, string>()
jest.mock('../src/common/redis', () => ({
  redis: {
    get: jest.fn((key: string) => Promise.resolve(redisStore.get(key) ?? null)),
    set: jest.fn((key: string, value: string) => {
      redisStore.set(key, value)
      return Promise.resolve('OK')
    }),
    del: jest.fn((key: string) => {
      redisStore.delete(key)
      return Promise.resolve(1)
    }),
    ping: jest.fn().mockResolvedValue('PONG'),
  },
}))

async function authedSession(participantId: string): Promise<string> {
  const token = `session-${participantId}`
  redisStore.set(`auth:session:${token}`, participantId)
  return token
}

jest.mock('../src/common/database', () => ({ prisma: {} }))

const REFUSED: Array<[string, string]> = [
  ['exponent', '1e-9'], ['upper-case exponent', '1E3'], ['hexadecimal', '0x10'], ['nine decimals', '0.123456789'],
  ['seventeen integer digits', '12345678901234567'], ['leading space', ' 5'], ['trailing space', '5 '], ['trailing newline', '5\n'],
  ['plus sign', '+5'], ['negative', '-1'], ['zero', '0'], ['zero with decimals', '0.00000000'], ['trailing dot', '5.'], ['dot alone', '.'],
  ['comma', '1,5'], ['Infinity', 'Infinity'], ['NaN', 'NaN'], ['empty', ''],
]

describe('positiveDecimalString()', () => {
  const schema = positiveDecimalString('amount')

  it.each(['1', '0.00000001', '0.12345678', '65000', '9999999999999999.99999999', '0001.5', '1.50000000', '.5'])("accepts '%s'", (value) => {
    expect(schema.safeParse(value).success).toBe(true)
  })

  it.each(REFUSED)('refuses %s', (_label, value) => {
    expect(schema.safeParse(value).success).toBe(false)
  })
})

describe('amounts written by the server', () => {
  it.each(['0.0000001', '0.00000001', '0.5', '9999999999999999.99999999'])('%s is written as plain digits and accepted when sent back', (value) => {
    jest.requireActual('../src/common/database') // sets how the client's Decimals are written
    const written = JSON.parse(JSON.stringify({ amount: new Prisma.Decimal(value) })).amount
    expect(written).toBe(value)
    expect(positiveDecimalString('amount').safeParse(written).success).toBe(true)
  })
})

describe('routes that take an amount', () => {
  jest.setTimeout(30_000)
  let app: FastifyInstance
  let headers: { authorization: string }
  let reached: jest.SpyInstance[]

  beforeAll(async () => {
    /* eslint-disable @typescript-eslint/no-var-requires */
    const { tradeService } = require('../src/modules/open-p2p/trade.service')
    const { liquidityRouter } = require('../src/modules/open-liquidity/liquidity.service')
    const { intentRepository } = require('../src/core/intent-repository')
    const { buildApp } = require('../src/app')
    /* eslint-enable @typescript-eslint/no-var-requires */
    reached = [
      jest.spyOn(tradeService, 'createTrade').mockResolvedValue({ id: 'trade-1' }),
      jest.spyOn(liquidityRouter, 'findBestMatch').mockResolvedValue(null),
      jest.spyOn(intentRepository, 'findById').mockResolvedValue(null),
    ]
    app = await buildApp({ registerSwaggerUi: false })
    await app.ready()
    headers = { authorization: `Bearer ${await authedSession('user-1')}` }
  })

  afterEach(() => reached.forEach((spy) => spy.mockClear()))
  afterAll(async () => { await app.close() })

  const ROUTES: Array<[string, number, object, number]> = [
    ['/v1/openp2p/trades', 0, { offerId: 'offer-1' }, 201],
    ['/v1/liquidity/match', 1, { asset: 'BTC', side: 'BUY' }, 200],
    ['/v1/intents/intent-1/propose', 2, {}, 404],
  ]

  it.each(ROUTES)('POST %s refuses an amount the database would round, before any work', async (url, spy, rest) => {
    for (const amount of ['1e-9', '0.123456789', '0x10', '-1']) {
      const res = await app.inject({ method: 'POST', url, headers, payload: { ...rest, amount } })
      expect([amount, res.statusCode, JSON.parse(res.body).error]).toEqual([amount, 400, 'VALIDATION_ERROR'])
    }
    expect(reached[spy]).not.toHaveBeenCalled()
  })

  it.each(ROUTES)('POST %s takes a plain amount', async (url, spy, rest, status) => {
    const res = await app.inject({ method: 'POST', url, headers, payload: { ...rest, amount: '0.0000001' } })
    expect(res.statusCode).toBe(status)
    expect(reached[spy]).toHaveBeenCalledTimes(1)
  })
})

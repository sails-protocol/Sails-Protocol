// An account's public key is accepted in either letter case and stored in lowercase, on every identity route that takes one.
import type { FastifyInstance } from 'fastify'
import nacl from 'tweetnacl'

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
    incr: jest.fn().mockResolvedValue(1),
    pexpire: jest.fn().mockResolvedValue(1),
    // compare-and-consume, the only script these routes run
    eval: jest.fn((_script: string, _keys: number, key: string, seen: string) => Promise.resolve(redisStore.get(key) === seen && redisStore.delete(key) ? 1 : 0)),
    ping: jest.fn().mockResolvedValue('PONG'),
  },
}))

// The reads the identity code makes: by the exact stored text, and ignoring letter case.
let mockUsers: Array<{ id: string; publicKey: string }> = []
jest.mock('../src/common/database', () => ({
  prisma: {
    user: {
      findUnique: async ({ where }: any) => mockUsers.find((u) => (where.id ? u.id === where.id : u.publicKey === where.publicKey)) ?? null,
      findFirst: async ({ where }: any) => mockUsers.find((u) => where.publicKey.mode === 'insensitive' && u.publicKey.toLowerCase() === where.publicKey.equals.toLowerCase()) ?? null,
      findMany: async ({ where, take }: any) => mockUsers.filter((u) => where.publicKey.mode === 'insensitive' && u.publicKey.toLowerCase() === where.publicKey.equals.toLowerCase()).slice(0, take),
      create: async ({ data }: any) => { const row = { id: `user-${mockUsers.length + 1}`, ...data }; mockUsers.push(row); return row },
    },
  },
}))

const MARKET = 'http://localhost:5240'
const hex = (b: Uint8Array) => Buffer.from(b).toString('hex')

describe('account public keys', () => {
  jest.setTimeout(30_000)
  let app: FastifyInstance
  let registrationProofMessage: typeof import('../src/common/middleware/auth').registrationProofMessage
  const post = async (url: string, payload: object) => {
    const res = await app.inject({ method: 'POST', url: `/v1/identity/${url}`, payload })
    return { status: res.statusCode, data: JSON.parse(res.body).data }
  }
  // Each step sends the key in the case it is given.
  const register = async (keys: nacl.SignKeyPair, asked: string, sent: string) => {
    const { challenge } = (await post('register-challenge', { publicKey: asked })).data
    return post('participants', { publicKey: sent, signature: hex(nacl.sign.detached(registrationProofMessage(challenge), keys.secretKey)) })
  }
  const login = async (keys: nacl.SignKeyPair, asked: string, sent: string) => {
    const { challenge } = (await post('challenge', { publicKey: asked })).data
    return post('authenticate', { publicKey: sent, signature: hex(nacl.sign.detached(Buffer.from(challenge), keys.secretKey)) })
  }

  beforeAll(async () => {
    /* eslint-disable @typescript-eslint/no-var-requires */
    ;({ registrationProofMessage } = require('../src/common/middleware/auth'))
    const { buildApp } = require('../src/app')
    require('../src/config').config.auth.marketOrigin = MARKET
    /* eslint-enable @typescript-eslint/no-var-requires */
    app = await buildApp({ registerSwaggerUi: false })
    await app.ready()
  })
  beforeEach(() => { mockUsers = []; redisStore.clear() })
  afterAll(async () => { await app.close() })

  it('a key sent in upper case is stored in lowercase, and either case logs in to that account', async () => {
    const keys = nacl.sign.keyPair()
    const [lower, upper] = [hex(keys.publicKey), hex(keys.publicKey).toUpperCase()]
    const created = await register(keys, upper, lower)
    expect([created.status, created.data.publicKey]).toEqual([201, lower])
    expect((await register(keys, lower, upper)).status).toBe(400)
    for (const [asked, sent] of [[upper, lower], [lower, upper]]) {
      expect(await login(keys, asked, sent)).toMatchObject({ status: 200, data: { participantId: created.data.id } })
    }
    expect(mockUsers.map((u) => u.publicKey)).toEqual([lower])
  })

  it('an account stored before that still logs in', async () => {
    const keys = nacl.sign.keyPair()
    const upper = hex(keys.publicKey).toUpperCase()
    mockUsers = [{ id: 'earlier', publicKey: upper }]
    for (const sent of [upper, upper.toLowerCase()]) {
      expect(await login(keys, sent, sent)).toMatchObject({ status: 200, data: { participantId: 'earlier' } })
    }
    expect((await register(keys, upper, upper)).status).toBe(400)
    expect(mockUsers).toEqual([{ id: 'earlier', publicKey: upper }])
  })

  it('each stored account logs in with its key as stored', async () => {
    const keys = nacl.sign.keyPair()
    const [lower, upper] = [hex(keys.publicKey), hex(keys.publicKey).toUpperCase()]
    const mixed = lower.replace(/[a-f]/, (c) => c.toUpperCase())
    const stored = [{ id: 'first', publicKey: upper }, { id: 'second', publicKey: mixed }, { id: 'third', publicKey: lower }]
    mockUsers = [...stored]
    for (const { id, publicKey } of stored) {
      for (const asked of [upper, mixed, lower]) {
        expect(await login(keys, asked, publicKey)).toMatchObject({ status: 200, data: { participantId: id } })
      }
      expect((await register(keys, publicKey, publicKey)).status).toBe(400)
    }
    expect(mockUsers).toEqual(stored)
    // Sent in a form no account has: the lowercase one.
    mockUsers = [stored[0], stored[2]]
    expect(await login(keys, mixed, mixed)).toMatchObject({ status: 200, data: { participantId: 'third' } })
  })

  // Bearer, then the Market's cookie: what the login answers, the session it made and who that session is.
  const signIn = async (keys: nacl.SignKeyPair, asked: string, sent: string, headers: Record<string, string> = {}) => {
    const { challenge } = (await post('challenge', { publicKey: asked })).data
    const res = await app.inject({
      method: 'POST', url: '/v1/identity/authenticate', headers: { 'content-type': 'application/json', ...headers },
      payload: { publicKey: sent, signature: hex(nacl.sign.detached(Buffer.from(challenge), keys.secretKey)) },
    })
    const body = JSON.parse(res.body)
    const setCookie = res.headers['set-cookie'] as string | undefined
    const session: Record<string, string> = setCookie ? { cookie: setCookie.split(';')[0] } : { authorization: `Bearer ${body.data?.sessionToken}` }
    return { status: res.statusCode, body, setCookie, session }
  }
  const whoIs = async (session: Record<string, string>) => JSON.parse((await app.inject({ method: 'GET', url: '/v1/identity/me', headers: session })).body).data?.id
  const sessions = () => [...redisStore.keys()].filter((key) => key.startsWith('auth:session:')).sort()

  it.each([['Bearer', {}], ['cookie', { origin: MARKET, 'x-sails-session': 'cookie' }]])('a key that does not identify the account is refused without a session (%s)', async (_name, headers) => {
    const keys = nacl.sign.keyPair()
    const [lower, upper] = [hex(keys.publicKey), hex(keys.publicKey).toUpperCase()]
    const mixed = lower.replace(/[a-f]/, (c) => c.toUpperCase())
    const unknown = await signIn(keys, lower, lower, headers)
    mockUsers = [{ id: 'first', publicKey: upper }, { id: 'second', publicKey: mixed }]
    let session: Record<string, string> = {}
    for (const { id, publicKey } of mockUsers) {
      const entered = await signIn(keys, lower, publicKey, headers)
      expect([entered.status, entered.body.data.participantId, await whoIs(entered.session)]).toEqual([200, id, id])
      session = entered.session
    }

    const before = sessions()
    const refused = await signIn(keys, lower, lower, { ...headers, ...session })
    expect([refused.status, refused.body.message, refused.setCookie]).toEqual([401, 'Send the public key exactly as it was registered', undefined])
    expect(refused.body).toEqual(unknown.body)
    expect(sessions()).toEqual(before)
    expect(await whoIs(session)).toBe('second')

    mockUsers = [{ id: 'first', publicKey: upper }]
    const single = await signIn(keys, lower, lower, headers)
    expect([single.status, single.body.data.participantId, await whoIs(single.session)]).toEqual([200, 'first', 'first'])
    mockUsers.push({ id: 'third', publicKey: lower })
    const stored = await signIn(keys, mixed, mixed, headers)
    expect([stored.status, stored.body.data.participantId, await whoIs(stored.session)]).toEqual([200, 'third', 'third'])
  })
})

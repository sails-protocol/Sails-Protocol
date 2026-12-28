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

// The two reads the identity code makes: by the exact stored text, and ignoring letter case.
let mockUsers: Array<{ id: string; publicKey: string }> = []
jest.mock('../src/common/database', () => ({
  prisma: {
    user: {
      findUnique: async ({ where }: any) => mockUsers.find((u) => u.publicKey === where.publicKey) ?? null,
      findFirst: async ({ where }: any) => mockUsers.find((u) => where.publicKey.mode === 'insensitive' && u.publicKey.toLowerCase() === where.publicKey.equals.toLowerCase()) ?? null,
      create: async ({ data }: any) => { const row = { id: `user-${mockUsers.length + 1}`, ...data }; mockUsers.push(row); return row },
    },
  },
}))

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
})

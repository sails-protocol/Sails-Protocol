// Sails Console passkey sign-in (#885). @simplewebauthn/server is mocked here: what is proven is OUR side - one-use
// challenges, atomic registration, the counter compare-and-set, one refusal, and the relying-party values handed to
// the library. The library's own origin/RP/user-verification checks are the library's.
import Fastify, { type FastifyInstance } from 'fastify'
import { randomUUID } from 'crypto'

type Row = Record<string, any>
const TABLES = ['consoleAccount', 'consoleGrant', 'consoleInvite', 'consoleAuditEvent', 'consolePasskey']
let mockDb: Record<string, Row[]> = {}
const touched = new Set<string>()
const mockRedis = new Map<string, string>()
const mockConfig = {
  isProduction: false,
  auth: { sessionTtlSeconds: 60 },
  rateLimit: { authMax: 1000, authWindowMs: 1000 },
  console: { rpId: 'example.test', origin: 'https://console.example.test' },
}
const lib = {
  generateRegistrationOptions: jest.fn(async (o: Row) => ({ challenge: `reg-${randomUUID()}`, rp: { id: o.rpID }, ...o })),
  verifyRegistrationResponse: jest.fn(),
  generateAuthenticationOptions: jest.fn(async (o: Row) => ({ challenge: `log-${randomUUID()}`, ...o })),
  verifyAuthenticationResponse: jest.fn(),
}

jest.mock('@simplewebauthn/server', () => lib, { virtual: true })
jest.mock('../src/config', () => ({ config: mockConfig }))
jest.mock('../src/common/middleware/redis-rate-limit', () => ({ createSharedRateLimit: () => async () => undefined }))
jest.mock('../src/common/redis/atomic-consume', () => ({
  atomicConsume: async (k: string) => { const v = mockRedis.get(k) ?? null; mockRedis.delete(k); return v },
}))
jest.mock('../src/common/redis', () => ({
  redis: {
    get: async (k: string) => mockRedis.get(k) ?? null,
    set: async (k: string, v: string) => { mockRedis.set(k, v); return 'OK' },
    del: async (k: string) => Number(mockRedis.delete(k)),
  },
}))
jest.mock('../src/common/database', () => {
  const matches = (row: Row, where: Row): boolean => Object.entries(where).every(([k, v]) => {
    if (k === 'accountId_role_scopeId') return matches(row, v as Row)
    if (k === 'account') { const a = mockDb.consoleAccount!.find((x) => x.id === row.accountId); return !!a && matches(a, v as Row) }
    if (v && typeof v === 'object' && 'gt' in v) return row[k] > (v as Row).gt
    return (row[k] ?? null) === v
  })
  const table = (name: string) => {
    const rows = () => mockDb[name]!
    const withAccount = (row: Row | undefined, include?: Row) =>
      row && include?.account ? { ...row, account: mockDb.consoleAccount!.find((a) => a.id === row.accountId) } : row ? { ...row } : null
    const create = async ({ data }: Row) => {
      if (name === 'consolePasskey' && rows().some((r) => r.credentialId === data.credentialId)) throw new Error('unique violation')
      const row = { id: require('crypto').randomUUID(), status: 'ACTIVE', revokedAt: null, usedAt: null, createdAt: new Date(rows().length), ...data }
      rows().push(row)
      return row
    }
    return {
      create,
      findUnique: async ({ where, include }: Row) => withAccount(rows().find((r) => matches(r, where)), include),
      findMany: async ({ where, take }: Row) => rows().filter((r) => matches(r, where)).slice(0, take ?? undefined),
      update: async ({ where, data }: Row) => Object.assign(rows().find((r) => matches(r, where))!, data),
      updateMany: async ({ where, data }: Row) => {
        const hit = rows().filter((r) => matches(r, where))
        hit.forEach((r) => Object.assign(r, data))
        return { count: hit.length }
      },
      upsert: async ({ where, create: data, update }: Row) => {
        const row = rows().find((r) => matches(r, where))
        return row ? Object.assign(row, update) : create({ data })
      },
    }
  }
  const real: Row = Object.fromEntries(['consoleAccount', 'consoleGrant', 'consoleInvite', 'consoleAuditEvent', 'consolePasskey'].map((n) => [n, table(n)]))
  // Any model outside the console_* tables (wallets, escrows, trades...) must never be touched by Console access.
  const prisma: Row = new Proxy(real, {
    get(target, prop: string) {
      if (prop === '$transaction') return async (fn: (tx: Row) => unknown) => {
        const snapshot = JSON.stringify(mockDb)
        try { return await fn(prisma) } catch (e) { mockDb = JSON.parse(snapshot, (_k, v) => (typeof v === 'string' && /^\d{4}-\d\d-\d\dT/.test(v) ? new Date(v) : v)); throw e }
      }
      if (!(prop in target)) { touched.add(prop); throw new Error(`outside console: ${prop}`) }
      return target[prop]
    },
  })
  return { prisma }
})

import { consoleRoutes } from '../src/modules/open-console/console.routes'
import { consoleAuthRoutes } from '../src/modules/open-console/console.auth.routes'
import { createInvite } from '../src/modules/open-console/console.service'
import { AppError } from '../src/common/errors'

let app: FastifyInstance
const hex = (n: number) => 'ab'.repeat(n)
const cred = (id = 'cred-1') => ({ id, publicKey: new Uint8Array([1, 2, 3]), counter: 0, transports: ['internal'] })
const post = (url: string, payload: unknown, token?: string) =>
  app.inject({ method: 'POST', url, payload: payload as any, headers: token ? { authorization: `Bearer ${token}` } : {} })

async function startRegistration(role: any = 'ARBITER', scopeId = 'arb-1') {
  const invite = await createInvite('admin-0', { role, scopeId: role === 'ADMIN' ? '' : scopeId, ttlHours: 1 })
  const begin = (await post('/v1/console/register/options', { token: invite.token, displayName: 'Ana' })).json()
  return { invite, begin }
}
async function register(role: any = 'ARBITER', scopeId = 'arb-1', id = 'cred-1') {
  const { invite, begin } = await startRegistration(role, scopeId)
  lib.verifyRegistrationResponse.mockResolvedValueOnce({ verified: true, registrationInfo: { credential: cred(id) } })
  const res = await post('/v1/console/register/verify', { token: invite.token, challengeId: begin.data.challengeId, response: { id } })
  return { invite, begin, res }
}
async function login(id = 'cred-1', body: Row = {}) {
  const begin = (await post('/v1/console/login/options', {})).json()
  return post('/v1/console/login/verify', { challengeId: begin.data.challengeId, response: { id }, ...body })
}

beforeEach(async () => {
  mockDb = Object.fromEntries(TABLES.map((t) => [t, [] as Row[]]))
  touched.clear(); mockRedis.clear(); jest.clearAllMocks()
  Object.assign(mockConfig, { isProduction: false, console: { rpId: 'example.test', origin: 'https://console.example.test' } })
  app = Fastify()
  app.setErrorHandler((err: any, _req, reply) => reply.code(err instanceof AppError ? err.statusCode : 400).send({ success: false, error: { code: (err as any).code, message: err.message } }))
  await app.register(consoleRoutes)
  await app.register(consoleAuthRoutes)
})
afterEach(() => app.close())

describe("console registration with an invitation and a passkey", () => {
  it("creates the account, the grant and the passkey, spends the invitation and opens a session", async () => {
    const { res } = await register()
    expect(res.statusCode).toBe(201)
    const { token, active } = res.json().data
    expect(active).toMatchObject({ role: 'ARBITER', scopeId: 'arb-1' })
    expect(mockDb.consolePasskey).toHaveLength(1)
    expect(mockDb.consoleInvite![0]!.usedAt).not.toBeNull()
    const me = await app.inject({ method: 'GET', url: '/v1/console/me', headers: { authorization: `Bearer ${token}` } })
    expect(me.statusCode).toBe(200)
  })

  it("asks the library for a resident key with user verification, bound to the configured RP and origin", async () => {
    const { begin } = await startRegistration()
    const opts = lib.generateRegistrationOptions.mock.calls[0]![0]
    expect(opts).toMatchObject({ rpID: 'example.test', attestationType: 'none', authenticatorSelection: { residentKey: 'required', userVerification: 'required' } })
    lib.verifyRegistrationResponse.mockResolvedValueOnce({ verified: true, registrationInfo: { credential: cred() } })
    const invite = [...mockDb.consoleInvite!][0]!
    expect(invite.usedAt).toBeNull()
    expect(begin.data.challengeId).toMatch(/^[0-9a-f]{32}$/)
  })

  it("hands the library the expected challenge, origin, RP and requires user verification", async () => {
    await register()
    const call = lib.verifyRegistrationResponse.mock.calls[0]![0]
    expect(call).toMatchObject({ expectedOrigin: 'https://console.example.test', expectedRPID: 'example.test', requireUserVerification: true })
    expect(call.expectedChallenge).toMatch(/^reg-/)
  })

  it.each(['unknown', 'spent', 'expired'])("refuses to start with a %s invitation, with one message", async (kind) => {
    const invite = await createInvite('admin-0', { role: 'ADMIN', scopeId: '', ttlHours: 1 })
    if (kind === 'spent') mockDb.consoleInvite![0]!.usedAt = new Date()
    if (kind === 'expired') mockDb.consoleInvite![0]!.expiresAt = new Date(Date.now() - 1000)
    const token = kind === 'unknown' ? hex(32) : invite.token
    const res = await post('/v1/console/register/options', { token, displayName: 'Ana' })
    expect(res.statusCode).toBe(403)
    expect(res.json().error.message).toBe('Invitation is not valid')
    expect(mockRedis.size).toBe(0)
  })

  it("a challenge works once: a replayed finish is refused and creates nothing more", async () => {
    const { invite, begin } = await startRegistration()
    lib.verifyRegistrationResponse.mockResolvedValue({ verified: true, registrationInfo: { credential: cred() } })
    const body = { token: invite.token, challengeId: begin.data.challengeId, response: { id: 'cred-1' } }
    expect((await post('/v1/console/register/verify', body)).statusCode).toBe(201)
    expect((await post('/v1/console/register/verify', body)).statusCode).toBe(403)
    expect(mockDb.consoleAccount).toHaveLength(1)
  })

  it("a challenge cannot be used with another invitation's token", async () => {
    const { begin } = await startRegistration('ADMIN')
    const other = await createInvite('admin-0', { role: 'ADMIN', scopeId: '', ttlHours: 1 })
    lib.verifyRegistrationResponse.mockResolvedValue({ verified: true, registrationInfo: { credential: cred() } })
    const res = await post('/v1/console/register/verify', { token: other.token, challengeId: begin.data.challengeId, response: { id: 'cred-1' } })
    expect(res.statusCode).toBe(403)
    expect(mockDb.consoleAccount).toHaveLength(0)
  })

  it.each([
    ['the library refuses the response', () => lib.verifyRegistrationResponse.mockRejectedValueOnce(new Error('origin mismatch'))],
    ['the library does not verify', () => lib.verifyRegistrationResponse.mockResolvedValueOnce({ verified: false })],
  ])("leaves the invitation unspent when %s", async (_n, arrange) => {
    const { invite, begin } = await startRegistration()
    arrange()
    const res = await post('/v1/console/register/verify', { token: invite.token, challengeId: begin.data.challengeId, response: { id: 'x' } })
    expect(res.statusCode).toBe(403)
    expect(mockDb.consoleInvite![0]!.usedAt).toBeNull()
    expect(mockDb.consoleAccount).toHaveLength(0)
  })

  it("rolls the whole registration back when the passkey cannot be stored", async () => {
    await register('ARBITER', 'arb-1', 'same-credential')
    const { invite, begin } = await startRegistration('ADMIN')
    lib.verifyRegistrationResponse.mockResolvedValueOnce({ verified: true, registrationInfo: { credential: cred('same-credential') } })
    const res = await post('/v1/console/register/verify', { token: invite.token, challengeId: begin.data.challengeId, response: { id: 'same-credential' } })
    expect(res.statusCode).toBeGreaterThanOrEqual(400)
    expect(mockDb.consoleInvite!.find((i) => i.role === 'ADMIN')!.usedAt).toBeNull()
    expect(mockDb.consoleAccount).toHaveLength(1)
    expect(mockDb.consoleGrant).toHaveLength(1)
  })
})

describe("console login with a passkey", () => {
  beforeEach(async () => {
    await register('ARBITER', 'arb-1')
    mockDb.consoleGrant!.push({ id: randomUUID(), accountId: mockDb.consoleAccount![0]!.id, role: 'ADMIN', scopeId: '', grantedBy: 'x', revokedAt: null, createdAt: new Date(5000) })
    lib.verifyAuthenticationResponse.mockResolvedValue({ verified: true, authenticationInfo: { newCounter: 7 } })
  })

  it("opens a session in the earliest role, advances the counter and writes one audit event", async () => {
    const res = await login()
    expect(res.statusCode).toBe(200)
    expect(res.json().data.active.role).toBe('ARBITER')
    expect(mockDb.consolePasskey![0]).toMatchObject({ counter: 7 })
    expect(mockDb.consoleAuditEvent!.filter((e) => e.action === 'LOGIN')).toHaveLength(1)
  })

  it("a fresh login can start directly in a step-up role the person holds", async () => {
    const admin = mockDb.consoleGrant!.find((g) => g.role === 'ADMIN')!
    const res = await login('cred-1', { grantId: admin.id })
    expect(res.json().data.active).toMatchObject({ role: 'ADMIN', grantId: admin.id })
  })

  it("hands the library the stored key and counter, the expected origin and RP, and requires user verification", async () => {
    await login()
    const call = lib.verifyAuthenticationResponse.mock.calls[0]![0]
    expect(call).toMatchObject({ expectedOrigin: 'https://console.example.test', expectedRPID: 'example.test', requireUserVerification: true })
    expect(call.credential).toMatchObject({ id: 'cred-1', counter: 0 })
    expect(lib.generateAuthenticationOptions.mock.calls[0]![0]).toMatchObject({ rpID: 'example.test', userVerification: 'required' })
  })

  it("a replayed challenge is refused", async () => {
    const begin = (await post('/v1/console/login/options', {})).json()
    const body = { challengeId: begin.data.challengeId, response: { id: 'cred-1' } }
    expect((await post('/v1/console/login/verify', body)).statusCode).toBe(200)
    const replay = await post('/v1/console/login/verify', body)
    expect(replay.statusCode).toBe(401)
  })

  it("answers the same refusal for an unknown passkey, a failed assertion, a suspended account and a revoked role", async () => {
    const answers: string[] = []
    answers.push((await login('unknown-cred')).json().error.message)
    lib.verifyAuthenticationResponse.mockRejectedValueOnce(new Error('bad signature'))
    answers.push((await login()).json().error.message)
    lib.verifyAuthenticationResponse.mockResolvedValueOnce({ verified: false })
    answers.push((await login()).json().error.message)
    mockDb.consoleAccount![0]!.status = 'SUSPENDED'
    answers.push((await login()).json().error.message)
    mockDb.consoleAccount![0]!.status = 'ACTIVE'
    mockDb.consoleGrant!.forEach((g) => { g.revokedAt = new Date() })
    answers.push((await login()).json().error.message)
    expect(new Set(answers)).toEqual(new Set(['Login failed']))
    expect(mockDb.consolePasskey![0]!.counter).toBe(0)
  })

  it("refuses when another assertion moved the counter first", async () => {
    lib.verifyAuthenticationResponse.mockImplementationOnce(async () => {
      mockDb.consolePasskey![0]!.counter = 3
      return { verified: true, authenticationInfo: { newCounter: 7 } }
    })
    expect((await login()).statusCode).toBe(401)
    expect(mockDb.consolePasskey![0]!.counter).toBe(3)
  })

  it("a login for a grant that is not the person's is refused, even another account's real grant", async () => {
    expect((await login('cred-1', { grantId: randomUUID() })).statusCode).toBe(401)
    await register('NODE_OPERATOR', 'node-1', 'cred-2')
    const theirs = mockDb.consoleGrant!.find((g) => g.role === 'NODE_OPERATOR')!
    expect((await login('cred-1', { grantId: theirs.id })).statusCode).toBe(401)
  })

  it("a registration challenge cannot be used to log in", async () => {
    const { invite, begin } = await startRegistration('ADMIN')
    const res = await post('/v1/console/login/verify', { challengeId: begin.data.challengeId, response: { id: 'cred-1' } })
    expect(res.statusCode).toBe(401)
    expect(invite.token).toBeDefined()
  })
})

describe("configuration and boundaries", () => {
  it.each([
    ['production without configuration', { isProduction: true, console: { rpId: '', origin: '' } }],
    ['an origin on another site than the RP', { console: { rpId: 'example.test', origin: 'https://evil.test' } }],
    ['production over plain http', { isProduction: true, console: { rpId: 'example.test', origin: 'http://console.example.test' } }],
  ])("refuses to sign anyone in with %s", async (_n, patch) => {
    Object.assign(mockConfig, patch)
    const res = await post('/v1/console/login/options', {})
    expect(res.statusCode).toBe(503)
    expect(res.json().error.code).toBe('CONSOLE_UNCONFIGURED')
  })

  it("Console access never reads or writes anything outside the console tables", async () => {
    await register()
    await login()
    expect([...touched]).toEqual([])
  })

  it("rejects extra fields and malformed values before any work", async () => {
    expect((await post('/v1/console/login/verify', { challengeId: 'nope', response: { id: 'a' } })).statusCode).toBe(400)
    expect((await post('/v1/console/register/options', { token: hex(32), displayName: '' })).statusCode).toBe(400)
    expect((await post('/v1/console/login/verify', { challengeId: hex(16), response: { id: 'a' }, extra: 1 })).statusCode).toBe(400)
  })
})

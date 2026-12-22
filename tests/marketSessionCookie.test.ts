/**
 * The Market's web session as a protected cookie, through the real identity routes and requireAuth: the session is
 * issued as a host-only, HttpOnly, Secure, SameSite=Strict cookie only to the Market's own origin, read back only from
 * it, revoked by logout and by a new login, and never handed to a page's script. Bearer sessions are unchanged.
 * Redis and Prisma are mocked at the boundary (a real Map; the atomic-consume script reimplemented).
 */
export {}

import nacl from 'tweetnacl'
import Fastify from 'fastify'

const MARKET = 'http://localhost:5240'
const mockConfig = {
  auth: { challengeTtlSeconds: 120, sessionTtlSeconds: 3600, wsTicketTtlSeconds: 30, marketOrigin: MARKET as string | undefined },
  rateLimit: { authMax: 1000, authWindowMs: 60000 },
}
jest.mock('../src/config', () => ({ config: mockConfig }))
jest.mock('../src/common/middleware/redis-rate-limit', () => ({ createSharedRateLimit: () => async () => undefined }))

const store = new Map<string, string>()
jest.mock('../src/common/redis', () => ({
  redis: {
    get: jest.fn((k: string) => Promise.resolve(store.get(k) ?? null)),
    set: jest.fn((k: string, v: string) => { store.set(k, v); return Promise.resolve('OK') }),
    del: jest.fn((k: string) => Promise.resolve(store.delete(k) ? 1 : 0)),
    eval: jest.fn((script: string, _n: number, ...args: unknown[]) => {
      const key = args[0] as string
      if (script.includes('ARGV[1]')) {
        if (store.get(key) === args[1]) { store.delete(key); return Promise.resolve(1) }
        return Promise.resolve(0)
      }
      const v = store.get(key)
      if (v === undefined) return Promise.resolve(null)
      store.delete(key)
      return Promise.resolve(v)
    }),
  },
}))
jest.mock('../src/common/database', () => ({ prisma: { user: { findUnique: jest.fn(() => Promise.resolve({ id: 'participant-1' })) } } }))
jest.mock('../src/modules/open-identity/identity.service', () => ({ identityService: { getParticipant: jest.fn(async (id: string) => ({ id })) } }))

// eslint-disable-next-line @typescript-eslint/no-var-requires
const { identityRoutes } = require('../src/modules/open-identity/identity.routes')
// eslint-disable-next-line @typescript-eslint/no-var-requires
const { AppError } = require('../src/common/errors')

const keypair = nacl.sign.keyPair()
const publicKey = Buffer.from(keypair.publicKey).toString('hex')

async function app() {
  const a = Fastify()
  a.setErrorHandler((e: { statusCode?: number; message: string }, _req, reply) => {
    reply.code(e instanceof AppError ? (e.statusCode ?? 500) : (e.statusCode ?? 500)).send({ success: false, message: e.message })
  })
  await a.register(identityRoutes)
  return a
}
type App = Awaited<ReturnType<typeof app>>

async function signedChallenge(a: App) {
  const r = await a.inject({ method: 'POST', url: '/v1/identity/challenge', payload: { publicKey } })
  const challenge = r.json().data.challenge as string
  return { publicKey, signature: Buffer.from(nacl.sign.detached(new Uint8Array(Buffer.from(challenge, 'utf8')), keypair.secretKey)).toString('hex') }
}

const cookieHeaders = (extra: Record<string, string> = {}) => ({ origin: MARKET, 'content-type': 'application/json', 'x-sails-session': 'cookie', ...extra })
const tokenOf = (setCookie: string) => /__Host-sails_session=([0-9a-f]{64})/.exec(setCookie)?.[1]

async function cookieLogin(a: App, extra: Record<string, string> = {}) {
  const r = await a.inject({ method: 'POST', url: '/v1/identity/authenticate', headers: cookieHeaders(extra), payload: await signedChallenge(a) })
  return { r, setCookie: String(r.headers['set-cookie'] ?? ''), token: tokenOf(String(r.headers['set-cookie'] ?? '')) }
}
const me = (a: App, headers: Record<string, string>) => a.inject({ method: 'GET', url: '/v1/identity/me', headers })
const cookie = (t: string) => `__Host-sails_session=${t}`

beforeEach(() => { store.clear(); mockConfig.auth.marketOrigin = MARKET })

describe("Market session cookie", () => {
  it("a login from the Market sets a host-only, HttpOnly, Secure, SameSite=Strict cookie and puts no token in the body", async () => {
    const a = await app()
    const { r, setCookie, token } = await cookieLogin(a)
    expect(r.statusCode).toBe(200)
    expect(token).toBeDefined()
    expect(setCookie).toBe(`__Host-sails_session=${token}; Path=/; Secure; HttpOnly; SameSite=Strict; Max-Age=3600`)
    expect(r.json().data).toEqual({ participantId: 'participant-1' })
    expect(r.body).not.toContain(token!)
  })

  it("the Market's own requests ride the cookie: a page reload keeps the session, no login", async () => {
    const a = await app()
    const { token } = await cookieLogin(a)
    expect((await me(a, { cookie: cookie(token!) })).statusCode).toBe(200) // a browser sends no Origin on a same-origin GET
    const ticket = await a.inject({ method: 'POST', url: '/v1/identity/ws-ticket', headers: { origin: MARKET, 'content-type': 'application/json', cookie: cookie(token!) }, payload: {} })
    expect(ticket.statusCode).toBe(200)
  })

  it("logout ends the session now and clears the cookie: the next request is refused", async () => {
    const a = await app()
    const { token } = await cookieLogin(a)
    const out = await a.inject({ method: 'POST', url: '/v1/identity/logout', headers: { origin: MARKET, 'content-type': 'application/json', cookie: cookie(token!) }, payload: {} })
    expect(out.statusCode).toBe(200)
    expect(String(out.headers['set-cookie'])).toBe('__Host-sails_session=; Path=/; Secure; HttpOnly; SameSite=Strict; Max-Age=0')
    expect((await me(a, { cookie: cookie(token!) })).statusCode).toBe(401)
  })

  it("a new login ends the session it replaces", async () => {
    const a = await app()
    const first = await cookieLogin(a)
    const second = await cookieLogin(a, { cookie: cookie(first.token!) })
    expect(second.token).toBeDefined()
    expect(second.token).not.toBe(first.token)
    expect((await me(a, { cookie: cookie(first.token!) })).statusCode).toBe(401)
    expect((await me(a, { cookie: cookie(second.token!) })).statusCode).toBe(200)
  })

  it("refuses a cookie request with no cookie, an expired or revoked one (401), or from elsewhere: another Origin, a change without Origin or not JSON (403)", async () => {
    const a = await app()
    const { token } = await cookieLogin(a)
    expect((await me(a, { origin: MARKET })).statusCode).toBe(401)
    expect((await me(a, { origin: 'https://evil.example', cookie: cookie(token!) })).statusCode).toBe(403) // a read naming another origin
    expect((await a.inject({ method: 'HEAD', url: '/v1/identity/me', headers: { origin: 'https://evil.example', cookie: cookie(token!) } })).statusCode).toBe(403)
    const ticketWith = (headers: Record<string, string>) => a.inject({ method: 'POST', url: '/v1/identity/ws-ticket', headers: { 'content-type': 'application/json', cookie: cookie(token!), ...headers }, payload: {} })
    expect((await ticketWith({})).statusCode).toBe(403) // a state-changing cookie request with no Origin
    expect((await ticketWith({ origin: 'https://evil.example' })).statusCode).toBe(403)
    expect((await ticketWith({ origin: MARKET })).statusCode).toBe(200)
    // A plain-text body (a cross-site "simple" request) reaches the check and is refused; a form body never gets in.
    const text = await a.inject({ method: 'POST', url: '/v1/identity/ws-ticket', headers: { origin: MARKET, 'content-type': 'text/plain', cookie: cookie(token!) }, payload: 'a=1' })
    expect(text.statusCode).toBe(403)
    const form = await a.inject({ method: 'POST', url: '/v1/identity/ws-ticket', headers: { origin: MARKET, 'content-type': 'application/x-www-form-urlencoded', cookie: cookie(token!) }, payload: 'a=1' })
    expect(form.statusCode).not.toBe(200)
    store.clear() // expired (TTL gone) or revoked: the same missing key
    expect((await me(a, { cookie: cookie(token!) })).statusCode).toBe(401)
  })

  it("refuses a cookie login from another origin or with no Origin, and mints no session (login forgery)", async () => {
    const a = await app()
    for (const origin of ['https://evil.example', undefined]) {
      const before = [...store.keys()].filter((k) => k.startsWith('auth:session:')).length
      const headers: Record<string, string> = { 'content-type': 'application/json', 'x-sails-session': 'cookie', ...(origin ? { origin } : {}) }
      const r = await a.inject({ method: 'POST', url: '/v1/identity/authenticate', headers, payload: await signedChallenge(a) })
      expect(r.statusCode).toBe(403)
      expect(r.headers['set-cookie']).toBeUndefined()
      expect([...store.keys()].filter((k) => k.startsWith('auth:session:')).length).toBe(before)
    }
  })

  it("with no Market origin configured there are no cookie sessions at all", async () => {
    const a = await app()
    const { token } = await cookieLogin(a)
    mockConfig.auth.marketOrigin = undefined
    expect((await me(a, { cookie: cookie(token!) })).statusCode).toBe(401)
    expect((await cookieLogin(a)).r.statusCode).toBe(401)
  })

  it("partner wallets keep the Bearer session unchanged, and a Bearer beats a cookie", async () => {
    const a = await app()
    const r = await a.inject({ method: 'POST', url: '/v1/identity/authenticate', payload: await signedChallenge(a) })
    expect(r.headers['set-cookie']).toBeUndefined()
    const bearer = r.json().data.sessionToken as string
    expect((await me(a, { authorization: `Bearer ${bearer}` })).statusCode).toBe(200) // no Origin needed for Bearer
    expect((await me(a, { authorization: `Bearer ${bearer}`, cookie: cookie('f'.repeat(64)) })).statusCode).toBe(200)
    const out = await a.inject({ method: 'POST', url: '/v1/identity/logout', headers: { authorization: `Bearer ${bearer}` } })
    expect(out.headers['set-cookie']).toBeUndefined()
    expect((await me(a, { authorization: `Bearer ${bearer}` })).statusCode).toBe(401)
  })
})

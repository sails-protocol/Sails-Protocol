// Sails Console wallet link (#885, J1). The verifier is REAL (vectors against the WDK in bitcoinMessage.test.ts); the test
// wallet below signs the same BIP-137 P2WPKH format the WDK produces. Database and Redis are in-memory fakes with the
// shapes the module calls; the unique indexes are proven on real PostgreSQL in tests/integration/consoleInviteSingleUse.test.ts.
import Fastify, { type FastifyInstance } from 'fastify'
import { createHash, randomBytes, randomUUID } from 'crypto'
import { secp256k1 } from '@noble/curves/secp256k1'
import { ripemd160 } from '@noble/hashes/ripemd160'
import { sha256 } from '@noble/hashes/sha256'
import * as bitcoin from 'bitcoinjs-lib'

type Row = Record<string, any>
let mockDb: Record<string, Row[]> = {}
const touched = new Set<string>()
const mockRedis = new Map<string, string>()
const mockConfig = { isProduction: false, auth: { sessionTtlSeconds: 600 }, rateLimit: { authMax: 1000, authWindowMs: 1000 }, multisig: { network: 'regtest' }, console: { rpId: 'example.test', origin: 'https://console.example.test' } }

jest.mock('@simplewebauthn/server', () => ({}), { virtual: true })
jest.mock('../src/config', () => ({ config: mockConfig }))
jest.mock('../src/common/middleware/redis-rate-limit', () => ({ createSharedRateLimit: () => async () => undefined }))
jest.mock('../src/common/redis/atomic-consume', () => ({ atomicConsume: async (k: string) => { const v = mockRedis.get(k) ?? null; mockRedis.delete(k); return v } }))
jest.mock('../src/common/redis', () => ({
  redis: {
    get: async (k: string) => mockRedis.get(k) ?? null,
    set: async (k: string, v: string) => { mockRedis.set(k, v); return 'OK' },
    del: async (k: string) => Number(mockRedis.delete(k)),
  },
}))
jest.mock('../src/common/database', () => {
  const matches = (row: Row, where: Row): boolean => Object.entries(where).every(([k, v]) => (row[k] ?? null) === v)
  const table = (name: string) => {
    const rows = () => mockDb[name]!
    return {
      create: async ({ data }: Row) => {
        if (name === 'consoleWalletBinding') {
          const live = rows().filter((r) => r.status === 'ACTIVE')
          if (live.some((r) => r.scopeId === data.scopeId && r.asset === data.asset && r.network === data.network) ||
              live.some((r) => r.address === data.address && r.asset === data.asset && r.network === data.network)) throw Object.assign(new Error('unique violation'), { code: 'P2002' })
        }
        const row = { id: require('crypto').randomUUID(), status: 'ACTIVE', replacedAt: null, provedAt: new Date(), ...data }
        rows().push(row)
        return { ...row }
      },
      findUnique: async ({ where, include }: Row) => {
        const row = rows().find((r) => matches(r, where))
        return row && include?.account ? { ...row, account: mockDb.consoleAccount!.find((a) => a.id === row.accountId) } : row ? { ...row } : null
      },
      findFirst: async ({ where }: Row) => { const r = rows().find((x) => matches(x, where)); return r ? { ...r } : null },
      findMany: async ({ where }: Row) => rows().filter((r) => matches(r, where)).map((r) => ({ ...r })),
      updateMany: async ({ where, data }: Row) => { const hit = rows().filter((r) => matches(r, where)); hit.forEach((r) => Object.assign(r, data)); return { count: hit.length } },
    }
  }
  const real: Row = Object.fromEntries(['consoleAccount', 'consoleGrant', 'consoleWalletBinding', 'consoleAuditEvent'].map((n) => [n, table(n)]))
  real.$queryRaw = async (_s: unknown, grantId: string) => (mockDb.consoleGrant!.some((g) => g.id === grantId && !g.revokedAt) ? [{ id: grantId }] : [])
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

import { AppError } from '../src/common/errors'
import { consoleRoutes } from '../src/modules/open-console/console.routes'
import { consoleWalletRoutes } from '../src/modules/open-console/console.wallet.routes'
import { createSession } from '../src/modules/open-console/console.session'
import { activeBinding, applyBinding, beginWalletLink, bindingAt, FRESH_AUTH_MS } from '../src/modules/open-console/console.wallet'
import { revokeGrant } from '../src/modules/open-console/console.service'
import { prisma } from '../src/common/database'

/** A test wallet: signs messages exactly like the WDK's BIP-84 account (BIP-137, header 39 + recovery id). */
function wallet(hrp = 'bcrt') {
  const priv = randomBytes(32)
  const pub = secp256k1.getPublicKey(priv, true)
  const address = bitcoin.address.toBech32(Buffer.from(ripemd160(sha256(pub))), 0, hrp)
  const sign = (message: string) => {
    const body = Buffer.from(message, 'utf8')
    const digest = sha256(sha256(Buffer.concat([Buffer.from('\x18Bitcoin Signed Message:\n', 'latin1'), (body.length < 253 ? Buffer.from([body.length]) : Buffer.from([0xfd, body.length & 0xff, body.length >> 8])), body])))
    const sig = secp256k1.sign(digest, priv)
    return Buffer.concat([Buffer.from([39 + sig.recovery]), Buffer.from(sig.toCompactRawBytes())]).toString('base64')
  }
  return { address, sign }
}

let app: FastifyInstance
const ROLE_SCOPE: Record<string, string> = { WALLET_INTEGRATOR: 'user-integrator', ARBITER: 'user-arbiter', NODE_OPERATOR: 'user-node' }

async function person(role = 'WALLET_INTEGRATOR', scopeId = ROLE_SCOPE[role] ?? '', authAt = Date.now()) {
  const account = { id: randomUUID(), displayName: 'p', status: 'ACTIVE' }
  const grant = { id: randomUUID(), accountId: account.id, role, scopeId, revokedAt: null }
  mockDb.consoleAccount!.push(account); mockDb.consoleGrant!.push(grant)
  const { token } = await createSession(account.id, grant.id, authAt)
  return { account, grant, token }
}
const call = (method: 'GET' | 'POST', url: string, token: string, payload?: unknown) =>
  app.inject({ method, url, payload: payload as any, headers: { authorization: `Bearer ${token}` } })
const challenge = (p: { token: string }, address: string, network = 'regtest') =>
  call('POST', '/v1/console/wallet/challenge', p.token, { asset: 'BTC', network, address })
async function link(p: { token: string }, w = wallet()) {
  const c = (await challenge(p, w.address)).json().data
  const res = await call('POST', '/v1/console/wallet/binding', p.token, { challengeId: c.challengeId, address: w.address, signature: w.sign(c.message) })
  return { res, c, w }
}

beforeEach(async () => {
  mockDb = { consoleAccount: [], consoleGrant: [], consoleWalletBinding: [], consoleAuditEvent: [] }
  touched.clear(); mockRedis.clear()
  app = Fastify()
  app.setErrorHandler((err: any, _req, reply) => reply.code(err instanceof AppError ? err.statusCode : 400).send({ success: false, error: { code: err.code, message: err.message } }))
  await app.register(consoleRoutes)
  await app.register(consoleWalletRoutes)
})
afterEach(() => app.close())

describe("console wallet link", () => {
  it("links an address whose key signed the one-use message, storing only public data", async () => {
    const p = await person()
    const { res, c, w } = await link(p)
    expect(res.statusCode).toBe(201)
    expect(res.json().data).toMatchObject({ address: w.address, asset: 'BTC', network: 'regtest' })
    expect(c.message).toContain(`grant:${p.grant.id}`)
    expect(c.message).toContain(`address:${w.address}`)
    expect(c.message).toContain(`account:${p.account.id}`)
    const stored = mockDb.consoleWalletBinding![0]!
    expect(Object.keys(stored).sort()).toEqual(['address', 'asset', 'grantId', 'id', 'message', 'network', 'provedAt', 'replacedAt', 'scopeId', 'signature', 'status'])
    expect(await activeBinding('user-integrator', 'BTC', 'regtest')).toMatchObject({ address: w.address })
  })

  it("lists only what the node offers: BTC on its own network", async () => {
    const p = await person()
    const res = await call('GET', '/v1/console/wallet/options', p.token)
    expect(res.json().data).toEqual([{ asset: 'BTC', network: 'regtest', addressType: 'P2WPKH' }])
    expect((await challenge(p, wallet().address, 'mainnet')).statusCode).toBe(400)
    expect((await call('POST', '/v1/console/wallet/challenge', p.token, { asset: 'LBTC', network: 'regtest', address: wallet().address })).statusCode).toBe(400)
  })

  it("refuses a reused challenge", async () => {
    const p = await person(); const w = wallet()
    const c = (await challenge(p, w.address)).json().data
    const body = { challengeId: c.challengeId, address: w.address, signature: w.sign(c.message) }
    expect((await call('POST', '/v1/console/wallet/binding', p.token, body)).statusCode).toBe(201)
    expect((await call('POST', '/v1/console/wallet/binding', p.token, body)).statusCode).toBe(403)
    expect(mockDb.consoleWalletBinding).toHaveLength(1)
  })

  it("refuses a challenge used from another grant or another account", async () => {
    const p = await person('WALLET_INTEGRATOR'); const other = await person('ARBITER'); const w = wallet()
    const c = (await challenge(p, w.address)).json().data
    const res = await call('POST', '/v1/console/wallet/binding', other.token, { challengeId: c.challengeId, address: w.address, signature: w.sign(c.message) })
    expect(res.statusCode).toBe(403)
    expect(mockDb.consoleWalletBinding).toHaveLength(0)
  })

  it("refuses a signature by another key, over another message, or for another address than the challenge", async () => {
    const p = await person(); const w = wallet(); const thief = wallet()
    const a = (await challenge(p, w.address)).json().data
    expect((await call('POST', '/v1/console/wallet/binding', p.token, { challengeId: a.challengeId, address: w.address, signature: thief.sign(a.message) })).statusCode).toBe(403)
    const b = (await challenge(p, w.address)).json().data
    expect((await call('POST', '/v1/console/wallet/binding', p.token, { challengeId: b.challengeId, address: w.address, signature: w.sign(b.message + '!') })).statusCode).toBe(403)
    const c = (await challenge(p, w.address)).json().data
    expect((await call('POST', '/v1/console/wallet/binding', p.token, { challengeId: c.challengeId, address: thief.address, signature: thief.sign(c.message) })).statusCode).toBe(403)
    expect(mockDb.consoleWalletBinding).toHaveLength(0)
  })

  it("refuses an address of another network than the node's", async () => {
    const p = await person(); const mainnet = wallet('bc')
    const c = (await challenge(p, mainnet.address)).json().data
    const res = await call('POST', '/v1/console/wallet/binding', p.token, { challengeId: c.challengeId, address: mainnet.address, signature: mainnet.sign(c.message) })
    expect(res.statusCode).toBe(403)
  })

  it("refuses an address already live under another scope, and the same address twice in one scope", async () => {
    const a = await person('WALLET_INTEGRATOR'); const b = await person('ARBITER'); const w = wallet()
    expect((await link(a, w)).res.statusCode).toBe(201)
    expect((await link(b, w)).res.statusCode).toBe(403)
    expect((await link(a, w)).res.statusCode).toBe(403)
    expect(mockDb.consoleWalletBinding).toHaveLength(1)
  })

  it("lets only the three receiving roles link, each only in its own scope", async () => {
    for (const role of ['TREASURY_VIEW', 'ADMIN']) {
      const p = await person(role, '')
      expect((await challenge(p, wallet().address)).statusCode).toBe(403)
    }
    for (const role of ['WALLET_INTEGRATOR', 'ARBITER', 'NODE_OPERATOR']) {
      const p = await person(role)
      expect((await link(p)).res.statusCode).toBe(201)
    }
    expect(mockDb.consoleWalletBinding!.map((r) => r.scopeId).sort()).toEqual(['user-arbiter', 'user-integrator', 'user-node'])
  })

  it("replaces a live link only with a passkey presented in the last 5 minutes, and keeps the old one as REPLACED", async () => {
    const p = await person(); const first = wallet(); const second = wallet()
    expect((await link(p, first)).res.statusCode).toBe(201)
    const afterFirst = new Date()
    const linkedAt = mockDb.consoleWalletBinding![0]!.provedAt
    expect(linkedAt).toBeDefined()

    const stale = await createSession(p.account.id, p.grant.id, Date.now() - FRESH_AUTH_MS - 1000)
    const refused = await challenge({ token: stale.token }, second.address)
    expect(refused.statusCode).toBe(403)
    expect(refused.json().error.code).toBe('REAUTH_REQUIRED')

    const freshSession = await createSession(p.account.id, p.grant.id)
    const c = (await challenge({ token: freshSession.token }, second.address)).json().data
    expect(c.message).toContain('operation:REPLACE')
    const res = await call('POST', '/v1/console/wallet/binding', freshSession.token, { challengeId: c.challengeId, address: second.address, signature: second.sign(c.message) })
    expect(res.statusCode).toBe(201)
    expect(mockDb.consoleWalletBinding!.map((r) => r.status).sort()).toEqual(['ACTIVE', 'REPLACED'])
    expect(await activeBinding('user-integrator', 'BTC', 'regtest')).toMatchObject({ address: second.address })
    // A lot authorised before the change still sees the address that was live then.
    expect(await bindingAt('user-integrator', 'BTC', 'regtest', afterFirst)).toMatchObject({ address: first.address })
    expect(await bindingAt('user-integrator', 'BTC', 'regtest', new Date(Date.now() + 1000))).toMatchObject({ address: second.address })
    expect(await bindingAt('user-integrator', 'BTC', 'regtest', new Date(0))).toBeNull()
  })

  it("answers with exactly one link at the instant of a replacement: the old one leaves when the new one arrives", async () => {
    const p = await person(); const first = wallet(); const second = wallet()
    await link(p, first)
    const fresh = await createSession(p.account.id, p.grant.id)
    const c = (await challenge(fresh, second.address)).json().data
    await call('POST', '/v1/console/wallet/binding', fresh.token, { challengeId: c.challengeId, address: second.address, signature: second.sign(c.message) })
    const [oldRow, newRow] = [mockDb.consoleWalletBinding!.find((r) => r.status === 'REPLACED')!, mockDb.consoleWalletBinding!.find((r) => r.status === 'ACTIVE')!]
    expect(oldRow.replacedAt.getTime()).toBe(newRow.provedAt.getTime())
    expect(await bindingAt('user-integrator', 'BTC', 'regtest', newRow.provedAt)).toMatchObject({ address: second.address })
    expect(await bindingAt('user-integrator', 'BTC', 'regtest', new Date(newRow.provedAt.getTime() - 1))).toMatchObject({ address: first.address })
  })

  it("refuses only a unique-index violation; any other database error is not turned into a refusal", async () => {
    const p = await person()
    const w = wallet()
    const c = (await challenge(p, w.address)).json().data
    mockDb.consoleWalletBinding!.push = (() => { throw Object.assign(new Error('connection lost'), { code: 'P1001' }) }) as any
    const res = await call('POST', '/v1/console/wallet/binding', p.token, { challengeId: c.challengeId, address: w.address, signature: w.sign(c.message) })
    expect(res.json().error.message).toBe('connection lost')
  })

  it("refuses a proof for a first link when another link was made in between (the operation changed)", async () => {
    const p = await person(); const w1 = wallet(); const w2 = wallet()
    const c2 = (await challenge(p, w2.address)).json().data
    expect(c2.message).toContain('operation:LINK')
    expect((await link(p, w1)).res.statusCode).toBe(201)
    const res = await call('POST', '/v1/console/wallet/binding', p.token, { challengeId: c2.challengeId, address: w2.address, signature: w2.sign(c2.message) })
    expect(res.statusCode).toBe(403)
    expect(mockDb.consoleWalletBinding).toHaveLength(1)
  })

  it("refuses a replacement whose passkey went stale between the challenge and the proof", async () => {
    const p = await person(); const first = wallet(); const second = wallet()
    await link(p, first)
    const session = await createSession(p.account.id, p.grant.id, Date.now() - FRESH_AUTH_MS + 50)
    const c = (await challenge({ token: session.token }, second.address)).json().data
    mockRedis.set(`console:session:${createHash('sha256').update(session.token).digest('hex')}`, JSON.stringify({ accountId: p.account.id, grantId: p.grant.id, authAt: Date.now() - FRESH_AUTH_MS - 5000 }))
    const res = await call('POST', '/v1/console/wallet/binding', session.token, { challengeId: c.challengeId, address: second.address, signature: second.sign(c.message) })
    expect(res.statusCode).toBe(403)
    expect(mockDb.consoleWalletBinding!.filter((r) => r.status === 'ACTIVE')[0]!.address).toBe(first.address)
  })

  it("a role switch keeps the real passkey time, so it cannot make a stale session fresh", async () => {
    const p = await person('WALLET_INTEGRATOR', 'user-x', Date.now() - FRESH_AUTH_MS - 1000)
    const second = { id: randomUUID(), accountId: p.account.id, role: 'ARBITER', scopeId: 'user-x', revokedAt: null }
    mockDb.consoleGrant!.push(second)
    const switched = (await call('POST', '/v1/console/session/role', p.token, { grantId: second.id })).json().data
    expect(switched.token).toBeDefined()
    const w = wallet()
    const res = await challenge({ token: switched.token }, w.address)
    expect(res.statusCode).toBe(403)
    expect(res.json().error.code).toBe('REAUTH_REQUIRED')
  })

  it("the first link needs a login made in the last five minutes too", async () => {
    const p = await person('WALLET_INTEGRATOR', 'user-integrator', Date.now() - FRESH_AUTH_MS - 1000)
    const res = await challenge(p, wallet().address)
    expect(res.statusCode).toBe(403)
    expect(res.json().error.code).toBe('REAUTH_REQUIRED')
    expect(mockDb.consoleWalletBinding).toHaveLength(0)
  })

  it("revoking the grant ends its live link in the same transaction, and keeps the history", async () => {
    const p = await person(); const w = wallet()
    await link(p, w)
    await new Promise((r) => setTimeout(r, 5))
    const at = new Date()
    expect(await activeBinding('user-integrator', 'BTC', 'regtest')).toMatchObject({ address: w.address })
    await new Promise((r) => setTimeout(r, 5))
    await revokeGrant(randomUUID(), p.grant.id)
    expect(await activeBinding('user-integrator', 'BTC', 'regtest')).toBeNull()
    expect(await bindingAt('user-integrator', 'BTC', 'regtest', at)).toMatchObject({ address: w.address })
    expect(mockDb.consoleWalletBinding).toHaveLength(1)
    expect(mockDb.consoleWalletBinding![0]).toMatchObject({ status: 'REPLACED' })
    expect(mockDb.consoleWalletBinding![0]!.replacedAt).toEqual(p.grant.revokedAt)
  })

  it("the node's own collection address cannot be linked, at the challenge or at the proof", async () => {
    const p = await person(); const w = wallet()
    const ctx = { accountId: p.account.id, grantId: p.grant.id, role: 'WALLET_INTEGRATOR', scopeId: 'user-integrator', authAt: Date.now() } as any
    ;(mockConfig as any).settlement = { protocolFeeCollectionAddress: w.address.toUpperCase() }
    try {
      expect((await challenge(p, w.address)).statusCode).toBe(403)
      await expect(prisma.$transaction((tx: any) => applyBinding(tx, ctx, { asset: 'BTC', network: 'regtest', operation: 'LINK', message: 'm' }, { address: w.address, signature: 's' }))).rejects.toMatchObject({ statusCode: 403 })
      expect(mockDb.consoleWalletBinding).toHaveLength(0)
    } finally { delete (mockConfig as any).settlement }
    expect((await challenge(p, w.address)).statusCode).toBe(200)
  })

  it("a link is refused for a grant that was revoked after the session read it", async () => {
    const p = await person(); const w = wallet()
    const c = (await challenge(p, w.address)).json().data
    p.grant.revokedAt = new Date() as any
    const res = await call('POST', '/v1/console/wallet/binding', p.token, { challengeId: c.challengeId, address: w.address, signature: w.sign(c.message) })
    expect([401, 403]).toContain(res.statusCode)
    expect(mockDb.consoleWalletBinding).toHaveLength(0)
    const ctx = { accountId: p.account.id, grantId: p.grant.id, role: 'WALLET_INTEGRATOR', scopeId: 'user-integrator', authAt: Date.now() } as any
    await expect(prisma.$transaction((tx: any) => applyBinding(tx, ctx, { asset: 'BTC', network: 'regtest', operation: 'LINK', message: 'm' }, { address: w.address, signature: 's' }))).rejects.toMatchObject({ statusCode: 403 })
    expect(mockDb.consoleWalletBinding).toHaveLength(0)
  })

  it("treasury, admin and any unscoped grant cannot link, whatever route reaches the service", async () => {
    for (const role of ['TREASURY_VIEW', 'ADMIN']) {
      const p = await person(role, '')
      const ctx = { accountId: p.account.id, grantId: p.grant.id, role, scopeId: '', authAt: Date.now() } as any
      await expect(beginWalletLink(ctx, { asset: 'BTC', network: 'regtest', address: wallet().address })).rejects.toMatchObject({ statusCode: 403 })
      await expect(prisma.$transaction((tx: any) => applyBinding(tx, ctx, { asset: 'BTC', network: 'regtest', operation: 'LINK', message: 'm' }, { address: wallet().address, signature: 's' }))).rejects.toMatchObject({ statusCode: 403 })
    }
    const scopeless = { accountId: 'a', grantId: 'g', role: 'WALLET_INTEGRATOR', scopeId: '', authAt: Date.now() } as any
    await expect(beginWalletLink(scopeless, { asset: 'BTC', network: 'regtest', address: wallet().address })).rejects.toMatchObject({ statusCode: 403 })
    expect(mockDb.consoleWalletBinding).toHaveLength(0)
  })

  it("never touches anything outside the console tables", async () => {
    const p = await person(); await link(p)
    expect([...touched]).toEqual([])
  })
})

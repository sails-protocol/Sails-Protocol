// Sails Console access (#885): the refusals. The database and Redis are in-memory fakes with the same shapes the
// module calls; single use under real concurrency is proven in tests/integration/consoleInviteSingleUse.test.ts.
import Fastify, { type FastifyInstance } from 'fastify'
import { randomUUID } from 'crypto'

type Row = Record<string, any>
const mockDb: Record<string, Row[]> = { consoleAccount: [], consoleGrant: [], consoleInvite: [], consoleAuditEvent: [], consoleWalletBinding: [], user: [] }
const mockRedis = new Map<string, string>()
const mockConfig = { isProduction: false, auth: { sessionTtlSeconds: 60 }, console: { rpId: '', origin: '' } }

jest.mock('../src/config', () => ({ config: mockConfig }))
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
    if (v && typeof v === 'object' && 'gt' in v) return row[k] > (v as Row).gt
    return (row[k] ?? null) === v
  })
  const table = (name: string) => {
    const rows = () => mockDb[name]!
    const withAccount = (row: Row | undefined, include?: Row) =>
      row && include?.account ? { ...row, account: mockDb.consoleAccount!.find((a) => a.id === row.accountId) } : row ?? null
    const create = async ({ data }: Row) => {
      const row = { id: require('crypto').randomUUID(), status: 'ACTIVE', revokedAt: null, usedAt: null, ...data }
      rows().push(row)
      return row
    }
    return {
      create,
      findUnique: async ({ where, include }: Row) => withAccount(rows().find((r) => matches(r, where)), include),
      findMany: async ({ where }: Row) => rows().filter((r) => matches(r, where)),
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
  const prisma: Row = Object.fromEntries(['consoleAccount', 'consoleGrant', 'consoleInvite', 'consoleAuditEvent', 'consoleWalletBinding', 'user'].map((n) => [n, table(n)]))
  prisma.$transaction = async (fn: (tx: Row) => unknown) => fn(prisma)
  return { prisma }
})

import { AppError } from '../src/common/errors'
import { consoleRoutes } from '../src/modules/open-console/console.routes'
import { createSession } from '../src/modules/open-console/console.session'
import { acceptInvite, createInvite, type ConsoleRole } from '../src/modules/open-console/console.service'

let app: FastifyInstance
beforeAll(async () => {
  app = Fastify()
  app.setErrorHandler((error, _req, reply) => {
    const e = error as AppError
    reply.code(e.statusCode ?? 400).send({ error: e.code })
  })
  await app.register(consoleRoutes)
})
afterAll(async () => { await app.close() })
beforeEach(() => {
  for (const rows of Object.values(mockDb)) rows.length = 0
  mockRedis.clear()
  for (const id of ['integrator-1', 'integrator-2', 'arbiter-1', 'arbiter-2', 'node-1']) mockDb.user!.push({ id })
  Object.assign(mockConfig, { isProduction: false, console: { rpId: '', origin: '' } })
})

async function member(role: ConsoleRole, scopeId = '') {
  const { token } = await createInvite('bootstrap', { role, scopeId, ttlHours: 1 })
  const grant = await acceptInvite(token, { displayName: `${role}-${randomUUID()}` })
  const session = await createSession(grant.accountId, grant.grantId)
  return { ...grant, token: session.token }
}
const call = (method: 'GET' | 'POST' | 'DELETE', url: string, token?: string, payload?: object) =>
  app.inject({ method, url, payload, headers: token ? { authorization: `Bearer ${token}` } : {} })
const newInvite = { role: 'ARBITER', scopeId: 'arbiter-1' }

describe("console access", () => {
  it("refuses a request with no session, and a trading session token", async () => {
    mockRedis.set('auth:session:trading-token', 'user-1')
    expect((await call('GET', '/v1/console/me')).statusCode).toBe(401)
    expect((await call('GET', '/v1/console/me', 'trading-token')).statusCode).toBe(401)
  })

  it("keeps console sessions out of the trading session namespace", async () => {
    await member('ADMIN')
    expect([...mockRedis.keys()].every((k) => k.startsWith('console:session:'))).toBe(true)
  })

  it("returns only the caller's own scope and grants", async () => {
    const one = await member('WALLET_INTEGRATOR', 'integrator-1')
    await member('WALLET_INTEGRATOR', 'integrator-2')
    const body = (await call('GET', '/v1/console/me', one.token)).json()
    expect(body.data.active.scopeId).toBe('integrator-1')
    expect(body.data.grants).toHaveLength(1)
    expect(JSON.stringify(body)).not.toContain('integrator-2')
  })

  it("lets only ADMIN invite, suspend and revoke", async () => {
    const other = await member('WALLET_INTEGRATOR', 'integrator-1')
    const target = await member('ARBITER', 'arbiter-1')
    expect((await call('POST', '/v1/console/invites', other.token, newInvite)).statusCode).toBe(403)
    expect((await call('POST', `/v1/console/accounts/${target.accountId}/suspend`, other.token)).statusCode).toBe(403)
    expect((await call('POST', `/v1/console/grants/${target.grantId}/revoke`, other.token)).statusCode).toBe(403)
    const admin = await member('ADMIN')
    expect((await call('POST', '/v1/console/invites', admin.token, newInvite)).statusCode).toBe(201)
  })

  it("stores only the hash of an invitation and spends it once", async () => {
    const { token } = await createInvite('bootstrap', { role: 'ARBITER', scopeId: 'arbiter-1', ttlHours: 1 })
    expect(JSON.stringify(mockDb)).not.toContain(token)
    await acceptInvite(token, { displayName: 'first' })
    await expect(acceptInvite(token, { displayName: 'second' })).rejects.toThrow('Invitation is not valid')
    expect(mockDb.consoleAccount).toHaveLength(1)
  })

  it("refuses an expired invitation", async () => {
    const { token } = await createInvite('bootstrap', { role: 'ARBITER', scopeId: 'arbiter-1', ttlHours: 1 })
    mockDb.consoleInvite![0]!.expiresAt = new Date(Date.now() - 1)
    await expect(acceptInvite(token, { displayName: 'late' })).rejects.toThrow('Invitation is not valid')
  })

  it("binds every role to a scope except ADMIN and TREASURY_VIEW", async () => {
    await expect(createInvite('a', { role: 'ARBITER', scopeId: '', ttlHours: 1 })).rejects.toThrow('requires a scopeId')
    await expect(createInvite('a', { role: 'ADMIN', scopeId: 'x', ttlHours: 1 })).rejects.toThrow('does not accept')
    await expect(createInvite('a', { role: 'ARBITER', scopeId: 'nobody', ttlHours: 1 })).rejects.toThrow('not a registered participant')
    expect(mockDb.consoleInvite).toHaveLength(0)
  })

  it("applies suspension and revocation to an open session at once", async () => {
    const admin = await member('ADMIN')
    const suspended = await member('ARBITER', 'arbiter-1')
    const revoked = await member('NODE_OPERATOR', 'node-1')
    expect((await call('GET', '/v1/console/me', suspended.token)).statusCode).toBe(200)
    await call('POST', `/v1/console/accounts/${suspended.accountId}/suspend`, admin.token)
    await call('POST', `/v1/console/grants/${revoked.grantId}/revoke`, admin.token)
    expect((await call('GET', '/v1/console/me', suspended.token)).statusCode).toBe(401)
    expect((await call('GET', '/v1/console/me', revoked.token)).statusCode).toBe(401)
    await expect(createSession(suspended.accountId, suspended.grantId)).rejects.toThrow('Role is not available')
  })

  it("does not let an ADMIN suspend or revoke itself", async () => {
    const admin = await member('ADMIN')
    expect((await call('POST', `/v1/console/accounts/${admin.accountId}/suspend`, admin.token)).statusCode).toBe(403)
    expect((await call('POST', `/v1/console/grants/${admin.grantId}/revoke`, admin.token)).statusCode).toBe(403)
  })

  it("holds one active role per token and ends the old token on a switch", async () => {
    const first = await member('WALLET_INTEGRATOR', 'integrator-1')
    const { token } = await createInvite('bootstrap', { role: 'ARBITER', scopeId: 'arbiter-1', ttlHours: 1 })
    const second = (await call('POST', '/v1/console/invites/accept', first.token, { token })).json().data
    const switched = (await call('POST', '/v1/console/session/role', first.token, { grantId: second.grantId })).json().data
    expect((await call('GET', '/v1/console/me', first.token)).statusCode).toBe(401)
    expect((await call('GET', '/v1/console/me', switched.token)).json().data.active.role).toBe('ARBITER')
  })

  it("refuses to switch into another account's grant, or into ADMIN without a new login", async () => {
    const caller = await member('ARBITER', 'arbiter-1')
    const stranger = await member('ARBITER', 'arbiter-2')
    expect((await call('POST', '/v1/console/session/role', caller.token, { grantId: stranger.grantId })).statusCode).toBe(403)
    const { token } = await createInvite('bootstrap', { role: 'ADMIN', scopeId: '', ttlHours: 1 })
    const adminGrant = (await call('POST', '/v1/console/invites/accept', caller.token, { token })).json().data
    const res = await call('POST', '/v1/console/session/role', caller.token, { grantId: adminGrant.grantId })
    expect(res.json().error).toBe('REAUTH_REQUIRED')
  })

  it("ends a session on logout", async () => {
    const one = await member('ARBITER', 'arbiter-1')
    await call('DELETE', '/v1/console/session', one.token)
    expect((await call('GET', '/v1/console/me', one.token)).statusCode).toBe(401)
  })

  it("refuses everything in production until the domain is configured", async () => {
    const one = await member('ARBITER', 'arbiter-1')
    mockConfig.isProduction = true
    expect((await call('GET', '/v1/console/me', one.token)).statusCode).toBe(503)
    mockConfig.console = { rpId: 'console.example', origin: 'https://console.example' }
    expect((await call('GET', '/v1/console/me', one.token)).statusCode).toBe(200)
  })
})

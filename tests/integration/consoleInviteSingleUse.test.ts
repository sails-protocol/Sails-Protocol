/**
 * #885 - against real PostgreSQL: a Console invitation has one winner under concurrency, and the scope rule of a role
 * is held by the database itself, not only by the service.
 */
import { Client } from 'pg'
import { createPostgresIntegrationHarness } from './postgresTestHarness'

jest.setTimeout(60_000)

describe("console access (real PostgreSQL)", () => {
  const pg = createPostgresIntegrationHarness()
  let admin: Client
  let service: typeof import('../../src/modules/open-console/console.service')

  beforeAll(async () => {
    await pg.probe()
    pg.requirePostgres('console invitation single use')
    admin = new Client({ connectionString: pg.getUrl() })
    await admin.connect()
    service = require('../../src/modules/open-console/console.service')
  })

  afterAll(async () => {
    await require('../../src/common/database').prisma.$disconnect().catch(() => {})
    // console.wallet loads the Redis client; left open, Jest never exits and the CI job runs to its 6h limit
    await require('../../src/common/redis').redis.quit().catch(() => {})
    await admin?.end()
  })

  it("lets exactly one of several concurrent acceptances spend an invitation", async () => {
    const name = `console-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`
    const { token, inviteId } = await service.createInvite(name, { role: 'ADMIN', scopeId: '', ttlHours: 1 })
    const results = await Promise.allSettled([1, 2, 3, 4, 5].map(() => service.acceptInvite(token, { displayName: name })))

    expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1)
    for (const r of results) if (r.status === 'rejected') expect(String(r.reason.message)).toBe('Invitation is not valid')
    const { rows: [accounts] } = await admin.query(`SELECT count(*)::int AS n FROM console_accounts WHERE "displayName" = $1`, [name])
    expect(accounts.n).toBe(1)
    const { rows: [audit] } = await admin.query(
      `SELECT count(*)::int AS n FROM console_audit_events e JOIN console_invites i ON i."usedBy" = e."actorId" WHERE i.id = $1 AND e.action = 'INVITE_ACCEPTED'`, [inviteId])
    expect(audit.n).toBe(1)
  })

  it("lets exactly one of several concurrent logins advance a passkey counter, and keeps a credential id unique", async () => {
    const name = `console-pk-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`
    const { token } = await service.createInvite(name, { role: 'ADMIN', scopeId: '', ttlHours: 1 })
    const { accountId } = await service.acceptInvite(token, { displayName: name })
    const { prisma } = require('../../src/common/database')
    const credentialId = `cred-${name}`
    await prisma.consolePasskey.create({ data: { accountId, credentialId, publicKey: Buffer.from([1, 2, 3]), counter: 0, transports: ['internal'] } })

    const moves = await Promise.all([1, 2, 3, 4, 5].map((n) =>
      prisma.consolePasskey.updateMany({ where: { credentialId, counter: 0 }, data: { counter: n } })))
    expect(moves.filter((m: { count: number }) => m.count === 1)).toHaveLength(1)

    await expect(prisma.consolePasskey.create({ data: { accountId, credentialId, publicKey: Buffer.from([4]), counter: 0, transports: [] } }))
      .rejects.toMatchObject({ code: 'P2002' })
  })

  it("keeps one live wallet link per scope and one live owner per address, and lets a replaced link stand aside", async () => {
    const name = `console-wl-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`
    const { token } = await service.createInvite(name, { role: 'ADMIN', scopeId: '', ttlHours: 1 })
    const { grantId } = await service.acceptInvite(token, { displayName: name })
    const { prisma } = require('../../src/common/database')
    const row = (scopeId: string, address: string, status = 'ACTIVE') => ({
      grantId, scopeId, asset: 'BTC', network: 'regtest', address, status, message: 'm', signature: 's',
      ...(status === 'REPLACED' ? { replacedAt: new Date() } : {}),
    })

    const racers = await Promise.allSettled([1, 2, 3, 4, 5].map((n) => prisma.consoleWalletBinding.create({ data: row(`${name}-s`, `${name}-a${n}`) })))
    expect(racers.filter((r) => r.status === 'fulfilled')).toHaveLength(1)

    const live = (await prisma.consoleWalletBinding.findFirst({ where: { scopeId: `${name}-s`, status: 'ACTIVE' } })) as { address: string }
    await expect(prisma.consoleWalletBinding.create({ data: row(`${name}-other`, live.address) })).rejects.toMatchObject({ code: 'P2002' })

    await prisma.consoleWalletBinding.updateMany({ where: { scopeId: `${name}-s`, status: 'ACTIVE' }, data: { status: 'REPLACED', replacedAt: new Date() } })
    await prisma.consoleWalletBinding.create({ data: row(`${name}-other`, live.address) })
    await expect(prisma.consoleWalletBinding.create({ data: row(`${name}-x`, `${name}-y`, 'REPLACED') })).resolves.toBeDefined()
  })

  it("ends with exactly one live link after concurrent first links and after concurrent replacements", async () => {
    const name = `console-cc-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`
    const { token } = await service.createInvite(name, { role: 'ADMIN', scopeId: '', ttlHours: 1 })
    const { accountId, grantId } = await service.acceptInvite(token, { displayName: name })
    const { prisma } = require('../../src/common/database')
    const { applyBinding } = require('../../src/modules/open-console/console.wallet')
    const ctx = { accountId, grantId, scopeId: `${name}-scope`, role: 'WALLET_INTEGRATOR', authAt: Date.now() }
    const attempt = (operation: 'LINK' | 'REPLACE', n: number) =>
      prisma.$transaction((tx: unknown) => applyBinding(tx, ctx, { asset: 'BTC', network: 'regtest', operation, message: 'm' }, { address: `${name}-${operation}-${n}`, signature: 's' }))
    const live = () => prisma.consoleWalletBinding.count({ where: { scopeId: ctx.scopeId, status: 'ACTIVE' } })

    const links = await Promise.allSettled([1, 2, 3, 4, 5].map((n) => attempt('LINK', n)))
    expect(links.filter((r) => r.status === 'fulfilled')).toHaveLength(1)
    expect(await live()).toBe(1)

    await Promise.allSettled([1, 2, 3, 4, 5].map((n) => attempt('REPLACE', n)))
    expect(await live()).toBe(1)
    const rows = await prisma.consoleWalletBinding.findMany({ where: { scopeId: ctx.scopeId } })
    const replaced = rows.filter((r: { status: string }) => r.status === 'REPLACED')
    const active = rows.find((r: { status: string }) => r.status === 'ACTIVE')
    // The link that left and the one that arrived share one instant.
    expect(replaced.some((r: { replacedAt: Date }) => r.replacedAt.getTime() === active.provedAt.getTime())).toBe(true)
  })

  it.each([
    ['ADMIN', 'some-scope'],
    ['ARBITER', ''],
  ])("the database refuses a %s invitation with scope '%s'", async (role, scopeId) => {
    await expect(admin.query(
      `INSERT INTO console_invites (id, "tokenHash", role, "scopeId", "createdBy", "expiresAt") VALUES ($1, $1, $2, $3, 'test', now() + interval '1 hour')`,
      [`bad-${role}-${Date.now()}`, role, scopeId])).rejects.toMatchObject({ code: '23514' })
  })

  it("revoking a grant leaves no live link for it, in the same transaction", async () => {
    const name = `console-rv-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`
    const admin = await service.acceptInvite((await service.createInvite(name, { role: 'ADMIN', scopeId: '', ttlHours: 1 })).token, { displayName: `${name}-admin` })
    const { prisma } = require('../../src/common/database')
    const participant = await prisma.user.create({ data: { publicKey: `${name}-pk` } })
    const person = await service.acceptInvite((await service.createInvite(admin.accountId, { role: 'ARBITER', scopeId: participant.id, ttlHours: 1 })).token, { displayName: `${name}-p` })
    await prisma.consoleWalletBinding.create({ data: { grantId: person.grantId, scopeId: participant.id, asset: 'BTC', network: 'regtest', address: `${name}-a`, message: 'm', signature: 's' } })
    expect(await prisma.consoleWalletBinding.count({ where: { grantId: person.grantId, status: 'ACTIVE' } })).toBe(1)
    await service.revokeGrant(admin.accountId, person.grantId)
    expect(await prisma.consoleWalletBinding.count({ where: { grantId: person.grantId, status: 'ACTIVE' } })).toBe(0)
    const grant = await prisma.consoleGrant.findUnique({ where: { id: person.grantId } })
    const bind = await prisma.consoleWalletBinding.findFirst({ where: { grantId: person.grantId } })
    expect(bind.status).toBe('REPLACED')
    expect(bind.replacedAt.getTime()).toBe(grant.revokedAt.getTime())
    const { bindingAt } = require('../../src/modules/open-console/console.wallet')
    expect(await bindingAt(participant.id, 'BTC', 'regtest', new Date(grant.revokedAt.getTime() + 1))).toBeNull()
    expect(await bindingAt(participant.id, 'BTC', 'regtest', new Date(grant.revokedAt.getTime() - 1))).toMatchObject({ address: `${name}-a` })
  })

  it("a revocation racing a link never leaves a live link for the revoked grant", async () => {
    const name = `console-rc-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`
    const boss = await service.acceptInvite((await service.createInvite(name, { role: 'ADMIN', scopeId: '', ttlHours: 1 })).token, { displayName: `${name}-admin` })
    const { prisma } = require('../../src/common/database')
    const { applyBinding } = require('../../src/modules/open-console/console.wallet')
    for (let n = 0; n < 8; n++) {
      const scopeId = (await prisma.user.create({ data: { publicKey: `${name}-pk-${n}` } })).id
      const person = await service.acceptInvite((await service.createInvite(boss.accountId, { role: 'ARBITER', scopeId, ttlHours: 1 })).token, { displayName: `${name}-p${n}` })
      const ctx = { accountId: person.accountId, grantId: person.grantId, scopeId, role: 'ARBITER', authAt: Date.now() }
      await Promise.allSettled([
        prisma.$transaction((tx: unknown) => applyBinding(tx, ctx, { asset: 'BTC', network: 'regtest', operation: 'LINK', message: 'm' }, { address: `${name}-a${n}`, signature: 's' })),
        service.revokeGrant(boss.accountId, person.grantId),
      ])
      expect(await prisma.consoleWalletBinding.count({ where: { grantId: person.grantId, status: 'ACTIVE' } })).toBe(0)
      expect((await prisma.consoleGrant.findUnique({ where: { id: person.grantId } })).revokedAt).not.toBeNull()
    }
  })

  it("refuses an invitation for a scope that is not a registered participant", async () => {
    const name = `console-sc-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`
    await expect(service.createInvite(name, { role: 'WALLET_INTEGRATOR', scopeId: `${name}-nobody`, ttlHours: 1 })).rejects.toThrow('not a registered participant')
    const { prisma } = require('../../src/common/database')
    const participant = await prisma.user.create({ data: { publicKey: `${name}-pk` } })
    await expect(service.createInvite(name, { role: 'WALLET_INTEGRATOR', scopeId: participant.id, ttlHours: 1 })).resolves.toMatchObject({ token: expect.any(String) })
  })
})

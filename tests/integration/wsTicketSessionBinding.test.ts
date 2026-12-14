// tests/integration/wsTicketSessionBinding.test.ts
//
// Issue #312, against a REAL Redis (the unit lane's service container): a WS ticket is accepted only while the session
// that issued it is live, under the v2 namespace, with no fallback to the previous one; and the same holds across two
// independent application instances sharing that Redis, on both WebSocket routes.
//
// No silent pass: under CI an unreachable Redis is a failure, and every test asserts it really ran (expect.assertions).
// The session DEL is a test stand-in for revocation and expiry (there is no logout route yet); one case lets the
// session expire by its own TTL.

import { randomBytes } from 'crypto'
import type { FastifyInstance } from 'fastify'

const REDIS_URL = process.env.REDIS_URL ?? 'redis://localhost:6379'
const hex64 = () => randomBytes(32).toString('hex')

describe("WS ticket bound to its issuing session (real Redis, Issue #312)", () => {
  jest.setTimeout(60_000)

  let redisUp = false
  let redis: any
  let issueWsTicket: (participantId: string, sessionToken: string) => Promise<{ ticket: string }>
  let resolveParticipantFromTicket: (ticket: string | undefined) => Promise<string | null>
  let atomicConsume: (key: string) => Promise<string | null>
  let appA: FastifyInstance | undefined
  let appB: FastifyInstance | undefined
  let redisB: any
  let portB = 0

  beforeAll(async () => {
    process.env.REDIS_URL = REDIS_URL
    ;({ redis } = require('../../src/common/redis'))
    try {
      redisUp = (await Promise.race([redis.ping(), new Promise((_, reject) => setTimeout(() => reject(new Error('timeout')), 3000))])) === 'PONG'
    } catch {
      redisUp = false
    }
    if (!redisUp) {
      if (process.env.CI) throw new Error(`Redis is not reachable at ${REDIS_URL} under CI: this suite must run, never skip`)
      return
    }
    ;({ issueWsTicket } = require('../../src/common/middleware/auth'))
    ;({ resolveParticipantFromTicket } = require('../../src/common/middleware/ws-auth'))
    ;({ atomicConsume } = require('../../src/common/redis/atomic-consume'))
    const { buildApp } = require('../../src/app')
    appA = await buildApp({ registerSwaggerUi: false })
    await appA!.ready()
    let buildB: typeof buildApp | undefined
    jest.isolateModules(() => {
      // A second, independent instance: its own module graph and its own Redis client, same Redis server.
      redisB = require('../../src/common/redis').redis
      buildB = require('../../src/app').buildApp
    })
    appB = await buildB!({ registerSwaggerUi: false })
    await appB!.listen({ port: 0, host: '127.0.0.1' })
    portB = (appB!.server.address() as { port: number }).port
  })

  afterAll(async () => {
    await appA?.close()
    await appB?.close()
    if (redisB && redisB.status !== 'end') await redisB.quit().catch(() => redisB.disconnect())
    if (redis && redis.status !== 'end') await redis.quit().catch(() => redis.disconnect())
  })

  // Outside CI only (under CI an unreachable Redis already failed beforeAll): satisfy expect.assertions(n) and say so.
  const skip = (n: number) => {
    if (redisUp) return false
    console.warn('wsTicketSessionBinding: Redis not reachable outside CI, skipped')
    for (let i = 0; i < n; i++) expect(redisUp).toBe(false)
    return true
  }
  async function session(participantId: string, ttlSeconds = 600): Promise<string> {
    const token = hex64()
    await redis.set(`auth:session:${token}`, participantId, 'EX', ttlSeconds)
    return token
  }

  it("(i) a ticket of a live session resolves to its participant, once", async () => {
    expect.assertions(2)
    if (skip(2)) return
    const token = await session('p-live')
    const { ticket } = await issueWsTicket('p-live', token)
    expect(await resolveParticipantFromTicket(ticket)).toBe('p-live')
    expect(await resolveParticipantFromTicket(ticket)).toBeNull()
  })

  it("(ii) a session deleted between issue and consume refuses the ticket, and the ticket is burned", async () => {
    expect.assertions(2)
    if (skip(2)) return
    const token = await session('p-revoked')
    const { ticket } = await issueWsTicket('p-revoked', token)
    await redis.del(`auth:session:${token}`)
    expect(await resolveParticipantFromTicket(ticket)).toBeNull()
    expect(await redis.exists(`auth:ws-ticket:v2:${ticket}`)).toBe(0)
  })

  it("(ii-b) a session that expires by its own TTL before the consume refuses the ticket", async () => {
    expect.assertions(1)
    if (skip(1)) return
    const token = await session('p-expired', 1)
    const { ticket } = await issueWsTicket('p-expired', token)
    await new Promise((r) => setTimeout(r, 2100))
    expect(await resolveParticipantFromTicket(ticket)).toBeNull()
  })

  it("(iii) 10 concurrent consumers on independent Redis clients: exactly one winner", async () => {
    expect.assertions(2)
    if (skip(2)) return
    const Redis = require('ioredis')
    const clients = Array.from({ length: 10 }, () => new Redis(REDIS_URL))
    try {
      const token = await session('p-race')
      const { ticket } = await issueWsTicket('p-race', token)
      const script = "local v = redis.call('GET', KEYS[1]) if v then redis.call('DEL', KEYS[1]) end return v"
      const raw = await Promise.all(clients.map((c: any) => c.eval(script, 1, `auth:ws-ticket:v2:${ticket}`)))
      const winners = raw.filter((v: unknown) => v !== null)
      expect(winners).toHaveLength(1)
      expect(JSON.parse(winners[0] as string)).toEqual({ participantId: 'p-race', sessionToken: token })
    } finally {
      await Promise.all(clients.map((c: any) => c.quit().catch(() => c.disconnect())))
    }
  })

  it("(iv) issuance writes only the v2 key, never the previous namespace", async () => {
    expect.assertions(2)
    if (skip(2)) return
    const { ticket } = await issueWsTicket('p-ns', await session('p-ns'))
    expect(await redis.exists(`auth:ws-ticket:v2:${ticket}`)).toBe(1)
    expect(await redis.exists(`auth:ws-ticket:${ticket}`)).toBe(0)
  })

  it("(v) an instance still running the previous release (its exact resolution line) finds nothing for a new ticket", async () => {
    expect.assertions(1)
    if (skip(1)) return
    const { ticket } = await issueWsTicket('p-old', await session('p-old'))
    expect(await atomicConsume(`auth:ws-ticket:${ticket}`)).toBeNull()
  })

  it("(vi) a ticket issued by the previous release is not resolved, and its key is left untouched (no fallback)", async () => {
    expect.assertions(2)
    if (skip(2)) return
    const ticket = hex64()
    await redis.set(`auth:ws-ticket:${ticket}`, 'p-v1', 'EX', 30)
    expect(await resolveParticipantFromTicket(ticket)).toBeNull()
    expect(await redis.exists(`auth:ws-ticket:${ticket}`)).toBe(1)
  })

  it("(vii) a raw previous-format value written under the v2 key is refused", async () => {
    expect.assertions(1)
    if (skip(1)) return
    const ticket = hex64()
    await redis.set(`auth:ws-ticket:v2:${ticket}`, 'p-raw', 'EX', 30)
    expect(await resolveParticipantFromTicket(ticket)).toBeNull()
  })

  async function ticketOn(app: FastifyInstance, token: string): Promise<string> {
    const res = await app.inject({ method: 'POST', url: '/v1/identity/ws-ticket', headers: { authorization: `Bearer ${token}` } })
    expect(res.statusCode).toBe(200)
    return JSON.parse(res.body).data.ticket
  }
  const within = <T,>(p: Promise<T>, ms: number, what: string): Promise<T> =>
    Promise.race([p, new Promise<T>((_, reject) => setTimeout(() => reject(new Error(`timed out after ${ms} ms: ${what}`)), ms))])

  /**
   * A real client against instance B's real listening port. Every listener is attached at construction, before the
   * handshake, so a server that sends ERROR and closes in the same tick is always observed (no injectWS race).
   */
  function connectB(path: string) {
    const WebSocket = require('ws')
    const ws = new WebSocket(`ws://127.0.0.1:${portB}${path}`)
    const seen: Array<{ type: string }> = []
    ws.on('message', (data: Buffer) => { try { seen.push(JSON.parse(data.toString())) } catch { seen.push({ type: 'NON_JSON' }) } })
    const opened = new Promise<void>((resolve, reject) => { ws.once('open', () => resolve()); ws.once('error', reject) })
    const closed = new Promise<void>((resolve) => ws.once('close', () => resolve()))
    return { ws, seen, opened, closed }
  }

  it.each(['/v1/openp2p/chat', '/ws/relay'])("multi-instance %s: a ticket issued on instance A is refused on instance B once its session has ended", async (route) => {
    expect.assertions(3)
    if (skip(3)) return
    const token = await session('p-multi')
    const ticket = await ticketOn(appA!, token)
    await redis.del(`auth:session:${token}`) // stand-in for revocation or expiry, done through instance A's client
    const c = connectB(`${route}?ticket=${ticket}`)
    await within(c.closed, 10_000, 'instance B to close the refused connection')
    expect(c.seen.map((f) => f.type)).toEqual(['ERROR'])
    expect(await redisB.exists(`auth:ws-ticket:v2:${ticket}`)).toBe(0)
  })

  it("multi-instance chat: with the session live, a ticket issued on A connects on B (PING answered)", async () => {
    expect.assertions(2)
    if (skip(2)) return
    const token = await session('p-multi-live')
    const ticket = await ticketOn(appA!, token)
    const c = connectB(`/v1/openp2p/chat?ticket=${ticket}`)
    await within(c.opened, 10_000, 'the chat connection on B to open')
    c.ws.send(JSON.stringify({ type: 'PING', payload: {} }))
    const deadline = Date.now() + 10_000
    while (!c.seen.some((f) => f.type === 'PONG' || f.type === 'ERROR') && Date.now() < deadline) await new Promise((r) => setTimeout(r, 25))
    expect(c.seen.map((f) => f.type).filter((t) => t === 'PONG' || t === 'ERROR')).toEqual(['PONG'])
    c.ws.terminate()
  })

  it("multi-instance relay: with the session live, a ticket issued on A connects on B and stays open", async () => {
    expect.assertions(2)
    if (skip(2)) return
    const token = await session('p-relay-live')
    const ticket = await ticketOn(appA!, token)
    const c = connectB(`/ws/relay?ticket=${ticket}`)
    await within(c.opened, 10_000, 'the relay connection on B to open')
    await new Promise((r) => setTimeout(r, 1000))
    expect({ errors: c.seen.filter((f) => f.type === 'ERROR').length, open: c.ws.readyState === 1 }).toEqual({ errors: 0, open: true })
    c.ws.terminate()
  })
})

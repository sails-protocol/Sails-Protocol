// P-3 PR B: the properties of the relay router that need no HTTP stack or Postgres: the fixed order on the
// sender's path, the bounds that refuse instead of forgetting, and that `body` never leaves the delivery path.
import { randomBytes, randomUUID } from 'crypto'
import { readdirSync, readFileSync } from 'fs'
import { join } from 'path'
import Redis from 'ioredis'
import { RelayRouter, type RelayRouterDeps, type RelaySocketHost } from '../src/infrastructure/p2p/relay-delivery'

// The app logger writes straight to its file descriptor, past process.stdout.write: capture at the logger itself.
const mockLogged: string[] = []
jest.mock('../src/common/logger', () => {
  const record = (...args: unknown[]) => { mockLogged.push(JSON.stringify(args)) }
  const logger = { fatal: record, error: record, warn: record, info: record, debug: record, trace: record, child: () => logger }
  return { logger, childLogger: () => logger }
})

const url = process.env.RELAY_REDIS_INTEGRATION_URL
const suite = url ? describe : describe.skip

describe('relay delivery: no server code consumes relay payloads', () => {
  it('no file under src/ registers an onMessage handler on the relay provider', () => {
    const walk = (dir: string): string[] => readdirSync(dir, { withFileTypes: true })
      .flatMap(e => e.isDirectory() ? walk(join(dir, e.name)) : [join(dir, e.name)])
    const users = walk(join(__dirname, '..', 'src'))
      .filter(file => /webSocketRelayTransportProvider\s*\.\s*onMessage/.test(readFileSync(file, 'utf8')))
    expect(users).toEqual([])
  })
})

suite('relay delivery router (real Redis)', () => {
  const routers: RelayRouter[] = []
  const clients: Redis[] = []
  const keys = new Set<string>()
  const newId = () => randomBytes(16).toString('base64url')
  const pause = (ms: number) => new Promise(resolve => setTimeout(resolve, ms))
  const client = () => {
    const c = new Redis(url!)
    clients.push(c)
    return c
  }

  // One server instance: its router and the sockets it holds, as frame lists.
  const instance = (findTrade: RelayRouterDeps['findTrade'], options: Partial<RelayRouterDeps> = {}) => {
    const sockets = new Map<string, { token: string; frames: string[] }>()
    const host: RelaySocketHost = {
      ownsToken: (id, token) => sockets.get(id)?.token === token,
      sendToPeer: async (_from, to, payload) => !!sockets.get(to)?.frames.push(payload as string),
      closeIfToken: id => { sockets.delete(id) },
    }
    // router.stop() owns its subscriber: a second disconnect() would leave ioredis' 2 s destroy timer behind.
    const router = new RelayRouter({ redis: client(),
      createSubscriber: () => new Redis(url!), host, findTrade, ...options })
    routers.push(router)
    const connect = async (id: string) => {
      keys.add('relay:owner:' + id)
      const socket = { token: await router.claim(id), frames: [] as string[] }
      sockets.set(id, socket)
      router.registered(id, socket.token)
      return socket.frames
    }
    return { router, connect }
  }
  const trade = (buyerId: string, sellerId: string, status = 'ACTIVE') => async () => ({ buyerId, sellerId, status })
  const frame = (from: string, to: string, body: string, id = newId()) => {
    keys.add(`relay:msg:${from}:${id}`)
    return JSON.stringify({ v: 1, type: 'SEND', id, to, trade: 'trade-1', body })
  }

  afterEach(async () => {
    for (const router of routers.splice(0)) await router.stop()
    if (keys.size) {
      const cleaner = client()
      await cleaner.del(...keys)
      keys.clear()
    }
    for (const c of clients.splice(0)) c.disconnect()
  })

  it('claims the id before looking the trade up, so a repeat never reaches the database', async () => {
    const [from, to] = [randomUUID(), randomUUID()]
    const lookups = jest.fn(trade(from, to, 'COMPLETED'))
    const one = instance(lookups)
    const mine = await one.connect(from)
    const out = frame(from, to, 'x')
    await one.router.route(from, out)
    await one.router.route(from, out)
    expect(mine.map(f => JSON.parse(f).type)).toEqual(['UNDELIVERED', 'REJECTED'])
    expect(lookups).toHaveBeenCalledTimes(1)
  })

  it('past the remembered-id bound refuses a delivery instead of forgetting an earlier one', async () => {
    const [from, to] = [randomUUID(), randomUUID()]
    const a = instance(trade(from, to))
    const b = instance(trade(from, to), { maxSeenRequests: 1 })
    const sender = await a.connect(from)
    const recipient = await b.connect(to)
    const publisher = client()
    const published: Array<[string, string]> = []
    const tap = client()
    tap.on('pmessage', (_p, channel, message) => { if (message.includes('"deliver"')) published.push([channel, message]) })
    await tap.psubscribe('relay:instance:*')

    await a.router.route(from, frame(from, to, 'first'))
    await a.router.route(from, frame(from, to, 'second'))
    expect(sender.map(f => JSON.parse(f).type)).toEqual(['SENT', 'UNDELIVERED'])
    // A replay of the first internal frame is still recognised: its id was not evicted to make room.
    await publisher.publish(...published[0])
    await pause(100)
    expect(recipient.map(f => JSON.parse(f).body)).toEqual(['first'])
  })

  it('keeps `body` out of Redis keys and out of everything the process writes, on success and on failure', async () => {
    const marker = 'MARKER' + randomBytes(12).toString('hex')
    const [from, to] = [randomUUID(), randomUUID()]
    const written: string[] = []
    const spies = [process.stdout, process.stderr].map(stream => jest.spyOn(stream, 'write').mockImplementation(chunk => {
      written.push(String(chunk))
      return true
    }))
    const consoles = (['log', 'info', 'warn', 'error', 'debug'] as const)
      .map(level => jest.spyOn(console, level).mockImplementation((...args) => { written.push(args.map(String).join(' ')) }))
    try {
      const ok = instance(trade(from, to))
      const broken = instance(async () => { throw new Error('database down') })
      await ok.connect(from)
      const recipient = await ok.connect(to)
      const out = frame(from, to, marker)
      await ok.router.route(from, out)
      await ok.router.route(from, out)
      await ok.router.route(from, marker)
      await expect(broken.router.route(from, frame(from, to, marker))).rejects.toThrow('database down')
      expect(recipient.some(f => f.includes(marker))).toBe(true)
    } finally {
      for (const spy of [...spies, ...consoles]) spy.mockRestore()
    }
    expect([...written, ...mockLogged].join('')).not.toContain(marker)
    const reader = client()
    for (const key of await reader.keys('relay:*')) {
      expect(key).not.toContain(marker)
      if (await reader.type(key) === 'string') expect(await reader.get(key)).not.toContain(marker)
    }
  })
})

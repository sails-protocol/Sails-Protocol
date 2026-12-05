// Without a router installed (app.ts installs one) the relay delivers nothing; it bounds only its own Redis connection, and
// closes the sender when that Redis stops answering. A server that accepts TCP and never replies stands for it.
import net from 'net'
import Fastify from 'fastify'
import websocket from '@fastify/websocket'
import WebSocket from 'ws'

const budget = jest.fn()
jest.mock('../src/common/middleware/ws-auth', () => ({
  resolveParticipantFromTicket: async (name: string) => name,
}))
jest.mock('../src/infrastructure/p2p/relay-shared-budget', () => ({
  consumeSharedRelayBudget: (...args: unknown[]) => budget(...args),
}))

import { relayRoutes } from '../src/infrastructure/p2p/relay.routes'
import { webSocketRelayTransportProvider as relay } from '../src/infrastructure/p2p/websocket-relay.service'

const realBudget = jest.requireActual('../src/infrastructure/p2p/relay-shared-budget').consumeSharedRelayBudget

describe('relay PR A', () => {
  let app: ReturnType<typeof Fastify>
  let base: string
  const clients: WebSocket[] = []

  const connect = (name: string): Promise<{ socket: WebSocket; frames: string[] }> => new Promise((resolve, reject) => {
    const socket = new WebSocket(base + '/ws/relay?ticket=' + name)
    const frames: string[] = []
    clients.push(socket)
    socket.on('message', data => {
      frames.push(data.toString())
      if (frames.length === 1) resolve({ socket, frames })
    })
    socket.once('error', reject)
  })
  const pause = (ms: number) => new Promise(resolve => setTimeout(resolve, ms))

  beforeAll(async () => {
    app = Fastify({ logger: false })
    await app.register(websocket)
    await app.register(relayRoutes)
    await app.listen({ port: 0, host: '127.0.0.1' })
    base = 'ws://127.0.0.1:' + (app.server.address() as net.AddressInfo).port
  })
  afterAll(async () => {
    for (const client of clients) client.terminate()
    await app.close()
  })

  it('delivers nothing for a valid SEND while the recipient is online', async () => {
    budget.mockResolvedValue(true)
    const alice = await connect('alice')
    const bob = await connect('bob')
    const dispatched = jest.spyOn(relay, 'dispatchIncoming')
    alice.socket.send(JSON.stringify({ v: 1, type: 'SEND', id: 'a'.repeat(22), to: 'bob', trade: 'trade-1', body: 'opaque' }))
    await pause(200)
    expect(dispatched).toHaveBeenCalledTimes(1) // the frame did reach the server
    expect(bob.frames).toEqual([JSON.stringify({ type: 'READY' })])
    expect(alice.frames).toEqual([JSON.stringify({ type: 'READY' })])
    dispatched.mockRestore()
  })

  it('closes the sender with 1011 when the relay Redis stops answering, and delivers nothing', async () => {
    const held: net.Socket[] = []
    const silent = net.createServer(socket => held.push(socket))
    await new Promise<void>(resolve => silent.listen(0, '127.0.0.1', () => resolve()))
    const previousUrl = process.env.REDIS_URL
    process.env.REDIS_URL = 'redis://127.0.0.1:' + (silent.address() as net.AddressInfo).port
    let isolatedBudget!: typeof realBudget
    let client!: { disconnect(): void }
    jest.isolateModules(() => {
      isolatedBudget = jest.requireActual('../src/infrastructure/p2p/relay-shared-budget').consumeSharedRelayBudget
      client = require('../src/infrastructure/p2p/relay-redis').relayRedis
    })
    budget.mockImplementation((...args: [string, number]) => isolatedBudget(...args))
    try {
      const carol = await connect('carol')
      const dave = await connect('dave')
      const dispatched = jest.spyOn(relay, 'dispatchIncoming')
      const closed = new Promise<number>(resolve => carol.socket.once('close', code => resolve(code)))
      const started = Date.now()
      carol.socket.send('frame')
      expect(await closed).toBe(1011)
      expect(Date.now() - started).toBeLessThan(6_000)
      expect(dispatched).not.toHaveBeenCalled()
      expect(dave.frames).toHaveLength(1)
      dispatched.mockRestore()
    } finally {
      client.disconnect()
      for (const socket of held) socket.destroy()
      silent.close()
      // The failed ready check disconnects a second time; let ioredis' 2 s destroy timer run out inside the test.
      await pause(2_100)
      if (previousUrl === undefined) delete process.env.REDIS_URL
      else process.env.REDIS_URL = previousUrl
    }
  }, 15_000)

  it('bounds only the relay connection; the shared client and its duplicates stay unbounded', () => {
    const { relayRedis } = jest.requireActual('../src/infrastructure/p2p/relay-redis')
    const { redis } = jest.requireActual('../src/common/redis')
    const copy = redis.duplicate({ lazyConnect: true })
    try {
      expect(relayRedis.options.commandTimeout).toBe(2_000)
      expect(relayRedis.options.autoResendUnfulfilledCommands).toBe(false)
      expect(redis.options.commandTimeout).toBeUndefined()
      expect(redis.options.autoResendUnfulfilledCommands).toBe(true)
      expect(copy.options.commandTimeout).toBeUndefined()
    } finally {
      copy.disconnect()
      redis.disconnect()
      relayRedis.disconnect()
    }
  })
})

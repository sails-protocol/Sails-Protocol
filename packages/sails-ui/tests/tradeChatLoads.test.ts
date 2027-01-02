/**
 * The REAL trade page when its loads overlap: the key is unlocked, or another trade is opened, while an older load still waits for the node. The chat window is
 * replaced by one that only keeps what the page gives it; each channel says what happened to it.
 */
import { late, openScreen, type Late, type Screen } from './helpers/screen'

interface Channel { trade: string; open: boolean; state: (st: string) => void; message: (m: unknown) => void }
interface Chat { messages: Array<{ id: string }>; connection: string; onRetry: () => void }

let s: Screen
let Trade: unknown
let chat: Chat
let channels: Channel[]
const auth: { user: { id: string }; keypair: unknown; encryptionKey: null } = { user: { id: 'b' }, keypair: null, encryptionKey: null }

const escrow = { id: 'e1', type: 'MULTISIG_TAPROOT', status: 'FUNDS_LOCKED', tradeId: 't1', buyerId: 'b', sellerId: 's', amount: '0.001', asset: 'BTC', lockedAt: '2026-12-27T10:00:00Z', createdAt: '2026-12-27T09:00:00Z', disputes: [] }
const trade = {
  id: 't1', offerId: 'o1', buyerId: 'b', sellerId: 's', asset: 'BTC', amount: '0.001', priceUsd: 60000, status: 'ACTIVE', escrowId: 'e1', tradeIntentId: 'i1',
  createdAt: '2026-12-27T09:00:00Z', updatedAt: '2026-12-27T09:00:00Z', offer: { id: 'o1', paymentMethods: ['PIX'], asset: 'BTC', side: 'SELL', currency: 'BRL', terms: null },
}
const history = { items: [{ id: 'h1', senderId: 's', content: 'hello', msgType: 'TEXT', createdAt: '2026-12-27T10:01:00Z' }] }
const get = jest.fn()
const getMessages = jest.fn()
const getTrade = jest.fn()
let at = 't1' // the trade in the address
const openChannel = (id: string) => {
  const c: Channel = { trade: id, open: true, state: () => undefined, message: () => undefined }
  channels.push(c)
  return {
    onMessage: (f: Channel['message']) => { c.message = f }, onEvent: () => undefined, send: () => undefined,
    onConnectionStateChange: (f: Channel['state']) => { c.state = f }, close: () => { c.open = false },
  }
}

const settle = async () => { for (let i = 0; i < 5; i++) await s.act(async () => { await new Promise((r) => setTimeout(r, 0)) }) }
const render = async () => { await s.render(Trade, {}); await settle() }
/** The key is unlocked: the page loads again. */
const unlock = async () => { auth.keypair = { publicKey: new Uint8Array(32), secretKey: new Uint8Array(64) }; await render() }
const say = async (c: Channel, st: string) => { await s.act(async () => c.state(st)); await settle() }
const opened = () => channels.map((c) => c.open)

beforeAll(() => {
  const missing = async () => { throw Object.assign(new Error('none'), { statusCode: 404 }) }
  s = openScreen({
    'react-router': { useParams: () => ({ id: at }), useNavigate: () => () => undefined, useLocation: () => ({ pathname: '/trade/t1', state: null, hash: '', search: '' }), Link: ({ children }: { children: unknown }) => children },
    'context/AuthContext.tsx': { useAuth: () => ({ ...auth }), WrongPassphraseError: class extends Error {} },
    'components/chat/ChatWindow.tsx': { ChatWindow: (props: Chat) => { chat = props; return null } },
    'lib/sailsClient.ts': {
      GEN2_RAIL: undefined, BASE_URL: '', SESSION_COOKIE: true,
      sailsClient: {
        openp2p: { getTrade, getMessages, chat: openChannel, getCommitmentPairs: async () => [] },
        identity: { get: async (id: string) => ({ id, publicKey: '00', displayName: id, peerId: id, verified: false }) },
        reputation: { get: async () => ({ total: 0, totalTrades: 0 }) },
        settlement: { get, getSteps: missing, getPayoutAddress: missing, getDeposits: missing, getPendingTransaction: missing, gen2: {} },
      },
    },
  })
  /* eslint-disable @typescript-eslint/no-require-imports */
  const { createElement } = require('react') as typeof import('react')
  const { TooltipProvider } = require('@radix-ui/react-tooltip') as { TooltipProvider: React.ComponentType<Record<string, unknown>> }
  /* eslint-enable @typescript-eslint/no-require-imports */
  const Page = s.load('pages/Trade.tsx').Trade as React.ComponentType
  Trade = () => createElement(TooltipProvider, null, createElement(Page))
})
beforeEach(() => { chat = undefined as never; channels = []; at = 't1'; auth.keypair = null; getTrade.mockReset().mockResolvedValue(trade); get.mockReset().mockResolvedValue(escrow); getMessages.mockReset().mockResolvedValue(history) })
afterEach(() => s.unmount())
afterAll(() => { s.win.close() })

it('one load opens one channel, and leaving the page closes it', async () => {
  await render()
  await say(channels[0], 'open')
  expect([opened(), chat.connection, chat.messages.map((m) => m.id)]).toEqual([[true], 'open', ['h1']])
  await s.unmount()
  expect(opened()).toEqual([false])
})

it.each([['the escrow', get], ['the history', getMessages]] as const)('an older load that gets %s late leaves the newer chat alone, and its retry works', async (_what, read) => {
  const old: Late<unknown> = late()
  read.mockReturnValueOnce(old.promise)
  await render()
  await unlock()
  await say(channels[0], 'open')
  await s.act(async () => old.answer(read === get ? escrow : { items: [] }))
  await settle()
  expect([opened(), chat.connection, chat.messages.map((m) => m.id)]).toEqual([[true], 'open', ['h1']])
  await say(channels[0], 'closed')
  expect(chat.connection).toBe('failed')
  await s.act(async () => chat.onRetry())
  await settle()
  expect(channels).toHaveLength(2)
  await say(channels[1], 'open')
  expect([opened(), chat.connection]).toEqual([[false, true], 'open'])
})

it('the late close of the channel that was replaced does not mark the one in use as failed', async () => {
  await render()
  await unlock()
  await say(channels[1], 'open')
  await say(channels[0], 'closed')
  expect([opened(), chat.connection]).toEqual([[false, true], 'open'])
})

it('a retry while a new load still reads the history ends with one channel open, not two', async () => {
  await render()
  await say(channels[0], 'closed')
  const slow: Late<unknown> = late()
  getMessages.mockReturnValueOnce(slow.promise)
  await unlock()
  expect(chat.connection).toBe('failed') // the retry is still offered
  await s.act(async () => chat.onRetry())
  await settle()
  await s.act(async () => slow.answer(history))
  await settle()
  expect(opened().filter(Boolean)).toHaveLength(1)
  await say(channels[channels.length - 1], 'open')
  expect(chat.connection).toBe('open')
})

describe('another trade is opened', () => {
  const tradeOf = (id: string) => ({ ...trade, id, escrowId: `e-${id}` })
  const escrowOf = (id: string) => ({ ...escrow, id: `e-${id}`, tradeId: id })
  const historyOf = (id: string) => ({ items: [{ ...history.items[0], id: `h-${id}` }] })
  const open = async (id: string) => { at = id; await render() }
  const shown = () => [channels.filter((c) => c.open).map((c) => c.trade), chat.connection, chat.messages.map((m) => m.id)]
  beforeEach(() => {
    getTrade.mockImplementation(async (id: string) => tradeOf(id))
    get.mockImplementation(async (id: string) => escrowOf(id.slice(2)))
    getMessages.mockImplementation(async (id: string) => historyOf(id))
  })
  it.each([['trade', getTrade, tradeOf('t1')], ['escrow', get, escrowOf('t1')], ['history', getMessages, historyOf('t1')]] as const)('the %s of the one before arrives late: nothing of it shows', async (_what, read, value) => {
    const old: Late<unknown> = late()
    read.mockReturnValueOnce(old.promise)
    await render()
    await open('t2')
    await say(channels.find((c) => c.trade === 't2')!, 'open')
    await s.act(async () => old.answer(value))
    await settle()
    expect(shown()).toEqual([['t2'], 'open', ['h-t2']])
  })
  it('a late close and a late message of the chat before do not show', async () => {
    await render()
    await say(channels[0], 'open')
    await open('t2')
    await say(channels[1], 'open')
    await say(channels[0], 'closed')
    await s.act(async () => channels[0].message({ messageId: 'x', tradeId: 't1', senderId: 's', content: 'old', msgType: 'TEXT', timestamp: '2026-12-27T10:02:00Z' }))
    await settle()
    expect(shown()).toEqual([['t2'], 'open', ['h-t2']])
  })
})

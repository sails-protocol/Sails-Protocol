/**
 * The REAL chat window when the saved history could not be read, and the REAL Profile page while a cookie session is still being
 * asked of the node. The trade page is too large to mount here: its side of the history is checked in its source.
 */
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { openScreen, type Screen } from './helpers/screen'

const auth: { user: unknown; restoring: boolean } = { user: null, restoring: false }
const navigate = jest.fn()
let s: Screen
let Chat: unknown
let Profile: unknown
let t: (key: string) => string
const read = (file: string) => readFileSync(join(__dirname, '../src', file), 'utf8').replace(/\r\n/g, '\n')

beforeAll(() => {
  const router = { useNavigate: () => navigate, useLocation: () => ({ pathname: '/profile', search: '', state: null }), useParams: () => ({}), Link: () => null, NavLink: () => null }
  s = openScreen({ 'react-router': router, 'context/AuthContext.tsx': { useAuth: () => auth }, 'lib/sailsClient.ts': { sailsClient: {}, SESSION_COOKIE: true, BASE_URL: '' } })
  /* eslint-disable @typescript-eslint/no-require-imports */
  const { createElement } = require('react') as typeof import('react')
  const { TooltipProvider } = require('@radix-ui/react-tooltip') as { TooltipProvider: React.ComponentType<Record<string, unknown>> }
  /* eslint-enable @typescript-eslint/no-require-imports */
  const Window = s.load('components/chat/ChatWindow.tsx').ChatWindow as React.ComponentType<Record<string, unknown>>
  Chat = (props: Record<string, unknown>) => createElement(TooltipProvider, null, createElement(Window, props))
  Profile = s.load('pages/Profile.tsx').Profile
  t = s.load('i18n/index.ts').t as typeof t
})
beforeEach(() => { navigate.mockReset(); auth.user = null; auth.restoring = false })
afterEach(() => s.unmount())
afterAll(() => { s.win.close() })

const mine = (id: string, content: string) => ({ id, senderId: 'me', sender: null, type: 'TEXT', content, createdAt: '2026-12-01T10:00:00.000Z' })
const chat = (messages: unknown[], historyRead: boolean, connection = 'open') => s.render(Chat, {
  messages, historyRead, connection, currentUserId: 'me', onSend: () => true, onRetry: () => undefined, encryptionEnabled: false, onToggleEncryption: () => undefined, encryptionAvailable: false,
})
const send = async (text: string) => {
  const box = s.win.document.querySelector('textarea, input:not([type=checkbox])') as HTMLInputElement
  await s.act(async () => {
    Object.getOwnPropertyDescriptor(Object.getPrototypeOf(box), 'value')!.set!.call(box, text)
    box.dispatchEvent(new s.win.Event('input', { bubbles: true }))
  })
  await s.act(async () => { box.dispatchEvent(new s.win.KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true })) })
}
const UNCONFIRMED = () => t('trade.chat.unconfirmed')

describe('a message not confirmed yet and the saved history', () => {
  it('the first history that could be read brings an older message with the same text: the notice stays', async () => {
    await chat([], false)
    await send('ok')
    await chat([], false, 'failed')
    expect(s.text()).toContain(UNCONFIRMED())
    await chat([mine('old', 'ok')], true, 'failed')
    expect(s.text()).toContain(UNCONFIRMED())
  })
  it('its own echo, live, confirms it even before any history was read', async () => {
    await chat([], false)
    await send('ok')
    await chat([], false, 'failed')
    await chat([mine('new', 'ok')], false, 'failed')
    expect(s.text()).not.toContain(UNCONFIRMED())
  })
  it('a later history with a new message of the same text confirms it, once', async () => {
    await chat([mine('old', 'ok')], true)
    await send('ok')
    await chat([mine('old', 'ok')], true, 'failed')
    expect(s.text()).toContain(UNCONFIRMED())
    await chat([mine('old', 'ok'), mine('new', 'ok')], true, 'failed')
    expect(s.text()).not.toContain(UNCONFIRMED())
  })
  it('the trade page never swaps the conversation for an empty one on a failed read, and clears it for another trade or account', () => {
    const page = read('pages/Trade.tsx')
    expect(page).toContain('if (!cancelled && history) { setMessages(history.items.map(')
    expect(page).toContain('setHistoryRead(true) }')
    expect(page).not.toContain('history?.items ?? []')
    expect(page).toMatch(/if \(!refresh\) \{ setMessages\(\[\]\); setHistoryRead\(false\) \}/)
    expect(page).toContain('historyRead={historyRead}')
  })
})

describe('Profile while the cookie session is being restored', () => {
  it('waits for the node; signed out only then goes to the sign-in, with the way back', async () => {
    auth.restoring = true
    await s.render(Profile, {})
    expect(navigate).not.toHaveBeenCalled()
    auth.restoring = false // the node said no, or could not be reached
    await s.render(Profile, { again: 1 })
    expect(navigate).toHaveBeenCalledWith('/login', { state: { from: '/profile' } })
  })
  it('without a cookie session nothing changed: it goes at once', async () => {
    await s.render(Profile, {})
    expect(navigate).toHaveBeenCalledTimes(1)
  })
  it('starting a trade waits too: the click does nothing until the node answered', () => {
    const page = read('pages/OfferDetail.tsx')
    expect(page).toContain('if (restoring) return')
    expect(page).toContain('loading={startingTrade || restoring}')
  })
})

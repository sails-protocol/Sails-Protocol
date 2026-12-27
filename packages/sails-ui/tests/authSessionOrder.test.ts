/**
 * The REAL AuthProvider and the REAL SDK client in cookie mode, against a node whose answers arrive when the test says so.
 * The fake node keeps the browser's cookie: it changes when an answer arrives, as in a browser, not when a request leaves.
 */
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { SailsClient } from '@satsails/p2p-trading-sdk'
import { openScreen, type Screen } from './helpers/screen'

interface Auth { user: { id: string } | null; restoring: boolean; signInDemo: () => Promise<void>; login: (p: string) => Promise<void>; logout: () => void }
interface Waiting { path: string; answer: () => void; refuse: () => void }

let s: Screen
let auth: Auth
let cookie: string | null
let held: string[]
let waiting: Waiting[]
let asked: string[]
let seen: Array<string | null>

const participant = (id: string) => ({ id, publicKey: id, displayName: id, peerId: null, reputationScore: 0, totalTrades: 0, disputeCount: 0, totalVolumeBtc: '0', verified: false, createdAt: '2026-12-01T10:00:00.000Z' })
const reply = (status: number, data: unknown) => new Response(JSON.stringify(status === 200 ? { success: true, data } : { success: false, error: 'AUTH_ERROR', message: 'refused' }), { status, headers: { 'content-type': 'application/json' } })

const node = ((input: unknown) => {
  const path = new URL(String(input), 'http://localhost').pathname.replace('/v1/', '')
  asked.push(path)
  const sentWith = cookie
  const answer = (): Response => {
    if (path === 'identity/me') return sentWith ? reply(200, participant(sentWith)) : reply(401, null)
    if (path === 'identity/authenticate') { cookie = 'new'; return reply(200, { participantId: 'new', sessionToken: '' }) }
    if (path === 'identity/logout') { cookie = null; return reply(200, { loggedOut: true }) }
    if (path.includes('challenge')) return reply(200, { challenge: 'a'.repeat(64) })
    if (path.startsWith('capabilities')) return reply(200, [{ capabilityName: 'trade-coordination', scope: ['intent.created', 'intent.discovering'] }, { capabilityName: 'settlement', scope: ['settlement.escrow.released', 'settlement.escrow.refunded', 'settlement.escrow.split'] }])
    return reply(200, participant('new'))
  }
  if (!held.includes(path)) return Promise.resolve(answer())
  return new Promise<Response>((ok) => { waiting.push({ path, answer: () => ok(answer()), refuse: () => ok(reply(401, null)) }) })
}) as unknown as typeof fetch

const settle = () => s.act(async () => { await new Promise((r) => setTimeout(r, 20)) })
const next = (path: string) => {
  const i = waiting.findIndex((w) => w.path === path)
  if (i < 0) throw new Error(`nothing waiting for ${path}`)
  return waiting.splice(i, 1)[0]
}
const end = async (path: string, how: 'answer' | 'refuse' = 'answer') => { next(path)[how](); await settle() }
/** Starts a login and leaves it running; the result is read later. */
const startLogin = async () => {
  const result = { state: 'running' }
  await s.act(async () => { void auth.signInDemo().then(() => { result.state = 'in' }, () => { result.state = 'refused' }) })
  await settle()
  return result
}

const open = async (sessionCookie: string | null, hold: string[]) => {
  cookie = sessionCookie; held = hold; waiting = []; asked = []; seen = []
  const sailsClient = new SailsClient({ baseUrl: '', fetchImpl: node, session: 'cookie', maxRetries: 0 })
  s = openScreen({ 'lib/sailsClient.ts': { sailsClient, SESSION_COOKIE: true, BASE_URL: '' } })
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const { createElement } = require('react') as typeof import('react')
  const { AuthProvider, useAuth } = s.load('context/AuthContext.tsx') as { AuthProvider: React.ComponentType<Record<string, unknown>>; useAuth: () => Auth }
  const Probe = () => { auth = useAuth(); seen.push(auth.user?.id ?? null); return null }
  await s.render(() => createElement(AuthProvider, null, createElement(Probe)), {})
  await settle()
}
const close = async () => { await s.unmount(); s.win.close() }

const ME = 'identity/me'
const LOGOUT = 'identity/logout'

describe('the session that existed when the page opened', () => {
  afterEach(close)
  it('comes back from the node, and the page stops waiting', async () => {
    await open('old', [ME])
    expect([auth.user, auth.restoring]).toEqual([null, true])
    await end(ME)
    expect([auth.user?.id, auth.restoring]).toEqual(['old', false])
  })
  it('does not exist: signed out, and the page stops waiting', async () => {
    await open(null, [ME])
    await end(ME)
    expect([auth.user, auth.restoring]).toEqual([null, false])
  })
  it('is still restored after a wrong passphrase: that login changed nothing on the node', async () => {
    await open('old', [ME])
    s.win.localStorage.setItem('sails_ui_keypair_secret_hex', `${'00'.repeat(12)}:${'00'.repeat(80)}`) // well formed, sealed with another key
    let refused: unknown
    await s.act(async () => { await auth.login('wrong').catch((e: unknown) => { refused = e }) })
    expect([(refused as Error)?.name, asked]).toEqual([expect.any(String), ['identity/me']])
    await end(ME)
    expect([auth.user?.id, auth.restoring]).toEqual(['old', false])
  })
})

describe('its answer arrives late', () => {
  afterEach(close)
  it('after a login: the new account stays', async () => {
    await open('old', [ME])
    const login = await startLogin()
    const old = next(ME)
    await end(ME)
    expect([login.state, auth.user?.id, auth.restoring]).toEqual(['in', 'new', false])
    old.answer(); await settle()
    expect([auth.user?.id, auth.restoring]).toEqual(['new', false])
  })
  it('while a login runs: the previous account never shows', async () => {
    await open('old', [ME])
    const login = await startLogin()
    await end(ME) // the first one asked: the previous session's
    expect(auth.user).toBeNull()
    await end(ME)
    expect([login.state, auth.user?.id, auth.restoring]).toEqual(['in', 'new', false])
    expect(seen).not.toContain('old')
  })
  it('after a login, as a refusal: the new session does not end', async () => {
    await open('old', [ME])
    await startLogin()
    const old = next(ME)
    await end(ME)
    old.refuse(); await settle()
    expect(auth.user?.id).toBe('new')
  })
  it('after a logout: signed out stays signed out', async () => {
    await open('old', [ME])
    await s.act(async () => auth.logout())
    expect([auth.user, auth.restoring]).toEqual([null, false])
    await settle()
    await end(ME)
    expect([auth.user, auth.restoring]).toEqual([null, false])
  })
  it('once it was answered, a refusal ends the new session as before', async () => {
    await open('old', [ME])
    await startLogin()
    const old = next(ME)
    await end(ME)
    old.refuse(); await settle()
    held = []; cookie = null
    const client = s.load('lib/sailsClient.ts').sailsClient as SailsClient
    await s.act(async () => { await client.identity.me().catch(() => undefined) })
    expect(auth.user).toBeNull()
  })
})

describe('a login and a logout that cross', () => {
  afterEach(close)
  it('a login waits for the logout before it: the late answer does not clear the new cookie', async () => {
    await open('old', [LOGOUT])
    await s.act(async () => auth.logout())
    const login = await startLogin()
    expect([login.state, asked.includes('identity/authenticate')]).toEqual(['running', false])
    await end(LOGOUT)
    expect([login.state, auth.user?.id, cookie]).toEqual(['in', 'new', 'new'])
  })
  it('a logout the node refused does not hold the next login', async () => {
    await open('old', [LOGOUT])
    await s.act(async () => auth.logout())
    const login = await startLogin()
    await end(LOGOUT, 'refuse')
    expect([login.state, auth.user?.id, auth.restoring]).toEqual(['in', 'new', false])
  })
  it.each(['identity/authenticate', ME])('a logout while the login waits for %s: nobody is signed in, and the session it opened ends', async (step) => {
    await open('old', [])
    held = [step]
    const login = await startLogin()
    await s.act(async () => auth.logout())
    await settle()
    await end(step)
    expect([login.state, auth.user, auth.restoring, cookie]).toEqual(['refused', null, false, null])
  })
  it('a newer login after that logout is not undone by the older one', async () => {
    await open('old', [])
    held = ['identity/authenticate']
    const older = await startLogin()
    await s.act(async () => auth.logout())
    await settle()
    const late = next('identity/authenticate')
    const newer = await startLogin()
    await end('identity/authenticate')
    late.answer(); await settle()
    expect(older.state).toBe('refused')
    expect([newer.state, auth.user?.id, cookie]).toEqual(['in', 'new', 'new'])
  })
})

/** The trade page is too large to mount here: its side is checked in its source. */
it('the trade chat opens no channel after the page moved on, and only the channel in use changes its state', () => {
  const page = readFileSync(join(__dirname, '../src/pages/Trade.tsx'), 'utf8').replace(/\r\n/g, '\n')
  const start = page.slice(page.indexOf('const startChat = async'), page.indexOf('retryChatRef.current = startChat'))
  const at = (text: string) => { const i = start.indexOf(text); if (i < 0) throw new Error(`not found: ${text}`); return i }
  expect(at('getMessages(')).toBeLessThan(at('if (cancelled) return'))
  expect(at('if (cancelled) return')).toBeLessThan(at('.openp2p.chat('))
  expect(at('channelRef.current = channel\n')).toBeLessThan(at('onConnectionStateChange('))
  expect(start).toContain('onConnectionStateChange((st) => { if (channelRef.current === channel) setChatState(')
})

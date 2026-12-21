/**
 * Opt-in cookie session mode for a web page on the node's own origin: no token is held or sent, the browser sends the
 * cookie on same-origin requests only, every state-changing request is JSON, and a 401 still reports a lost session.
 * The default token mode is unchanged.
 */
import { SailsTransport } from '../src/transport'
import { SailsIdentityModule, generateKeypair } from '../src/modules/identity'
import { SailsOpenP2PModule } from '../src/modules/openp2p'
import { SailsClient } from '../src/client'
import { SailsAuthError } from '../src/errors'

const CHALLENGE = 'deadbeef'.repeat(8)
type Reply = { status: number; body: unknown }
function fakeFetch(replies: Reply[]): jest.Mock {
  let i = 0
  return jest.fn().mockImplementation(async () => {
    const { status, body } = replies[Math.min(i++, replies.length - 1)]
    return { ok: status >= 200 && status < 300, status, json: async () => body, headers: { get: () => null } }
  })
}
const ok = (data: unknown): Reply => ({ status: 200, body: { success: true, data } })
const transport = (fetchImpl: jest.Mock, session?: 'token' | 'cookie', onSessionExpired?: (e: SailsAuthError) => void) =>
  new SailsTransport({ baseUrl: 'http://localhost:5240', fetchImpl: fetchImpl as unknown as typeof fetch, maxRetries: 0, session, onSessionExpired })
const init = (f: jest.Mock, n: number) => f.mock.calls[n][1] as RequestInit & { headers: Record<string, string> }

describe("SDK cookie session mode", () => {
  it("authenticate asks for the cookie, keeps no token and returns none", async () => {
    const f = fakeFetch([ok({ challenge: CHALLENGE, expiresIn: 120 }), ok({ participantId: 'p-1' })])
    const t = transport(f, 'cookie')
    const result = await new SailsIdentityModule(t).authenticate(generateKeypair())
    expect(result).toEqual({ participantId: 'p-1', sessionToken: '' })
    expect(t.getSessionToken()).toBeNull()
    const login = init(f, 1)
    expect(login.headers['x-sails-session']).toBe('cookie')
    expect(login.headers['content-type']).toBe('application/json')
    expect(login.headers.authorization).toBeUndefined()
    expect(login.credentials).toBe('same-origin')
  })

  it("authenticated calls go without a token: no Bearer, same-origin credentials only, and a session read is me()", async () => {
    const f = fakeFetch([ok({ id: 'p-1' })])
    const t = transport(f, 'cookie')
    t.setSessionToken('stale-token') // even a token set by hand is never sent in cookie mode
    expect(await new SailsIdentityModule(t).me()).toEqual({ id: 'p-1' })
    const get = init(f, 0)
    expect(get.headers.authorization).toBeUndefined()
    expect(get.credentials).toBe('same-origin')
    expect(get.body).toBeUndefined()
  })

  it("logout and the chat ticket are JSON with {}; logout drops any token held", async () => {
    const f = fakeFetch([ok({ loggedOut: true })])
    const t = transport(f, 'cookie')
    await new SailsIdentityModule(t).logout()
    expect(String(f.mock.calls[0][0])).toBe('http://localhost:5240/v1/identity/logout')
    expect(init(f, 0).method).toBe('POST')
    expect(init(f, 0).body).toBe('{}')
    expect(init(f, 0).headers['content-type']).toBe('application/json')
    expect(() => new SailsOpenP2PModule(t).chat('trade-1')).not.toThrow() // no token to check: the node decides
  })

  it("a body-less DELETE still goes as JSON in cookie mode", async () => {
    const f = fakeFetch([ok({})])
    await transport(f, 'cookie').delete('/v1/anything', true)
    expect(init(f, 0).body).toBe('{}')
    expect(init(f, 0).headers['content-type']).toBe('application/json')
  })

  it("a 401 in cookie mode reports the session as ended; a 403 (refused origin) does not", async () => {
    const lost = jest.fn()
    const f = fakeFetch([{ status: 401, body: { success: false, error: 'AUTH_ERROR', message: 'expired' } }, { status: 403, body: { success: false, error: 'FORBIDDEN', message: 'not from the Market' } }])
    const t = transport(f, 'cookie', lost)
    const identity = new SailsIdentityModule(t)
    await expect(identity.me()).rejects.toBeInstanceOf(SailsAuthError)
    expect(lost).toHaveBeenCalledTimes(1)
    await expect(identity.me()).rejects.not.toBeInstanceOf(SailsAuthError)
    expect(lost).toHaveBeenCalledTimes(1)
  })

  it("the default stays the token mode: Bearer, no cookie header, no credentials, a token kept after login", async () => {
    const f = fakeFetch([ok({ challenge: CHALLENGE, expiresIn: 120 }), ok({ participantId: 'p-1', sessionToken: 'tok-1' }), ok({ id: 'p-1' })])
    const t = transport(f)
    expect(t.session).toBe('token')
    const identity = new SailsIdentityModule(t)
    expect(await identity.authenticate(generateKeypair())).toEqual({ participantId: 'p-1', sessionToken: 'tok-1' })
    await identity.me()
    for (const n of [1, 2]) {
      expect(init(f, n).headers['x-sails-session']).toBeUndefined()
      expect(init(f, n).credentials).toBeUndefined()
    }
    expect(init(f, 2).headers.authorization).toBe('Bearer tok-1')
    expect(() => new SailsOpenP2PModule(transport(fakeFetch([ok({})]))).chat('trade-1')).toThrow(/active session/)
  })

  it("SailsClient passes the mode through", async () => {
    const f = fakeFetch([ok({ id: 'p-1' })])
    const client = new SailsClient({ baseUrl: 'http://localhost:5240', fetchImpl: f as unknown as typeof fetch, session: 'cookie' })
    await client.identity.me()
    expect(init(f, 0).credentials).toBe('same-origin')
    expect(init(f, 0).headers.authorization).toBeUndefined()
  })
})

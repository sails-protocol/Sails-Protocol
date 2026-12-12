import { ConsoleApi, ConsoleApiError, consoleErrorText } from '../src/lib/console/consoleApi'

const reply = (status: number, body: unknown) => new Response(JSON.stringify(body), { status })

function api(res: Response, token: string | null = 'tok') {
  const calls: { url: string; init?: RequestInit }[] = []
  const a = new ConsoleApi('http://n', () => token, async (url, init) => { calls.push({ url, init }); return res })
  return { a, calls }
}

describe("Console API client", () => {
  it("sends the Bearer token and the exact wallet binding body, and returns data", async () => {
    const { a, calls } = api(reply(201, { success: true, data: { id: 'b1' } }))
    await a.walletBind('c'.repeat(32), 'bcrt1qx', 'sig==')
    expect(calls[0].url).toBe('http://n/v1/console/wallet/binding')
    expect((calls[0].init?.headers as Record<string, string>).Authorization).toBe('Bearer tok')
    expect(JSON.parse(String(calls[0].init?.body))).toEqual({ challengeId: 'c'.repeat(32), address: 'bcrt1qx', signature: 'sig==' })
  })

  it("sends no Authorization header before sign-in and no body on GET", async () => {
    const { a, calls } = api(reply(200, { success: true, data: { challengeId: 'x', options: {} } }), null)
    await a.loginOptions()
    expect((calls[0].init?.headers as Record<string, string>).Authorization).toBeUndefined()
    const g = api(reply(200, { success: true, data: [] }))
    await g.a.walletBindings()
    expect(g.calls[0].init?.body).toBeUndefined()
  })

  it("the challenge body carries only asset, network and address (strict server schema)", async () => {
    const { a, calls } = api(reply(200, { success: true, data: { challengeId: 'x', message: 'm', expiresAt: 'e' } }))
    await a.walletChallenge('BTC', 'regtest', 'bcrt1qx')
    expect(JSON.parse(String(calls[0].init?.body))).toEqual({ asset: 'BTC', network: 'regtest', address: 'bcrt1qx' })
  })

  it("raises the server's code and status on a refusal", async () => {
    const { a } = api(reply(403, { success: false, error: { code: 'REAUTH_REQUIRED', message: 'This change needs a new login' } }))
    await expect(a.walletChallenge('BTC', 'regtest', 'x')).rejects.toMatchObject({ status: 403, code: 'REAUTH_REQUIRED' })
  })

  it("reads the flat error shape the node's global handler sends (seen in the real rehearsal)", async () => {
    const { a } = api(reply(403, { success: false, error: 'REAUTH_REQUIRED', message: 'This change needs a new login', details: [] }))
    await expect(a.walletChallenge('BTC', 'regtest', 'x')).rejects.toMatchObject({ status: 403, code: 'REAUTH_REQUIRED', message: 'This change needs a new login' })
  })

  it("maps errors to one sentence each, and the 403 verification refusal stays a single message", () => {
    expect(consoleErrorText(new ConsoleApiError(403, 'REAUTH_REQUIRED', ''))).toMatch(/novo login/)
    expect(consoleErrorText(new ConsoleApiError(401, 'AUTH_ERROR', ''))).toMatch(/sessão terminou/)
    const a = consoleErrorText(new ConsoleApiError(403, 'FORBIDDEN', 'Wallet link refused'))
    expect(a).toBe('O nó recusou esta ação.')
    expect(consoleErrorText(new TypeError('network'))).toMatch(/falar com o nó/)
  })
})

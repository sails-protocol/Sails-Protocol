/**
 * Client for the Sails Console routes (#885): passkey sign-in, role switch and the wallet link (Aux 03 contract, 2026-12-06).
 * The session token is the Bearer header only; it lives in memory (see consoleSession.ts), never in storage or the URL.
 * Every answer is {success:true,data} or {success:false,error:{code,message}}.
 */
type Fetcher = (url: string, init?: RequestInit) => Promise<Response>

export class ConsoleApiError extends Error {
  constructor(readonly status: number, readonly code: string, message: string) {
    super(message)
  }
}

export type ConsoleRole = 'WALLET_INTEGRATOR' | 'ARBITER' | 'NODE_OPERATOR' | 'TREASURY_VIEW' | 'ADMIN'
export interface ActiveGrant { grantId: string; role: ConsoleRole; scopeId: string }
export interface Session { token: string; expiresIn: number }
export interface SignedIn extends Session { active: ActiveGrant }
export interface Me { accountId: string; active: ActiveGrant; grants: { id: string; role: ConsoleRole; scopeId: string }[] }
export interface PasskeyStart { challengeId: string; options: unknown }
export interface WalletOption { asset: string; network: string; addressType: string }
export interface WalletChallenge { challengeId: string; message: string; expiresAt: string }
export interface WalletBinding { id: string; asset: string; network: string; address: string; status: 'ACTIVE' | 'REPLACED'; provedAt: string; replacedAt: string | null }

export class ConsoleApi {
  /** `base` is passed in (consoleSession.ts reads the build config) so this file stays import.meta-free for Node tests. */
  constructor(private readonly base: string, private readonly token: () => string | null = () => null, private readonly fetcher: Fetcher = (u, i) => fetch(u, i)) {}

  private async call<T>(method: string, path: string, body?: unknown): Promise<T> {
    const token = this.token()
    const res = await this.fetcher(`${this.base}${path}`, {
      method,
      headers: { ...(body === undefined ? {} : { 'Content-Type': 'application/json' }), ...(token ? { Authorization: `Bearer ${token}` } : {}) },
      body: body === undefined ? undefined : JSON.stringify(body),
    })
    // The node answers errors as {error:{code,message}} or, from its global handler, {error:'CODE',message}.
    const json = (await res.json().catch(() => null)) as { success?: boolean; data?: T; error?: string | { code?: string; message?: string }; message?: string } | null
    if (!res.ok || !json?.success) {
      const e = json?.error
      throw new ConsoleApiError(res.status, (typeof e === 'string' ? e : e?.code) ?? 'UNKNOWN', (typeof e === 'string' ? json?.message : e?.message) ?? `HTTP ${res.status}`)
    }
    return json.data as T
  }

  registerOptions = (token: string, displayName: string) => this.call<PasskeyStart>('POST', '/v1/console/register/options', { token, displayName })
  registerVerify = (token: string, challengeId: string, response: unknown) => this.call<SignedIn>('POST', '/v1/console/register/verify', { token, challengeId, response })
  loginOptions = () => this.call<PasskeyStart>('POST', '/v1/console/login/options')
  loginVerify = (challengeId: string, response: unknown, grantId?: string) => this.call<SignedIn>('POST', '/v1/console/login/verify', { challengeId, response, ...(grantId ? { grantId } : {}) })
  me = () => this.call<Me>('GET', '/v1/console/me')
  switchRole = (grantId: string) => this.call<Session>('POST', '/v1/console/session/role', { grantId })
  logout = () => this.call<null>('DELETE', '/v1/console/session')

  walletOptions = () => this.call<WalletOption[]>('GET', '/v1/console/wallet/options')
  walletChallenge = (asset: string, network: string, address: string) => this.call<WalletChallenge>('POST', '/v1/console/wallet/challenge', { asset, network, address })
  /** `signature` is the wallet's base64 BIP-137 signature of `message`, exactly as the server sent it (no trim). */
  walletBind = (challengeId: string, address: string, signature: string) => this.call<{ id: string; address: string; asset: string; network: string; provedAt: string }>('POST', '/v1/console/wallet/binding', { challengeId, address, signature })
  walletBindings = () => this.call<WalletBinding[]>('GET', '/v1/console/wallet/bindings')
}

/** One plain sentence per refusal. The server answers every verification failure the same on purpose, so this does too. */
export function consoleErrorText(e: unknown): string {
  if (!(e instanceof ConsoleApiError)) return 'Não foi possível falar com o nó. Tente de novo.'
  if (e.code === 'REAUTH_REQUIRED') return 'Esta alteração pede um novo login com a passkey.'
  if (e.status === 401 && e.code === 'AUTH_ERROR') return 'Sua sessão terminou. Entre de novo.'
  if (e.status === 401) return 'Não foi possível entrar.'
  if (e.status === 403) return 'O nó recusou esta ação.'
  if (e.code === 'CONSOLE_UNCONFIGURED') return 'A Console não está disponível neste nó.'
  if (e.status === 429) return 'Muitas tentativas. Aguarde um pouco.'
  return 'Não foi possível concluir. Confira os dados e tente de novo.'
}

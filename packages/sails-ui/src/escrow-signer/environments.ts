/**
 * Escrow signer builds, one per environment. Each build fixes its network and the exact addresses it may return to;
 * nothing is read at run time. An absent or unknown environment fails the build, with no fallback.
 *   ESCROW_SIGNER_ENV=local npx vite build -c vite.escrow-signer.config.ts
 */

/** The networks a signer build may fix: regtest, and signet for the Gen-2 rehearsal. Another network is a separate decision. */
export const ESCROW_SIGNER_NETWORKS = ['regtest', 'signet'] as const
export type EscrowSignerNetwork = (typeof ESCROW_SIGNER_NETWORKS)[number]

export interface EscrowSignerEnvironment {
  network: EscrowSignerNetwork
  /** Exact origin + path, https only; http://localhost or 127.0.0.1 only where `localhost` is set (the local build). */
  returnTo: readonly string[]
  localhost: boolean
}

export const ESCROW_SIGNER_ENVIRONMENTS: Readonly<Record<string, EscrowSignerEnvironment>> = {
  local: { network: 'regtest', returnTo: ['http://localhost:5240/trade', 'http://127.0.0.1:5240/trade'], localhost: true },
  // The signet rehearsal on the same machine, with the Market's local address.
  'local-signet': { network: 'signet', returnTo: ['http://localhost:5240/trade', 'http://127.0.0.1:5240/trade'], localhost: true },
}
/** The builds that run on the person's own machine: the only ones that may return to localhost. */
const LOCAL_BUILDS = ['local', 'local-signet']

/** The named environment, checked; throws on an absent or unknown name, an unlisted network or a return address it does not allow. */
export function escrowSignerEnvironment(name: string | undefined, table: Readonly<Record<string, EscrowSignerEnvironment>> = ESCROW_SIGNER_ENVIRONMENTS): EscrowSignerEnvironment & { name: string } {
  if (!name || !Object.prototype.hasOwnProperty.call(table, name)) throw new Error(`escrow signer: unknown build environment ${name ? `"${name}"` : '(ESCROW_SIGNER_ENV is not set)'}`)
  const env = table[name]!
  if (!(ESCROW_SIGNER_NETWORKS as readonly string[]).includes(env.network)) throw new Error(`escrow signer: network ${env.network} is not listed`)
  if (env.localhost && !LOCAL_BUILDS.includes(name)) throw new Error('escrow signer: only a local build may return to localhost')
  for (const to of env.returnTo) {
    let u: URL
    try { u = new URL(to) } catch { throw new Error(`escrow signer: bad return address ${to}`) }
    const local = u.protocol === 'http:' && (u.hostname === 'localhost' || u.hostname === '127.0.0.1')
    if (!(u.protocol === 'https:' || (local && env.localhost))) throw new Error(`escrow signer: return address ${to} is not https`)
    if (u.origin + u.pathname !== to || u.username || u.password) throw new Error(`escrow signer: return address ${to} must be an exact origin and path`)
  }
  return { name, ...env }
}

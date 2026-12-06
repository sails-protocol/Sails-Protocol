/**
 * @satsails/p2p-trading-sdk — Capability declaration module (verified against
 * src/modules/open-agents/capability.routes.ts directly).
 *
 * rfcs/RFC-013-capability-registry-and-wallet-adapter.md. Self-issued
 * grants only, matching the real route's current scope — a caller
 * declares and grants themselves scope over their own capabilities.
 *
 * Issue #303 — a self-issued grant is the participant's OWN consent/
 * delegation, NOT independent third-party authorization. Production
 * servers enforce Capability Authority (ENFORCE_CAPABILITIES=true is
 * mandatory) and accept ONLY the canonical (capabilityName, scope) pairs in
 * CANONICAL_CAPABILITY_SCOPES below (mirrors src/core/capability-registry.ts,
 * which a root-level test keeps in lockstep). ensureCanonicalGrants() is the
 * supported onboarding call: every participant that must trade, seller,
 * arbiter or integrator, needs these grants before the gated actions work.
 */
import type { SailsTransport } from '../transport'
import type { CapabilityGrant } from '../types'
import type { WalletAdapter } from '../wallet-adapter'

export interface RegisterCapabilityInput {
  capabilityName: string
  scope: string[]
  constraints?: Record<string, unknown>
}

/** The only (capabilityName -> action scopes) pairs the server accepts and its gates consume. */
export const CANONICAL_CAPABILITY_SCOPES: Readonly<Record<string, readonly string[]>> = {
  'trade-coordination': ['intent.created', 'intent.discovering'],
  settlement: ['settlement.escrow.released', 'settlement.escrow.refunded', 'settlement.escrow.split'],
}

function grantIsLive(grant: CapabilityGrant): boolean {
  const constraints = grant.constraints
  if (constraints === undefined || constraints === null) return true
  if (typeof constraints !== 'object' || Array.isArray(constraints)) return false
  if (!Object.prototype.hasOwnProperty.call(constraints, 'expiresAt')) return true
  const expiresAt = constraints.expiresAt
  if (typeof expiresAt !== 'string') return false
  const match = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.\d+)?(Z|([+-])(\d{2}):(\d{2}))$/i.exec(expiresAt)
  if (!match) return false
  const year = Number(match[1])
  const month = Number(match[2])
  const day = Number(match[3])
  const hour = Number(match[4])
  const minute = Number(match[5])
  const second = Number(match[6])
  const leapYear = year % 4 === 0 && (year % 100 !== 0 || year % 400 === 0)
  const daysInMonth = [31, leapYear ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31][month - 1]
  if (!daysInMonth || day < 1 || day > daysInMonth || hour > 23 || minute > 59 || second > 59) return false
  if (match[9] !== undefined) {
    const offsetHour = Number(match[9])
    const offsetMinute = Number(match[10])
    if (offsetHour > 14 || (offsetHour === 14 && offsetMinute !== 0) || offsetMinute > 59) return false
  }
  const timestamp = Date.parse(expiresAt)
  return Number.isFinite(timestamp) && timestamp > Date.now()
}

export class SailsCapabilitiesModule {
  constructor(private readonly transport: SailsTransport) {}

  /** Requires an active session. */
  async register(input: RegisterCapabilityInput): Promise<CapabilityGrant> {
    return this.transport.post<CapabilityGrant>('/v1/capabilities/register', input, true)
  }

  async list(participantId: string): Promise<CapabilityGrant[]> {
    return this.transport.get<CapabilityGrant[]>(`/v1/capabilities/${participantId}`)
  }

  /** Requires an active session. */
  async revoke(grantId: string): Promise<void> {
    await this.transport.post(`/v1/capabilities/${grantId}/revoke`, undefined, true)
  }

  /**
   * Issue #303 - the supported onboarding call. Idempotent: lists the
   * caller's live grants and self-issues ONLY the canonical capabilities
   * whose action scopes are not yet fully covered by a live grant, so it is
   * safe to call on every login. Needed by every actor that reaches a gate:
   * buyers/sellers (trade-coordination + settlement), and arbiters (the
   * settlement grant - an assigned arbiter without one fails closed on
   * release/refund/split). Requires an active session. Returns the caller's
   * live canonical grants after the call.
   */
  async ensureCanonicalGrants(participantId: string): Promise<CapabilityGrant[]> {
    const live = (await this.list(participantId)).filter(grantIsLive)
    for (const [capabilityName, scopes] of Object.entries(CANONICAL_CAPABILITY_SCOPES)) {
      const covered = new Set(live.filter((g) => g.capabilityName === capabilityName).flatMap((g) => g.scope))
      if (scopes.every((s) => covered.has(s))) continue
      live.push(await this.register({ capabilityName, scope: [...scopes] }))
    }
    return live.filter((g) => Object.prototype.hasOwnProperty.call(CANONICAL_CAPABILITY_SCOPES, g.capabilityName))
  }

  /**
   * @deprecated Issue #303 - a wallet's technical capabilities
   * (`getCapabilities()`: assets, rails, supportsP2PTrading...) describe what
   * the wallet CAN do; they are not permission and never define which
   * CapabilityGrant a participant holds. The old implementation turned them
   * into a single grant with capability names as scopes, which no gate
   * consumes and which the server now rejects. This method is kept for
   * source compatibility only: `wallet` is intentionally NOT consulted, it
   * self-issues both canonical grants (trade-coordination, settlement) and
   * returns the trade-coordination one. Prefer ensureCanonicalGrants().
   */
  async registerFromWallet(_wallet: WalletAdapter): Promise<CapabilityGrant> {
    const grants: CapabilityGrant[] = []
    for (const [capabilityName, scopes] of Object.entries(CANONICAL_CAPABILITY_SCOPES)) {
      grants.push(await this.register({ capabilityName, scope: [...scopes] }))
    }
    return grants[0]
  }
}

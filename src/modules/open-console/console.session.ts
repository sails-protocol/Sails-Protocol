/**
 * Console sessions: their own Redis namespace (a trading session token is never a console token, and the reverse),
 * one active role per token, and account and grant re-read from the database on every request, so suspension and
 * revocation take effect at once.
 */
import { randomBytes } from 'crypto'
import type { FastifyRequest } from 'fastify'
import { prisma } from '../../common/database'
import { redis } from '../../common/redis'
import { config } from '../../config'
import { AppError, AuthError, ForbiddenError } from '../../common/errors'
import { sha256Hex, type ConsoleRole } from './console.service'

const PREFIX = 'console:session:'
/** Switching INTO these needs a fresh passkey assertion: the person signs in again, choosing that role. */
const STEP_UP_ROLES: readonly ConsoleRole[] = ['TREASURY_VIEW', 'ADMIN']

export interface ConsoleContext {
  accountId: string
  grantId: string
  role: ConsoleRole
  /** When the person last presented a passkey (ms). A role switch keeps it; only a login or registration sets it. */
  authAt: number
  /** The only source of data ownership. Never take a scope from the client. */
  scopeId: string
}
export type ConsoleRequest = FastifyRequest & { console: ConsoleContext }

const key = (token: string) => `${PREFIX}${sha256Hex(token)}`
export const bearer = (req: FastifyRequest): string => req.headers['authorization']?.replace(/^Bearer\s+/i, '') ?? ''

async function activeGrant(accountId: string, grantId: string): Promise<ConsoleContext | null> {
  const grant = await prisma.consoleGrant.findUnique({ where: { id: grantId }, include: { account: true } })
  if (!grant || grant.accountId !== accountId || grant.revokedAt || grant.account.status !== 'ACTIVE') return null
  return { accountId, grantId, role: grant.role as ConsoleRole, scopeId: grant.scopeId, authAt: 0 }
}

/** Only a verified passkey login or registration may call it; no route creates a session otherwise. */
export async function createSession(accountId: string, grantId: string, authAt = Date.now()): Promise<{ token: string; expiresIn: number }> {
  if (!await activeGrant(accountId, grantId)) throw new ForbiddenError('Role is not available')
  const token = randomBytes(32).toString('hex')
  await redis.set(key(token), JSON.stringify({ accountId, grantId, authAt }), 'EX', config.auth.sessionTtlSeconds)
  return { token, expiresIn: config.auth.sessionTtlSeconds }
}

export async function endSession(token: string): Promise<void> {
  await redis.del(key(token))
}

export async function switchRole(token: string, current: ConsoleContext, grantId: string) {
  const next = await activeGrant(current.accountId, grantId)
  if (!next) throw new ForbiddenError('Role is not available')
  if (STEP_UP_ROLES.includes(next.role)) throw new AppError('This role needs a new login', 403, 'REAUTH_REQUIRED')
  const session = await createSession(current.accountId, grantId, current.authAt)
  await endSession(token)
  return session
}

/** Fastify preHandler. A route lists the roles it serves; an empty list serves nobody. */
export function requireConsole(roles: readonly ConsoleRole[]) {
  return async (req: FastifyRequest, _reply: unknown): Promise<void> => {
    if (config.isProduction && !(config.console?.rpId && config.console?.origin)) {
      throw new AppError('The Console is not configured on this node', 503, 'CONSOLE_UNCONFIGURED')
    }
    const token = bearer(req)
    const raw = token ? await redis.get(key(token)) : null
    if (!raw) throw new AuthError('Console session expired or invalid')
    const stored = JSON.parse(raw) as { accountId: string; grantId: string; authAt?: number }
    const context = await activeGrant(stored.accountId, stored.grantId)
    if (!context) throw new AuthError('Console session expired or invalid')
    if (!roles.includes(context.role)) throw new ForbiddenError('Your active role cannot do this')
    ;(req as ConsoleRequest).console = { ...context, authAt: stored.authAt ?? 0 }
  }
}

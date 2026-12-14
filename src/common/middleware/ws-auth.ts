/**
 * Single-use WS ticket resolution for WebSocket upgrade routes — a
 * browser client can't set an Authorization header on a WS upgrade
 * request the way `requireAuth` (auth.ts) expects, so both
 * chat.routes.ts and relay.routes.ts authenticate via a query param
 * instead. Extracted here because both files had their own identical
 * copy of this function (found while adding relay.routes.ts, which
 * would have made it a third copy).
 *
 * Security review finding, 2026-08-15 (P1): this used to resolve a raw,
 * long-lived session token (`?token=`) straight against the same Redis
 * session store `requireAuth` uses — reusable, and dangerous to have
 * sitting in a URL that proxies/load-balancers/observability tooling
 * commonly log in full (pino's own request-log redact only masks named
 * object fields, never a substring inside req.url). Replaced with a
 * short-lived, single-use ticket (issueWsTicket() in auth.ts, minted by
 * an authenticated POST /v1/identity/ws-ticket call): resolving one
 * here immediately burns it, so even a ticket that does leak into a log
 * is worthless within seconds and can never be replayed a second time.
 *
 * Issue #301 — "immediately burns it" above used to be a separate
 * `GET` then `DEL`, which does not actually guarantee one-time
 * consumption under concurrency: two simultaneous WS upgrades racing
 * the same ticket could both complete the `GET` before either `DEL`
 * ran, both resolving the same participantId. Replaced with
 * `atomicConsume()` — a single Redis-server-side operation with exactly
 * one winner across any number of concurrent callers, real across every
 * process/instance sharing this Redis, not just within one.
 *
 * Issue #312 — a ticket is accepted only while the session that issued it is
 * still live: the value carries that session token, and the session key is
 * checked after the ticket is consumed (so a ticket of an ended session is
 * burned, never left reusable). An already-open connection is not closed
 * when its session later ends.
 */
import { atomicConsume } from '../redis/atomic-consume'
import { redis } from '../redis'

// v2: the value is JSON {participantId, sessionToken}. A new namespace, so an instance still running the previous
// release never reads a v2 ticket and this one never reads a v1 ticket (no fallback): both fail closed during a
// rolling deploy, at the cost of the in-flight tickets of one TTL.
export const WS_TICKET_PREFIX = 'auth:ws-ticket:v2:'
const SESSION_PREFIX = 'auth:session:'
// The only session writer (auth.ts verifySignedChallenge) mints randomBytes(32).toString('hex').
export const SESSION_TOKEN_FORMAT = /^[0-9a-f]{64}$/

/** The ticket's value, parsed strictly: exactly these two non-empty string keys, or null. Never logs the value. */
function parseTicketValue(raw: unknown): { participantId: string; sessionToken: string } | null {
  if (typeof raw !== 'string') return null
  let v: unknown
  try {
    v = JSON.parse(raw)
  } catch {
    return null // the SyntaxError message quotes the input, which carries a session token: never logged
  }
  if (typeof v !== 'object' || v === null || Array.isArray(v)) return null
  const keys = Object.keys(v)
  if (keys.length !== 2 || !keys.includes('participantId') || !keys.includes('sessionToken')) return null
  const { participantId, sessionToken } = v as Record<string, unknown>
  if (typeof participantId !== 'string' || participantId.length === 0) return null
  if (typeof sessionToken !== 'string' || !SESSION_TOKEN_FORMAT.test(sessionToken)) return null
  return { participantId, sessionToken }
}

export async function resolveParticipantFromTicket(ticket: string | undefined): Promise<string | null> {
  if (!ticket) return null
  const bound = parseTicketValue(await atomicConsume(`${WS_TICKET_PREFIX}${ticket}`))
  if (!bound) return null
  try {
    const live = await redis.get(`${SESSION_PREFIX}${bound.sessionToken}`)
    return live === bound.participantId ? bound.participantId : null
  } catch {
    return null // a session lookup that cannot be answered never admits the ticket
  }
}

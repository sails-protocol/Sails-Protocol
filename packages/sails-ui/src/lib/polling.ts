/**
 * Background reads that keep a screen current without eating the node's per-IP request limit (100 per minute for everything an IP does).
 * One read at a time; none while the tab is hidden; and after the node answered 429 (rate limit) none until the time it asked for.
 */

/** How long to stay quiet after a 429 whose error carries no wait time (the SDK already waited the header's value inside the call). */
export const RATE_LIMIT_FALLBACK_MS = 30_000

export const isRateLimited = (err: unknown): boolean => {
  const e = err as { statusCode?: unknown; name?: unknown } | null | undefined
  return e?.statusCode === 429 || e?.name === 'SailsRateLimitError'
}

/** The wait the node asked for when the error carries it (`retryAfterMs`), otherwise the fallback. */
export const rateLimitWaitMs = (err: unknown): number => {
  const ms = (err as { retryAfterMs?: unknown } | null | undefined)?.retryAfterMs
  return typeof ms === 'number' && Number.isFinite(ms) && ms > 0 ? ms : RATE_LIMIT_FALLBACK_MS
}

export interface PollEnv {
  setInterval: (fn: () => void, ms: number) => unknown
  clearInterval: (id: unknown) => void
  now: () => number
  hidden: () => boolean
  /** Calls `fn` whenever the tab comes back to the front or gets focus; returns the way to stop. */
  onWake: (fn: () => void) => () => void
}

const browserEnv = (): PollEnv => ({
  setInterval: (fn, ms) => window.setInterval(fn, ms),
  clearInterval: (id) => window.clearInterval(id as number),
  now: () => Date.now(),
  hidden: () => document.hidden,
  onWake: (fn) => {
    document.addEventListener('visibilitychange', fn)
    window.addEventListener('focus', fn)
    return () => { document.removeEventListener('visibilitychange', fn); window.removeEventListener('focus', fn) }
  },
})

/**
 * Reads on a timer and on every wake. `read` must reject with the node's error so a 429 can be seen.
 * Returns the stop function. `enabled` false skips the tick (for example once the escrow is closed).
 */
export function startPolling(read: () => Promise<unknown>, options: { intervalMs: number; enabled?: () => boolean; env?: PollEnv }): () => void {
  const env = options.env ?? browserEnv()
  let inFlight = false
  let quietUntil = 0
  const tick = () => {
    if (inFlight || env.hidden() || env.now() < quietUntil || (options.enabled && !options.enabled())) return
    inFlight = true
    read()
      .catch((err) => { if (isRateLimited(err)) quietUntil = env.now() + rateLimitWaitMs(err) })
      .finally(() => { inFlight = false })
  }
  const id = env.setInterval(tick, options.intervalMs)
  const stopWake = env.onWake(tick)
  return () => { env.clearInterval(id); stopWake() }
}

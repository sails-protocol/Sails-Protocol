/**
 * Noticing by itself that the nó Sails answers again (components/layout/NodeUnreachableBanner.tsx).
 *
 * While the node is away, one light read is repeated at growing intervals. Only
 * the answer to that read announces the return: other requests can succeed while one address keeps failing, and
 * announcing on any of them would make a page read again without pause. The interval keeps growing when the node drops
 * again soon after a return, so an unstable node never gets more than one announcement per interval.
 */
const DELAYS_MS = [5_000, 10_000, 20_000, 30_000] as const
/** A return that lasted this long counts as stable: the next outage starts from the shortest interval. */
const STABLE_MS = 60_000

let attempt = 0
let lastReturnAt = -Infinity
const listeners = new Set<() => void>()

/** `read` never rejects; `answered` says whether the node is reachable after it. */
export interface QuietChecks {
  read: () => Promise<void>
  answered: () => boolean
  /** True while checking would be useless or would repeat a read the person just asked for. */
  skip: () => boolean
}

/** Starts checking for the return; the result stops it. */
export function startQuietChecks({ read, answered, skip }: QuietChecks): () => void {
  let timer: ReturnType<typeof setTimeout> | undefined
  let stopped = false
  let reading = false
  if (Date.now() - lastReturnAt >= STABLE_MS) attempt = 0

  const schedule = () => {
    clearTimeout(timer)
    timer = setTimeout(check, DELAYS_MS[Math.min(attempt, DELAYS_MS.length - 1)])
  }
  async function check() {
    if (stopped || reading) return
    if (skip()) return schedule()
    clearTimeout(timer)
    attempt += 1
    reading = true
    await read()
    reading = false
    // The answer itself hides the banner, which stops these checks before this line: announce it anyway.
    if (answered()) {
      lastReturnAt = Date.now()
      stopped = true
      listeners.forEach((l) => l())
    } else if (!stopped) schedule()
  }

  schedule()
  return () => {
    stopped = true
    clearTimeout(timer)
  }
}

/** Called when the node answers again after an outage, without the person asking. */
export function subscribeNodeReturn(listener: () => void): () => void {
  listeners.add(listener)
  return () => { listeners.delete(listener) }
}

/** Test-only reset to the initial state. */
export function resetNodeRecovery(): void {
  attempt = 0
  lastReturnAt = -Infinity
  listeners.clear()
}

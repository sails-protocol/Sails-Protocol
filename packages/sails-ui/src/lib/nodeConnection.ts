/**
 * Live reachability of the configured nó Sails, fed by every SDK request (lib/sailsClient.ts's fetchImpl wrapper).
 * An HTTP response proves the node answered: 'online', 4xx/5xx included, except the gateway's own: 502 and 504 (the node never sends
 * them) and a 503 that is not JSON (the node's own 503s, like "no fee estimate", are JSON). A reverse proxy with the node down
 * answers 502 with an empty or text/plain body, so the node did not answer and that counts as 'unreachable'. A request that never got a
 * response (fetch rejected: offline, DNS, CORS, refused, timeout) is 'unreachable' too. An AbortError is the app
 * cancelling its own request (unmount, superseded read), so it changes nothing. Pure and import-free for Node tests.
 */
export type NodeConnectionStatus = 'unknown' | 'online' | 'unreachable'

let status: NodeConnectionStatus = 'unknown'
const listeners = new Set<() => void>()

function set(next: NodeConnectionStatus): void {
  if (next === status) return
  status = next
  listeners.forEach((l) => l())
}

export function getNodeConnectionStatus(): NodeConnectionStatus {
  return status
}

export function subscribeNodeConnection(listener: () => void): () => void {
  listeners.add(listener)
  return () => { listeners.delete(listener) }
}

/** True for an answer the gateway in front of the node made, not the node: 502/504, or a 503 whose body is not JSON. */
function isGatewayAnswer(httpStatus: number | undefined, contentType: string | null | undefined): boolean {
  if (httpStatus === 502 || httpStatus === 504) return true
  return httpStatus === 503 && !/json/i.test(contentType ?? '')
}

/** A response arrived: online, unless it is the gateway's own answer (see the top of this file). */
export function recordNodeResponse(httpStatus?: number, contentType?: string | null): void {
  set(isGatewayAnswer(httpStatus, contentType) ? 'unreachable' : 'online')
}

/** fetch rejected; aborts by the app itself are ignored. */
export function recordNodeFailure(error: unknown): void {
  if ((error as { name?: unknown } | null)?.name === 'AbortError') return
  set('unreachable')
}

/** Test-only reset to the initial state. */
export function resetNodeConnection(): void {
  set('unknown')
}

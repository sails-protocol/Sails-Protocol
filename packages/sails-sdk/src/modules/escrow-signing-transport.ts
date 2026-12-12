/**
 * Workspace-internal (not in the SDK's public entry): how the Market page and the outside escrow signer carry an
 * envelope request and its response by navigation, and the Market's one open round per escrow. The link format and
 * the rounds are not a public contract; only the Market and the signer in this repository use them.
 */
import {
  checkEscrowSigningRequest, escrowSigningRequestDigest, verifyEscrowSigningResponse,
  type EscrowSigningRequest, type EscrowSigningResponse,
} from './escrow-signing'

// ---------------------------------------------------------------------------------------------------------------
// Return by navigation: the Market opens the signer with the request in the URL fragment (`#req=`), the signer returns
// with the response (`#res=`). A fragment never reaches a server; each side reads it and clears it before anything
// else runs. Base64url of the JSON, UTF-8.

function b64url(text: string): string {
  const bytes = new TextEncoder().encode(text)
  let bin = ''
  // In chunks: spreading hundreds of kB into one call overflows the stack in some engines.
  for (let i = 0; i < bytes.length; i += 0x8000) bin += String.fromCharCode(...bytes.subarray(i, i + 0x8000))
  return btoa(bin).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')
}
const unb64url = (s: string) => new TextDecoder('utf-8', { fatal: true }).decode(Uint8Array.from(atob(s.replace(/-/g, '+').replace(/_/g, '/')), (c) => c.charCodeAt(0)))

/** `#req=…` or `#res=…` for a request or a response. */
export function escrowSigningFragment(kind: 'req' | 'res', value: EscrowSigningRequest | EscrowSigningResponse): string {
  return `#${kind}=${b64url(JSON.stringify(value))}`
}

/** Reads a `#req=` / `#res=` fragment; anything else, or anything malformed, is null (never throws). */
export function readEscrowSigningFragment(hash: string, kind: 'req' | 'res'): unknown | null {
  try {
    const prefix = `#${kind}=`
    if (typeof hash !== 'string' || !hash.startsWith(prefix) || hash.length > 200_000) return null
    const v = JSON.parse(unb64url(hash.slice(prefix.length)))
    return v && typeof v === 'object' ? v : null
  } catch {
    return null
  }
}

/** One escrow's signing rounds as the Market keeps them (JSON, so a page can keep it in its session storage). */
export interface EscrowSigningRoundState {
  open?: { requestDigest: string; request: EscrowSigningRequest }
  /** Digests of rounds answered and applied. */
  applied: string[]
  /** Digests of rounds replaced by a newer request before being answered. */
  replaced: string[]
}
export interface EscrowSigningRoundStore {
  get(escrowId: string): EscrowSigningRoundState | undefined
  set(escrowId: string, state: EscrowSigningRoundState): void
}
export type EscrowSigningReceipt =
  | { status: 'accepted'; request: EscrowSigningRequest }
  | { status: 'cancelled' }
  | { status: 'already-applied' }
  | { status: 'refused'; reason: string }

/**
 * The Market's side of the return: one open round per escrow. Only an answer to the open round's digest counts. An
 * answer to a replaced round is refused, the same answer applied twice changes nothing, and a cancellation (which
 * carries no signature and can be forged by any page) never closes or changes the round: the person can still sign it.
 */
export class EscrowSigningRounds {
  constructor(private readonly store: EscrowSigningRoundStore = memoryRoundStore()) {}

  /** Opens a round for the request's escrow (a round still open is replaced) and returns its digest. */
  open(request: EscrowSigningRequest, now: number = Date.now()): string {
    const check = checkEscrowSigningRequest(request, now)
    if (!check.ok) throw new Error(`escrow signing: ${check.reason}`)
    const s = this.state(request.escrowId)
    const requestDigest = escrowSigningRequestDigest(request)
    if (s.open && s.open.requestDigest !== requestDigest) s.replaced.push(s.open.requestDigest)
    this.store.set(request.escrowId, { ...s, open: { requestDigest, request } })
    return requestDigest
  }

  /** Applies an answer that came back for this escrow. */
  receive(escrowId: string, response: EscrowSigningResponse, now: number = Date.now()): EscrowSigningReceipt {
    const s = this.state(escrowId)
    const digest = response && typeof response === 'object' ? response.requestDigest : undefined
    if (typeof digest !== 'string') return { status: 'refused', reason: 'malformed response' }
    if (s.applied.includes(digest)) return { status: 'already-applied' }
    if (s.replaced.includes(digest)) return { status: 'refused', reason: 'this answer is from an earlier round; nothing changed' }
    if (!s.open || s.open.requestDigest !== digest) return { status: 'refused', reason: 'response answers a different request' }
    if (response.escrowId !== escrowId) return { status: 'refused', reason: 'response is for another escrow' }
    if (response.status === 'cancelled' && response.envelope === 1) return { status: 'cancelled' }
    const check = verifyEscrowSigningResponse(s.open.request, response, now)
    if (!check.ok) return { status: 'refused', reason: check.reason ?? 'refused' }
    const request = s.open.request
    this.store.set(escrowId, { applied: [...s.applied, digest], replaced: s.replaced })
    return { status: 'accepted', request }
  }

  /** The round waiting for an answer, if any (a reloaded page rebuilds its screen from this and the escrow id). */
  current(escrowId: string): EscrowSigningRequest | undefined {
    return this.state(escrowId).open?.request
  }

  private state(escrowId: string): EscrowSigningRoundState {
    const s = this.store.get(escrowId)
    return { open: s?.open, applied: [...(s?.applied ?? [])], replaced: [...(s?.replaced ?? [])] }
  }
}

export function memoryRoundStore(): EscrowSigningRoundStore {
  const m = new Map<string, EscrowSigningRoundState>()
  return { get: (id) => m.get(id), set: (id, s) => { m.set(id, JSON.parse(JSON.stringify(s))) } }
}

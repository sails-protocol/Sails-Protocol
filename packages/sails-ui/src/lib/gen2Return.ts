/**
 * Gen-2 escrow: the signer returns to the Market's fixed `/trade` address with `#res=…`. The Market keeps, in this tab,
 * what it asked for (the round) before it leaves for the signer, so the answer finds the SAME trade again. Pure logic:
 * storage, the fragment reader and the SDK's return check are passed in.
 */
import type { EscrowSigningRequest, EscrowSigningResponse } from '@satsails/p2p-trading-sdk'

export type Gen2RoundKind = 'key' | 'possession' | 'policy' | 'deposit' | 'destination' | 'spend'
export interface StoredRound {
  kind: Gen2RoundKind
  tradeId: string
  role: 'BUYER' | 'SELLER'
  request: EscrowSigningRequest
  extra?: Record<string, unknown> // what the node needs back with the answer (key round challenges, possession challenge, address, spend choice)
  answer?: EscrowSigningResponse // set once the answer was checked; the trade page sends it to the node
}
export interface RoundStorage { getItem(k: string): string | null; setItem(k: string, v: string): void }

const KEY = 'sails.gen2.rounds'
const MAX = 8 // one tab holds a few rounds at most

const isRound = (v: unknown): v is StoredRound => {
  const r = v as StoredRound
  return !!r && typeof r.kind === 'string' && typeof r.tradeId === 'string' && (r.role === 'BUYER' || r.role === 'SELLER') && !!r.request && typeof r.request.escrowId === 'string'
    && typeof r.request.roundId === 'string' && typeof r.request.operation === 'string'
}

export function loadRounds(s: RoundStorage): StoredRound[] {
  try {
    const v = JSON.parse(s.getItem(KEY) ?? '[]')
    return Array.isArray(v) ? v.filter(isRound) : []
  } catch { return [] }
}

/** One round per escrow and kind: a new request replaces the old one. */
export function saveRound(s: RoundStorage, round: StoredRound): void {
  const rest = loadRounds(s).filter((r) => !(r.request.escrowId === round.request.escrowId && r.kind === round.kind))
  s.setItem(KEY, JSON.stringify([...rest, round].slice(-MAX)))
}

export type Gen2ReturnResult =
  | { kind: 'none' } // no answer in the address
  | { kind: 'unknown' } // an answer for a round this tab never asked for
  | { kind: 'cancelled'; tradeId: string } // the person cancelled in the signer: nothing changes
  | { kind: 'refused'; tradeId: string; reason: string }
  | { kind: 'ok'; tradeId: string }

export interface ReturnDeps {
  readFragment: (hash: string, kind: 'res') => unknown | null
  check: (req: EscrowSigningRequest, res: EscrowSigningResponse, expected: { origin: string; path: string; escrowId: string; roundId: string; operation: EscrowSigningRequest['operation'] }) => { ok: boolean; reason?: string }
  digest: (req: EscrowSigningRequest) => string
}

/** Reads the answer from the address, finds the round it belongs to, checks it, and keeps the checked answer. */
export function resolveGen2Return(s: RoundStorage, hash: string, origin: string, path: string, deps: ReturnDeps): Gen2ReturnResult {
  const res = deps.readFragment(hash, 'res') as EscrowSigningResponse | null
  if (!res) return { kind: 'none' }
  const rounds = loadRounds(s)
  // The answer names its request by digest: an older unanswered round of the same escrow never captures it.
  const round = rounds.find((r) => r.request.escrowId === res.escrowId && !r.answer && deps.digest(r.request) === res.requestDigest)
  if (!round) return { kind: 'unknown' }
  if (res.status === 'cancelled') return { kind: 'cancelled', tradeId: round.tradeId }
  const { request } = round
  const c = deps.check(request, res, { origin, path, escrowId: request.escrowId, roundId: request.roundId, operation: request.operation })
  if (!c.ok) return { kind: 'refused', tradeId: round.tradeId, reason: c.reason ?? '' }
  s.setItem(KEY, JSON.stringify(rounds.map((r) => (r === round ? { ...round, answer: res } : r))))
  return { kind: 'ok', tradeId: round.tradeId }
}

export function removeRound(s: RoundStorage, round: StoredRound): void {
  s.setItem(KEY, JSON.stringify(loadRounds(s).filter((r) => !(r.request.escrowId === round.request.escrowId && r.kind === round.kind))))
}

/**
 * Gen-2 escrow, the six signer rounds (keys, possession, address confirmation, deposit record, payout destination, spend):
 * what the trade page asks the node for, and what it sends back once the signer's answer was checked. Pure; the SDK calls,
 * the tab storage and the signer link builder are passed in. Never builds a request itself: the node does, the signer answers.
 */
import type { EscrowSigningRequest, EscrowSigningResponse } from '@satsails/p2p-trading-sdk'
import { loadRounds, removeRound, saveRound, type Gen2RoundKind, type RoundStorage, type StoredRound } from './gen2Return'

type Party = 'BUYER' | 'SELLER'
type Pair = [string, string]
type Selection = { kind?: 'RELEASE' | 'REFUND'; cooperative?: boolean }
type Req = { request: EscrowSigningRequest }
/** The signer's answer travels whole (the response payload); the round's own context goes in the other argument. */
type Answer = EscrowSigningResponse['payload']

/** The part of settlement.gen2 the screen uses (provisional names). */
export interface Gen2Api {
  keyRound(id: string, role: Party): Promise<Req & { challenges: Pair }>
  answerKeyRound(id: string, round: { role: Party; challenges: Pair }, answer: Answer): Promise<unknown>
  possessionRequest(id: string, role: Party): Promise<Req & { challenge: string }>
  proveKeyPossession(id: string, proof: { role: Party; challenge: string }, answer: Answer): Promise<unknown>
  policyConfirmationRequest(id: string): Promise<Req>
  confirmPolicy(id: string, role: Party, answer: Answer): Promise<unknown>
  depositRecordRequest(id: string): Promise<Req>
  recordRecoveryFile(id: string, role: Party, answer: Answer): Promise<unknown>
  destinationRequest(id: string, d: { role: Party; address: string }): Promise<Req>
  authorizeDestination(id: string, destination: { role: Party; address: string }, answer: Answer): Promise<unknown>
  spendRequest(id: string, s?: Selection): Promise<{ request: EscrowSigningRequest | null }>
  submitSpend(id: string, answer: Answer, s?: Selection): Promise<unknown>
}
export interface StartDeps { api: Gen2Api; storage: RoundStorage; signerUrl: string; returnTo: string; fragment: (kind: 'req', r: EscrowSigningRequest) => string }
export interface StartArg { address?: string; selection?: Selection }

/** Asks the node for the round, keeps it in this tab and returns the signer address to open; null when the node has no request yet (the spend, before the payee authorizes the destination). */
export async function startRound(d: StartDeps, kind: Gen2RoundKind, tradeId: string, escrowId: string, role: Party, arg: StartArg = {}): Promise<string | null> {
  let request: EscrowSigningRequest | null
  let extra: Record<string, unknown> | undefined
  switch (kind) {
    case 'key': { const r = await d.api.keyRound(escrowId, role); request = r.request; extra = { challenges: r.challenges }; break }
    case 'possession': { const r = await d.api.possessionRequest(escrowId, role); request = r.request; extra = { challenge: r.challenge }; break }
    case 'policy': request = (await d.api.policyConfirmationRequest(escrowId)).request; break
    case 'deposit': request = (await d.api.depositRecordRequest(escrowId)).request; break
    case 'destination': {
      if (!arg.address) throw new Error('a payout address is needed')
      request = (await d.api.destinationRequest(escrowId, { role, address: arg.address })).request; extra = { address: arg.address }; break
    }
    case 'spend': request = (await d.api.spendRequest(escrowId, arg.selection)).request; extra = { selection: arg.selection ?? {} }; break
  }
  if (!request) return null
  const withReturn: EscrowSigningRequest = { ...request, returnTo: d.returnTo }
  saveRound(d.storage, { kind, tradeId, role, request: withReturn, extra })
  return d.signerUrl + d.fragment('req', withReturn)
}

const pair = (v: unknown): v is Pair => Array.isArray(v) && v.length === 2 && v.every((x) => typeof x === 'string')
const str = (v: unknown): v is string => typeof v === 'string' && v.length > 0

/** One answer to the node; false when it is not usable. The round is dropped only after the node accepts it. */
async function sendOne(api: Gen2Api, storage: RoundStorage, escrowId: string, round: StoredRound): Promise<boolean> {
  const payload = round.answer?.payload
  if (!payload || typeof payload !== 'object') return false
  const x = round.extra ?? {}
  switch (round.kind) {
    case 'key':
      if (!pair(x.challenges)) return false
      await api.answerKeyRound(escrowId, { role: round.role, challenges: x.challenges }, payload); break
    case 'possession':
      if (!str(x.challenge)) return false
      await api.proveKeyPossession(escrowId, { role: round.role, challenge: x.challenge }, payload); break
    case 'policy':
      await api.confirmPolicy(escrowId, round.role, payload); break
    case 'deposit': // the signer recorded the deposit and generated its recovery file: the node learns only that (the outpoint), never the file
      await api.recordRecoveryFile(escrowId, round.role, payload); break
    case 'destination':
      if (!str(x.address)) return false
      await api.authorizeDestination(escrowId, { role: round.role, address: x.address }, payload); break
    case 'spend':
      await api.submitSpend(escrowId, payload, x.selection as Selection | undefined); break
  }
  removeRound(storage, round)
  return true
}

/**
 * Sends every checked answer waiting for this escrow, once each; false when there was none to send. One that fails or is not usable never holds
 * back the others, and the recovery file (optional) goes last. Each failure is told to `onFailure`, and the first one is thrown at the end.
 */
export async function sendRoundAnswer(api: Gen2Api, storage: RoundStorage, escrowId: string, onFailure?: (round: StoredRound, error: unknown) => void): Promise<boolean> {
  const waiting = loadRounds(storage).filter((r) => r.request.escrowId === escrowId && r.answer)
  const failures: unknown[] = []
  let sent = false
  for (const round of [...waiting.filter((r) => r.kind !== 'deposit'), ...waiting.filter((r) => r.kind === 'deposit')]) {
    try { sent = (await sendOne(api, storage, escrowId, round)) || sent } catch (e) { failures.push(e); onFailure?.(round, e) }
  }
  if (failures.length) throw failures[0]
  return sent
}

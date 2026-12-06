/**
 * The node's side of the external arbiter signer (MULTISIG_ARBITER_SIGNER_URL). The node sends the ruling round, the
 * recorded outpoint and the authority's signed decision; the signer (scripts/arbiter-signer) checks all of it on its own,
 * against its own chain view and its own trusted authority keys, and returns the PSBT with the arbiter's signature.
 * The arbiter key never reaches the node.
 */
import { prisma } from '../../common/database'
import { AppError, EscrowError } from '../../common/errors'
import { config } from '../../config'
import { boundedFetch } from './bounded-rpc'

export interface SignedRulingDecision {
  disputeId: string
  escrowId: string
  appealRound: number
  authorityId: string
  outcome: 'RELEASE' | 'REFUND' | 'SPLIT'
  buyerBps: number | null
  issuedAt: string
  signature: string
}

export interface ArbiterSignRequest {
  psbtBase64: string
  outpoint: { txid: string; vout: number }
  arbiterId: string
  decision: SignedRulingDecision
}

/** The authority's signed decision exactly as resolveDispute() verified and stored it. Refuses when any part is missing. */
export async function loadSignedRulingDecision(disputeId: string): Promise<SignedRulingDecision> {
  const d = await prisma.dispute.findUnique({
    where: { id: disputeId },
    select: { id: true, escrowId: true, appealRound: true, arbiterId: true, ruling: true, authoritySignature: true, authorityIssuedAt: true, authorityBuyerBps: true },
  })
  if (!d || !d.ruling || !d.arbiterId || !d.authoritySignature || !d.authorityIssuedAt) {
    throw new EscrowError(`Dispute ${disputeId} has no complete signed authority decision; the external arbiter signer is not asked`)
  }
  return {
    disputeId: d.id, escrowId: d.escrowId, appealRound: d.appealRound, authorityId: d.arbiterId,
    outcome: d.ruling, buyerBps: d.ruling === 'SPLIT' ? d.authorityBuyerBps : null,
    issuedAt: d.authorityIssuedAt.toISOString(), signature: d.authoritySignature,
  }
}

/** Asks the external signer. A refusal or an unreachable signer is an error: the ruling waits, nothing is broadcast. */
export async function requestExternalArbiterSignature(request: ArbiterSignRequest): Promise<string> {
  let res: Response
  try {
    res = await boundedFetch(`${config.multisig.arbiterSignerUrl.replace(/\/$/, '')}/sign`, {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(request),
    }, { timeoutMs: 15_000 })
  } catch (err) {
    throw new AppError(`External arbiter signer unavailable: ${(err as Error).message}`, 503, 'ARBITER_SIGNER_UNAVAILABLE')
  }
  const body = await res.json().catch(() => ({})) as { signedPsbtBase64?: unknown; code?: unknown; message?: unknown }
  if (!res.ok || typeof body.signedPsbtBase64 !== 'string') {
    throw new AppError(`External arbiter signer refused: ${String(body.code ?? res.status)} ${String(body.message ?? '')}`.trim(), 409, 'ARBITER_SIGNER_REFUSED')
  }
  return body.signedPsbtBase64
}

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
import { payoutRecordsFor } from './payout-destination-records'
import type { SignedPayoutDestination } from './payout-destination'
import { feePolicyOf, type FeePolicyV1, type TradeCommitmentV1 } from '../open-p2p/trade-commitment'

export interface SignedRulingDecision {
  disputeId: string
  escrowId: string
  appealRound: number
  authorityId: string
  outcome: 'RELEASE' | 'REFUND' | 'SPLIT'
  buyerBps: number | null
  issuedAt: string
  version: 2
  outpoint: string
  signature: string
}

export interface ArbiterSignRequest {
  psbtBase64: string
  outpoint: { txid: string; vout: number }
  arbiterId: string
  decision: SignedRulingDecision
  /** Both parties' signed payout destinations (the records of the escrow's current keys). */
  payoutRecords: SignedPayoutDestination[]
  /** The trade commitment the payout records bind and its fee policy: the signer checks the protocol fee against them. */
  commitment: TradeCommitmentV1
  feePolicy: FeePolicyV1
}

/**
 * The authority's v2 decision exactly as resolveDispute() verified and stored it, with the escrow's funding outpoint it
 * signed. Refuses an incomplete decision and any decision that is not v2: the external signer has no v1 fallback.
 */
export async function loadSignedRulingDecision(disputeId: string): Promise<SignedRulingDecision> {
  const d = await prisma.dispute.findUnique({
    where: { id: disputeId },
    select: {
      id: true, escrowId: true, appealRound: true, arbiterId: true, ruling: true, authoritySignature: true, authorityIssuedAt: true,
      authorityBuyerBps: true, authorityDecisionVersion: true, escrow: { select: { txLockId: true, txLockVout: true } },
    },
  })
  if (!d || !d.ruling || !d.arbiterId || !d.authoritySignature || !d.authorityIssuedAt) {
    throw new EscrowError(`Dispute ${disputeId} has no complete signed authority decision; the external arbiter signer is not asked`)
  }
  if (d.authorityDecisionVersion !== 2 || !d.escrow?.txLockId || d.escrow.txLockVout === null) {
    throw new EscrowError(`Dispute ${disputeId} holds no authority decision v2 bound to a funding outpoint; the external arbiter signer accepts no other`)
  }
  return {
    disputeId: d.id, escrowId: d.escrowId, appealRound: d.appealRound, authorityId: d.arbiterId,
    outcome: d.ruling, buyerBps: d.ruling === 'SPLIT' ? d.authorityBuyerBps : null,
    issuedAt: d.authorityIssuedAt.toISOString(), version: 2, outpoint: `${d.escrow.txLockId}:${d.escrow.txLockVout}`,
    signature: d.authoritySignature,
  }
}

/** Both parties' signed payout destinations for the escrow's current buyer and seller keys. */
export async function loadPayoutRecords(escrowId: string): Promise<SignedPayoutDestination[]> {
  const keys = await prisma.escrowParticipantKey.findMany({ where: { escrowId, role: { in: ['buyer', 'seller'] } } })
  const buyer = keys.find((k) => k.role === 'buyer')
  const seller = keys.find((k) => k.role === 'seller')
  if (!buyer || !seller) throw new EscrowError(`Escrow ${escrowId} has no complete key set; the external arbiter signer is not asked`)
  return payoutRecordsFor(prisma, escrowId, { buyer: buyer.pubkey, seller: seller.pubkey })
}

/**
 * The escrow's committed fee terms as the parties signed them: the pair's trade commitment and the fee policy version it
 * names (frozen, even if retired since). The signer recomputes both digests, so nothing here is taken on trust.
 */
export async function loadCommittedFeeTerms(escrowId: string): Promise<{ commitment: TradeCommitmentV1; feePolicy: FeePolicyV1 }> {
  const escrow = await prisma.escrow.findUnique({ where: { id: escrowId }, select: { commitmentPair: { select: { trade: true, feePolicyVersionId: true } } } })
  const pair = escrow?.commitmentPair
  const policy = pair ? await prisma.feePolicyVersion.findUnique({ where: { id: pair.feePolicyVersionId } }) : null
  if (!pair || !policy) throw new EscrowError(`Escrow ${escrowId} has no committed fee terms; the external arbiter signer is not asked`)
  return { commitment: pair.trade as unknown as TradeCommitmentV1, feePolicy: feePolicyOf(policy) }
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

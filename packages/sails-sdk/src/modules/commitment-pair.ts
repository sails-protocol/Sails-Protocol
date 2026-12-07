/**
 * E25/E26 commitment pair, client side (docs/E25_COMMITMENT_PAIR_API.md): read the node's canonical terms, check them,
 * complete them with the payment destination digest, and sign both digests with the participant's own identity key.
 * Nothing here signs a Bitcoin transaction. The node re-verifies everything; these checks are the device's own.
 */
import nacl from 'tweetnacl'
import { bytesToHex, hexToBytes } from '@noble/hashes/utils.js'
import {
  feePolicyDigest, hashTradeCommitment, sha256Hex, paymentDestinationDigestV1, validatePaymentInstruction, verifyDigestSignature,
  type FeePolicyV1, type PaymentInstruction, type TradeCommitmentV2,
} from './trade-commitment'
import { encryptChatMessage, decryptChatMessage, type EncryptedChatMessage } from '../chat-encryption'
import type { Ed25519Keypair } from './identity'
import { hashArbitrationCommitment, hashArbitrationPolicy, type ArbitrationCommitmentV1, type ArbitrationPolicyV1 } from './arbitration-commitment'
import type { SignedOfferEnvelope } from './offer-envelope'

/** GET /v1/openp2p/trades/:id/commitment-terms */
export interface CommitmentTerms {
  trade: Omit<TradeCommitmentV2, 'paymentDestinationDigest'>
  feePolicy: FeePolicyV1
  arbitration: { commitment: Omit<ArbitrationCommitmentV1, 'commitmentDigest'>; policy: ArbitrationPolicyV1 }
  offerEnvelope: SignedOfferEnvelope
}

export interface CommitmentPairView {
  pairId: string; anchorRef: string; state: 'PROPOSED' | 'PARTIALLY_SIGNED' | 'COMMITTED' | 'WITHDRAWN' | 'EXPIRED'
  executable: boolean; reason: string | null; commitmentDigest: string; arbitrationCommitmentDigest: string
}

/** GET /v1/openp2p/trades/:id/commitment-pairs, newest first. */
export interface CommitmentPairListing extends CommitmentPairView {
  trade: TradeCommitmentV2; arbitration: ArbitrationCommitmentV1; policy: ArbitrationPolicyV1
  expiresAt: string; signed: { maker: boolean; taker: boolean }
}

export interface PreparedCommitmentPair {
  trade: TradeCommitmentV2; tradeDigest: string
  arbitration: ArbitrationCommitmentV1; arbitrationDigest: string
}

/**
 * Completes the node's terms into the two commitments and their digests. Throws when the terms do not hold together:
 * the fee policy or arbitration policy digest, the arbitration binding, or the payment instruction. The caller still
 * checks the Offer revision (`verifyOfferEnvelope`) and shows the terms for explicit confirmation before signing.
 */
export function prepareCommitmentPair(terms: CommitmentTerms, saltHex: string, instruction: PaymentInstruction): PreparedCommitmentPair {
  const t = terms.trade, a = terms.arbitration.commitment
  if (feePolicyDigest(terms.feePolicy) !== t.feePolicyDigest) throw new Error('commitment terms: the fee policy does not match its digest')
  if (hashArbitrationPolicy(terms.arbitration.policy) !== a.arbitrationPolicyDigest) throw new Error('commitment terms: the arbitration policy does not match its digest')
  const bound = a.anchorRef === t.anchorRef && a.makerPublicKey === t.makerPublicKey && a.takerPublicKey === t.takerPublicKey
    && a.rail === t.rail && a.proposedAt === t.proposedAt && a.expiresAt === t.expiresAt
  if (!bound) throw new Error('commitment terms: the arbitration commitment is not bound to the trade terms')
  if (instruction.method !== t.paymentMethod || !validatePaymentInstruction(instruction).ok) throw new Error('commitment terms: the payment instruction is invalid for this method')
  const trade: TradeCommitmentV2 = { ...t, paymentDestinationDigest: paymentDestinationDigestV1(saltHex, instruction) }
  const tradeDigest = hashTradeCommitment(trade)
  const arbitration: ArbitrationCommitmentV1 = { ...a, commitmentDigest: tradeDigest }
  return { trade, tradeDigest, arbitration, arbitrationDigest: hashArbitrationCommitment(arbitration) }
}

/** Ed25519 over a commitment digest (hex) with the participant's own 64-byte identity secret key (hex), locally. */
export function signCommitmentDigest(digestHex: string, secretKeyHex: string): string {
  return bytesToHex(nacl.sign.detached(hexToBytes(digestHex), hexToBytes(secretKeyHex)))
}

export const WITHDRAW_PROOF_DOMAIN_TAG = 'sails-commitment-pair-withdraw-v1'
/** The digest a party signs to withdraw a pair, bound to both of its digests (same as the node's). */
export const withdrawProofDigest = (commitmentDigest: string, arbitrationCommitmentDigest: string): string =>
  sha256Hex([WITHDRAW_PROOF_DOMAIN_TAG, commitmentDigest, arbitrationCommitmentDigest].join('\x1f'))

// --- payment-destination-v1: the seller's salt and instruction, sent to the buyer on the trade's encrypted chat ---
// The chat's shared key lets either party encrypt, so the message also carries the seller's own Ed25519 signature over
// the trade, the accepted revision and the destination digest. Nothing here is ever sent to the node in clear.

export const PAYMENT_DESTINATION_MESSAGE_TAG = 'sails-payment-destination-message-v1'
export type PaymentDestinationRefusal = 'UNREADABLE' | 'MALFORMED' | 'OTHER_TRADE' | 'OLD_REVISION' | 'NOT_FROM_SELLER'
export class PaymentDestinationRefused extends Error {
  constructor(readonly reason: PaymentDestinationRefusal) { super(`payment destination message refused: ${reason}`) }
}

type TradeTerms = Pick<TradeCommitmentV2, 'anchorRef' | 'offerEnvelopeDigest' | 'side' | 'makerPublicKey' | 'takerPublicKey' | 'paymentMethod'>
/** The Offer's side is the maker's: on a SELL Offer the maker sells. */
const sellerKey = (t: TradeTerms) => (t.side === 'SELL' ? t.makerPublicKey : t.takerPublicKey)
const buyerKey = (t: TradeTerms) => (t.side === 'SELL' ? t.takerPublicKey : t.makerPublicKey)
const messageDigest = (anchorRef: string, offerEnvelopeDigest: string, destinationDigest: string) =>
  sha256Hex([PAYMENT_DESTINATION_MESSAGE_TAG, anchorRef, offerEnvelopeDigest, destinationDigest].join('\x1f'))

/** Seller: encrypts the salt and instruction for the buyer, bound to this trade and its accepted revision. */
export function sealPaymentDestination(terms: { trade: TradeTerms }, saltHex: string, instruction: PaymentInstruction, seller: Ed25519Keypair): EncryptedChatMessage {
  const t = terms.trade
  if (bytesToHex(seller.publicKey) !== sellerKey(t)) throw new Error('payment destination: only the seller of this trade sends it')
  if (instruction.method !== t.paymentMethod || !validatePaymentInstruction(instruction).ok) throw new Error('payment destination: the instruction is invalid for this method')
  const signature = signCommitmentDigest(messageDigest(t.anchorRef, t.offerEnvelopeDigest, paymentDestinationDigestV1(saltHex, instruction)), bytesToHex(seller.secretKey))
  const message = { type: 'payment-destination-v1', anchorRef: t.anchorRef, offerEnvelopeDigest: t.offerEnvelopeDigest, salt: saltHex, instruction, signature }
  return encryptChatMessage(JSON.stringify(message), buyerKey(t), seller)
}

/**
 * Buyer: opens the seller's message and accepts it only for this trade, its accepted revision, and the seller's own key.
 * Throws `PaymentDestinationRefused`; the caller blocks progress and explains it. Then `prepareCommitmentPair` binds the
 * same salt and instruction into the V2 commitment.
 */
export function openPaymentDestination(terms: { trade: TradeTerms }, encrypted: EncryptedChatMessage, buyer: Ed25519Keypair): { salt: string; instruction: PaymentInstruction } {
  const t = terms.trade
  let m: any
  try { m = JSON.parse(decryptChatMessage(encrypted, sellerKey(t), buyer)) } catch { throw new PaymentDestinationRefused('UNREADABLE') }
  if (m?.type !== 'payment-destination-v1' || typeof m.signature !== 'string' || !validatePaymentInstruction(m.instruction).ok) throw new PaymentDestinationRefused('MALFORMED')
  let destination: string
  try { destination = paymentDestinationDigestV1(m.salt, m.instruction) } catch { throw new PaymentDestinationRefused('MALFORMED') }
  if (m.anchorRef !== t.anchorRef) throw new PaymentDestinationRefused('OTHER_TRADE')
  if (m.offerEnvelopeDigest !== t.offerEnvelopeDigest) throw new PaymentDestinationRefused('OLD_REVISION')
  if (!verifyDigestSignature(messageDigest(m.anchorRef, m.offerEnvelopeDigest, destination), m.signature, sellerKey(t))) throw new PaymentDestinationRefused('NOT_FROM_SELLER')
  return { salt: m.salt, instruction: m.instruction }
}

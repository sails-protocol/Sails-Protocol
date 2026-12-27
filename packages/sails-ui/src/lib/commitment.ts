/**
 * The E25/E26 commitment step before a MULTISIG escrow (docs/E25_COMMITMENT_PAIR_API.md). Pure: no network, no React.
 * The device signs ONLY the two commitment digests, with the session identity key, never a Bitcoin key or transaction
 * (CTO, 2026-12-07), and only on the rehearsal build. Every digest signed is rebuilt here from checked terms.
 */
import {
  openPaymentDestination, prepareCommitmentPair, signCommitmentDigest, decryptChatMessage, verifyOfferEnvelope,
  validatePaymentInstruction, verifyPaymentDestination, signOfferCapacity, PaymentDestinationRefused,
  type CommitmentPairListing, type CommitmentTerms, type Ed25519Keypair, type EncryptedChatMessage,
  type PaymentDestinationRefusal, type PaymentInstruction, type PreparedCommitmentPair,
} from '@satsails/p2p-trading-sdk'
import { releaseProfile } from './releaseProfile'
import { toDecimal8 } from './signedOffer'
import { t, type MessageKey } from '../i18n'

/** A stored code as the person reads it; CPF and CNPJ are already their own names. */
export const optionLabel = (code: string): string => (code === 'CPF' || code === 'CNPJ' || !OPTION_CODES.has(code) ? code : t(`commitment.option.${code}` as MessageKey))
const OPTION_CODES = new Set(['EMAIL', 'PHONE', 'EVP', 'CHECKING', 'SAVINGS', 'PAYMENT', 'SELLER_PAYS'])
/** "Field: value" lines of a payment instruction. */
export const destinationLines = (i: PaymentInstruction): { label: string; value: string }[] =>
  (DESTINATION_FIELDS[i.method] ?? []).map((f) => ({ label: t(`commitment.field.${f.key}` as MessageKey), value: f.options ? optionLabel(i.fields[f.key]) : i.fields[f.key] }))

export const canSignCommitment = (): boolean => !releaseProfile.signingHold && releaseProfile.network === 'regtest'

/** The fields of each method's payment instruction, in form order (the SDK validates them). */
export const DESTINATION_FIELDS: Record<string, readonly { key: string; options?: readonly string[] }[]> = {
  PIX: [{ key: 'keyType', options: ['CPF', 'CNPJ', 'EMAIL', 'PHONE', 'EVP'] }, { key: 'key' }],
  TED: [{ key: 'bankCode' }, { key: 'branch' }, { key: 'account' }, { key: 'accountType', options: ['CHECKING', 'SAVINGS', 'PAYMENT'] }, { key: 'holderTaxId' }],
  BANK_TRANSFER: [{ key: 'bankCode' }, { key: 'branch' }, { key: 'account' }, { key: 'accountType', options: ['CHECKING', 'SAVINGS', 'PAYMENT'] }, { key: 'holderTaxId' }],
  CRYPTO_DIRECT: [{ key: 'network' }, { key: 'address' }],
  LIGHTNING_DIRECT: [{ key: 'lightningAddress' }],
}

/** The one rule: a method the commitment can carry. Anything else is refused by the V3 pair, so Gen-2 never offers it. */
export const commitmentAcceptsMethod = (method: string): boolean => Object.prototype.hasOwnProperty.call(DESTINATION_FIELDS, method)

export const instructionOf = (method: string, fields: Record<string, string>): PaymentInstruction | null => {
  const instruction = { method, fields: Object.fromEntries((DESTINATION_FIELDS[method] ?? []).map((f) => [f.key, (fields[f.key] ?? '').trim()])) }
  return validatePaymentInstruction(instruction).ok ? instruction : null
}

const hex = (b: Uint8Array): string => Array.from(b, (x) => x.toString(16).padStart(2, '0')).join('')

export interface Party { role: 'maker' | 'taker'; seller: boolean }
export interface AgreedTrade { tradeIntentId?: string | null; asset: string; amount: string; buyerId: string; sellerId: string }

/**
 * Who this device is in the node's terms, or why the terms are refused: they must be about THIS trade, these two keys,
 * the build's network and the signed Offer revision they cite.
 */
export function checkTerms(
  terms: CommitmentTerms,
  ctx: { trade: AgreedTrade; userId: string; myKey: string; counterpartyKey: string; now?: Date },
): { ok: true; party: Party } | { ok: false; field: string } {
  const t = terms.trade
  const role = t.makerPublicKey === ctx.myKey ? 'maker' : t.takerPublicKey === ctx.myKey ? 'taker' : null
  if (!role) return { ok: false, field: 'myKey' }
  if ((role === 'maker' ? t.takerPublicKey : t.makerPublicKey) !== ctx.counterpartyKey) return { ok: false, field: 'counterpartyKey' }
  const seller = (t.side === 'SELL') === (role === 'maker')
  if (seller !== (ctx.userId === ctx.trade.sellerId)) return { ok: false, field: 'side' }
  if (t.anchorRef !== ctx.trade.tradeIntentId) return { ok: false, field: 'anchorRef' }
  if (t.network !== releaseProfile.network) return { ok: false, field: 'network' }
  if (t.asset !== ctx.trade.asset || t.amount !== toDecimal8(ctx.trade.amount)) return { ok: false, field: 'amount' }
  const offer = verifyOfferEnvelope(terms.offerEnvelope, { offerId: t.offerLogicalId, ownerPublicKey: t.makerPublicKey, now: ctx.now })
  if (!offer.valid || offer.contentDigest !== t.offerEnvelopeDigest) return { ok: false, field: 'offerEnvelope' }
  const o = offer.content
  if (o.asset !== t.asset || o.side !== t.side || o.priceUsd !== t.priceUsd || o.paymentMethod !== t.paymentMethod || o.revision !== t.offerRevision) {
    return { ok: false, field: 'offerTerms' }
  }
  return { ok: true, party: { role, seller } }
}

export interface SealedMessage { senderId: string | null; sealed?: string; createdAt: string }
export type Destination =
  | { kind: 'ok'; salt: string; instruction: PaymentInstruction }
  | { kind: 'refused'; reason: PaymentDestinationRefusal }
  | { kind: 'none' }

/**
 * The seller's latest payment destination on the trade chat. The buyer accepts it only through the SDK's checks; the
 * seller reads back its own message and keeps it only for this trade and revision.
 */
export function readDestination(terms: CommitmentTerms, messages: SealedMessage[], sellerId: string, me: Ed25519Keypair, party: Party): Destination {
  const last = messages.filter((m) => m.sealed && m.senderId === sellerId).sort((a, b) => a.createdAt.localeCompare(b.createdAt)).pop()
  if (!last?.sealed) return { kind: 'none' }
  try {
    const encrypted = JSON.parse(last.sealed) as EncryptedChatMessage
    if (!party.seller) return { kind: 'ok', ...openPaymentDestination(terms, encrypted, me) }
    const buyerKey = terms.trade.side === 'SELL' ? terms.trade.takerPublicKey : terms.trade.makerPublicKey
    const m = JSON.parse(decryptChatMessage(encrypted, buyerKey, me))
    // Another revision or trade: the seller simply sends again.
    if (m.anchorRef !== terms.trade.anchorRef || m.offerEnvelopeDigest !== terms.trade.offerEnvelopeDigest || !validatePaymentInstruction(m.instruction).ok) return { kind: 'none' }
    return { kind: 'ok', salt: m.salt, instruction: m.instruction }
  } catch (err) {
    return { kind: 'refused', reason: err instanceof PaymentDestinationRefused ? err.reason : 'UNREADABLE' }
  }
}

/** The pair the screen works on: a COMMITTED one wins; otherwise the newest still open and unexpired. */
export function livePair(pairs: CommitmentPairListing[], now = new Date()): CommitmentPairListing | null {
  return pairs.find((p) => p.state === 'COMMITTED')
    ?? pairs.find((p) => (p.state === 'PROPOSED' || p.state === 'PARTIALLY_SIGNED') && new Date(p.expiresAt) > now)
    ?? null
}

/**
 * The taker's proposal rebuilt on this device from the checked terms, the pair's own times and the payment destination
 * this device holds. null when its two digests are not exactly the pair's: nothing is signed then.
 */
export function rebuildPair(terms: CommitmentTerms, pair: CommitmentPairListing, salt: string, instruction: PaymentInstruction): PreparedCommitmentPair | null {
  const { proposedAt, expiresAt } = pair.trade
  const at = { ...terms, trade: { ...terms.trade, proposedAt, expiresAt }, arbitration: { ...terms.arbitration, commitment: { ...terms.arbitration.commitment, proposedAt, expiresAt } } }
  const mine = prepareCommitmentPair(at, salt, instruction)
  return mine.tradeDigest === pair.commitmentDigest && mine.arbitrationDigest === pair.arbitrationCommitmentDigest ? mine : null
}

/** Both signatures with the identity key. Same key + same digests = the same idempotency key, so a retry is safe. */
export function signPrepared(p: PreparedCommitmentPair, me: Ed25519Keypair) {
  const secret = hex(me.secretKey)
  return { tradeSignature: signCommitmentDigest(p.tradeDigest, secret), arbitrationSignature: signCommitmentDigest(p.arbitrationDigest, secret) }
}

export function proposalBody(p: PreparedCommitmentPair, me: Ed25519Keypair) {
  const s = signPrepared(p, me)
  return {
    idempotencyKey: `propose:${p.tradeDigest}`,
    trade: { commitment: p.trade, declaredDigest: p.tradeDigest, takerSignature: s.tradeSignature },
    arbitration: { commitment: p.arbitration, declaredDigest: p.arbitrationDigest, takerSignature: s.arbitrationSignature },
  }
}

/**
 * The owner's statement of how much the Offer holds, which a pair needs to be COMMITTED (V2): the signed maximum,
 * nothing the owner did not publish, bound to the accepted revision and its digest. Call only on terms that passed
 * checkTerms. capacityRevision only has to grow, so the clock in seconds serves.
 */
export function offerCapacity(terms: CommitmentTerms, owner: Ed25519Keypair, now = new Date()) {
  const o = terms.offerEnvelope
  return signOfferCapacity({
    ownerPublicKey: hex(owner.publicKey), logicalOfferId: o.logicalOfferId, asset: o.asset, capacityTotal: o.maxAmount,
    capacityRevision: Math.floor(now.getTime() / 1000), networkId: releaseProfile.network, issuedAt: now.toISOString(),
    offerEnvelopeDigest: terms.trade.offerEnvelopeDigest, offerRevision: terms.trade.offerRevision,
  }, owner.secretKey)
}

/** The node's refusals that the owner's declaration for this revision answers: none yet, or one for another revision. */
export const needsCapacity = (role: Party['role'], code: string): boolean =>
  role === 'maker' && (code === 'E25_OFFER_CAPACITY_NOT_CONFIGURED' || code === 'E25_OFFER_CAPACITY_UNBOUND')

/** What this device signed for one trade, kept so that later steps never take the node's word for it. */
export const signedKey = (anchorRef: string): string => `sails-e25-signed:${anchorRef}`
export interface SignedCommitment { digest: string; trade: PreparedCommitmentPair['trade'] }
export const rememberSigned = (p: PreparedCommitmentPair, storage: Pick<Storage, 'setItem'> = localStorage): void =>
  storage.setItem(signedKey(p.trade.anchorRef), JSON.stringify({ digest: p.tradeDigest, trade: p.trade }))
export function readSigned(anchorRef: string, storage: Pick<Storage, 'getItem'> = localStorage): SignedCommitment | null {
  try { return JSON.parse(storage.getItem(signedKey(anchorRef)) ?? 'null') } catch { return null }
}

/**
 * What is paid after the commitment: the destination on the chat that matches what THIS device signed, and only while
 * the node's COMMITTED pair is that same one. null: show no destination at all.
 */
export function committedDestination(pair: CommitmentPairListing | null, signed: SignedCommitment | null, messages: SealedMessage[], sellerId: string, me: Ed25519Keypair, counterpartyKey: string): PaymentInstruction | null {
  if (pair?.state !== 'COMMITTED' || !signed || signed.digest !== pair.commitmentDigest) return null
  for (const msg of messages) {
    if (!msg.sealed || msg.senderId !== sellerId) continue
    try {
      const m = JSON.parse(decryptChatMessage(JSON.parse(msg.sealed) as EncryptedChatMessage, counterpartyKey, me))
      if (verifyPaymentDestination(signed.trade, m.salt, m.instruction).ok) return m.instruction
    } catch { /* not readable: try the others */ }
  }
  return null
}

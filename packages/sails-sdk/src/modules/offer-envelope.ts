/**
 * The owner-signed OfferEnvelope (`sails-offer-envelope-v1`): signed on the client, the secret key never leaves it.
 * The canonical form is the server's (`src/modules/open-liquidity/offer-envelope.ts`); `tests/offerEnvelopeSdkParity.test.ts`
 * holds the two byte for byte equal.
 */
import nacl from 'tweetnacl'
import { sha256 } from '@noble/hashes/sha2.js'
import { bytesToHex, hexToBytes, utf8ToBytes } from '@noble/hashes/utils.js'
import type { AssetType, PaymentMethod, TradeSide } from '../types'

export interface OfferEnvelopeContent {
  /** The Offer id. */
  logicalOfferId: string
  ownerPublicKey: string
  asset: AssetType
  side: TradeSide
  /** Decimal strings with exactly 8 fraction digits. */
  priceUsd: string
  minAmount: string
  maxAmount: string
  paymentMethod: PaymentMethod
  revision: number
  /** `YYYY-MM-DDTHH:mm:ss.sssZ`; `expiresAt` at most 30 days ahead. */
  createdAt: string
  revisedAt: string
  expiresAt: string
  status: 'ACTIVE' | 'CANCELLED'
}

export interface SignedOfferEnvelope extends OfferEnvelopeContent {
  signature: string
}

export function canonicalizeOfferEnvelope(c: OfferEnvelopeContent): string {
  return [
    'sails-offer-envelope-v1', c.logicalOfferId, c.ownerPublicKey, c.asset, c.side, c.priceUsd, c.minAmount,
    c.maxAmount, c.paymentMethod, String(c.revision), c.createdAt, c.revisedAt, c.expiresAt, c.status,
  ].join('\x1f')
}

export function signOfferEnvelope(content: OfferEnvelopeContent, secretKey: Uint8Array): SignedOfferEnvelope {
  const digest = sha256(utf8ToBytes(canonicalizeOfferEnvelope(content)))
  return { ...content, signature: bytesToHex(nacl.sign.detached(digest, secretKey)) }
}

const ED25519_L = 2n ** 252n + 27742317777372353535851937790883648493n
const ED25519_P = 2n ** 255n - 19n
const le = (b: Uint8Array): bigint => b.reduceRight((n, x) => (n << 8n) | BigInt(x), 0n)

const DECIMAL = /^(0|[1-9]\d{0,15})\.\d{8}$/
const isInstant = (v: string): boolean => !Number.isNaN(Date.parse(v)) && new Date(v).toISOString() === v

export type OfferEnvelopeVerification = { valid: true; contentDigest: string; content: OfferEnvelopeContent } | { valid: false; reason: string }

/**
 * The taker's check before accepting an Offer: the envelope is the one of `expected.offerId`, signed by
 * `expected.ownerPublicKey`, untouched, ACTIVE and not expired. Same shape and encoding rules as the server's
 * verifyOfferEnvelope(). `contentDigest` is computed here; it is what a commitment binds, never the node's copy.
 * `content` holds only the signed fields: build anything that follows from it, never from other data of the response.
 * Known limit: `expected.ownerPublicKey` is only as trustworthy as its source, and today the node supplies it
 * (`offer.seller.publicKey`), so a node that replaces both the key and the envelope is not detected.
 */
export function verifyOfferEnvelope(
  envelope: SignedOfferEnvelope, expected: { offerId: string; ownerPublicKey: string; now?: Date },
): OfferEnvelopeVerification {
  const refuse = (reason: string): OfferEnvelopeVerification => ({ valid: false, reason })
  const e = envelope
  const texts = [e?.logicalOfferId, e?.ownerPublicKey, e?.asset, e?.side, e?.priceUsd, e?.minAmount, e?.maxAmount,
    e?.paymentMethod, e?.createdAt, e?.revisedAt, e?.expiresAt, e?.status]
  // A control character could move bytes across the field separator and keep the same signed bytes.
  // eslint-disable-next-line no-control-regex
  if (!texts.every((t) => typeof t === 'string' && t.length > 0 && !/[\x00-\x1f\x7f]/.test(t))) return refuse('malformed field')
  if (![e.priceUsd, e.minAmount, e.maxAmount].every((v) => DECIMAL.test(v) && v !== '0.00000000')) return refuse('malformed amount')
  if (![e.createdAt, e.revisedAt, e.expiresAt].every(isInstant)) return refuse('malformed timestamp')
  if (!Number.isInteger(e.revision) || e.revision < 0 || e.revision > 2147483647) return refuse('malformed revision')
  if (!/^[0-9a-f]{64}$/.test(e.ownerPublicKey) || !/^[0-9a-f]{128}$/.test(e.signature)) return refuse('malformed key or signature')
  if (e.logicalOfferId !== expected.offerId) return refuse('envelope is for another offer')
  if (e.ownerPublicKey !== expected.ownerPublicKey) return refuse('envelope is signed under another owner key')
  const signature = hexToBytes(e.signature)
  const publicKey = hexToBytes(e.ownerPublicKey)
  // tweetnacl accepts non-canonical encodings that the server refuses (RFC 8032 5.1.7).
  const y = (b: Uint8Array) => le(b) & ((1n << 255n) - 1n)
  if (le(signature.subarray(32)) >= ED25519_L || y(signature.subarray(0, 32)) >= ED25519_P || y(publicKey) >= ED25519_P) {
    return refuse('non-canonical signature or key encoding')
  }
  const digest = sha256(utf8ToBytes(canonicalizeOfferEnvelope(e)))
  if (!nacl.sign.detached.verify(digest, signature, publicKey)) return refuse('signature does not verify')
  if (e.status !== 'ACTIVE') return refuse('offer is not active')
  if (Date.parse(e.expiresAt) <= (expected.now ?? new Date()).getTime()) return refuse('envelope has expired')
  const content: OfferEnvelopeContent = {
    logicalOfferId: e.logicalOfferId, ownerPublicKey: e.ownerPublicKey, asset: e.asset, side: e.side, priceUsd: e.priceUsd,
    minAmount: e.minAmount, maxAmount: e.maxAmount, paymentMethod: e.paymentMethod, revision: e.revision,
    createdAt: e.createdAt, revisedAt: e.revisedAt, expiresAt: e.expiresAt, status: e.status,
  }
  return { valid: true, contentDigest: bytesToHex(digest), content }
}

/**
 * The owner's capacity declaration for a logical Offer (`sails-offer-capacity-v1`, same bytes as the node). A pair reaches
 * COMMITTED only against declared capacity. `networkId` must be the node's MULTISIG network (e.g. "regtest");
 * `capacityTotal` has exactly 8 decimals; `capacityRevision` strictly increases per Offer; `issuedAt` is ISO with ms.
 * V2 (`sails-offer-capacity-v2`, required by the commitment pair flow) adds `offerEnvelopeDigest` and `offerRevision` of the
 * Offer revision the pair accepts, and `capacityTotal` must be exactly that revision's `maxAmount`. Declare again on every
 * new revision.
 */
export const OFFER_CAPACITY_DOMAIN_TAG = 'sails-offer-capacity-v1'
export const OFFER_CAPACITY_V2_DOMAIN_TAG = 'sails-offer-capacity-v2'
export interface OfferCapacityDeclarationContent {
  ownerPublicKey: string; logicalOfferId: string; asset: string; capacityTotal: string
  capacityRevision: number; networkId: string; issuedAt: string
  /** V2: both or neither. The envelope's `contentDigest` (from verifyOfferEnvelope) and its `revision`. */
  offerEnvelopeDigest?: string; offerRevision?: number
}
export interface SignedOfferCapacityDeclaration extends OfferCapacityDeclarationContent { signature: string }

export function offerCapacityDigest(c: OfferCapacityDeclarationContent): string {
  const v1 = [c.ownerPublicKey, c.logicalOfferId, c.asset, c.capacityTotal, String(c.capacityRevision), c.networkId, c.issuedAt]
  const v2 = c.offerEnvelopeDigest !== undefined || c.offerRevision !== undefined
  const fields = v2 ? [OFFER_CAPACITY_V2_DOMAIN_TAG, ...v1, c.offerEnvelopeDigest, String(c.offerRevision)] : [OFFER_CAPACITY_DOMAIN_TAG, ...v1]
  return bytesToHex(sha256(utf8ToBytes(fields.join('\x1f'))))
}

/** Signs locally with the owner's own Ed25519 secret key; the key never leaves the device. */
export function signOfferCapacity(c: OfferCapacityDeclarationContent, secretKey: Uint8Array): SignedOfferCapacityDeclaration {
  return { ...c, signature: bytesToHex(nacl.sign.detached(hexToBytes(offerCapacityDigest(c)), secretKey)) }
}

/**
 * The owner-signed OfferEnvelope (`sails-offer-envelope-v1`): signed on the client, the secret key never leaves it.
 * The canonical form is the server's (`src/modules/open-liquidity/offer-envelope.ts`); `tests/offerEnvelopeSdkParity.test.ts`
 * holds the two byte for byte equal.
 */
import nacl from 'tweetnacl'
import { sha256 } from '@noble/hashes/sha2.js'
import { bytesToHex, utf8ToBytes } from '@noble/hashes/utils.js'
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

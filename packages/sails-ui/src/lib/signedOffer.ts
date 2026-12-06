/**
 * The owner-signed OfferEnvelope in the UI (#860, `sails-offer-envelope-v1`). Pure: no network, no React.
 * The owner signs on this device with the session key; the taker reads the signed terms and accepts only what verifies.
 * The terms shown on accept come from the SIGNED content, never from the ordinary offer view.
 */
import { signOfferEnvelope, verifyOfferEnvelope, type LatestOfferEnvelope, type OfferEnvelopeContent, type SignedOfferEnvelope } from '@satsails/p2p-trading-sdk'

/** The envelope's longest allowed life is 30 days; stay a day inside it so clock skew never refuses a publish. */
export const ENVELOPE_LIFETIME_MS = 29 * 24 * 60 * 60 * 1000

/** "1" / "1.5" / "1.50000000" -> "1.50000000" (exactly 8 fraction digits, string math only). Throws on anything else. */
export function toDecimal8(value: string): string {
  const m = /^(0|[1-9]\d{0,15})(?:\.(\d{1,8}))?$/.exec(value.trim())
  if (!m) throw new Error(`not a decimal with at most 8 fraction digits: ${value}`)
  return `${m[1]}.${(m[2] ?? '').padEnd(8, '0')}`
}

export interface PublishedOffer {
  id: string
  asset: OfferEnvelopeContent['asset']
  side: OfferEnvelopeContent['side']
  priceUsd: string
  minAmount: string
  maxAmount: string
  paymentMethod: OfferEnvelopeContent['paymentMethod']
}

/** First revision of an Offer just published. shortcut: revision 0 only, no renewal or cancel until a later lot. */
export function firstEnvelopeContent(offer: PublishedOffer, ownerPublicKey: string, now = new Date()): OfferEnvelopeContent {
  const at = now.toISOString()
  return {
    logicalOfferId: offer.id,
    ownerPublicKey,
    asset: offer.asset,
    side: offer.side,
    priceUsd: toDecimal8(offer.priceUsd),
    minAmount: toDecimal8(offer.minAmount),
    maxAmount: toDecimal8(offer.maxAmount),
    paymentMethod: offer.paymentMethod,
    revision: 0,
    createdAt: at,
    revisedAt: at,
    expiresAt: new Date(now.getTime() + ENVELOPE_LIFETIME_MS).toISOString(),
    status: 'ACTIVE',
  }
}

const hexOf = (b: Uint8Array): string => Array.from(b, (x) => x.toString(16).padStart(2, '0')).join('')

/** The owner's first signed version of a just-published Offer. The secret key stays in this call. */
export function signFirstEnvelope(offer: PublishedOffer, keypair: { publicKey: Uint8Array; secretKey: Uint8Array }, now = new Date()): SignedOfferEnvelope {
  return signOfferEnvelope(firstEnvelopeContent(offer, hexOf(keypair.publicKey), now), keypair.secretKey)
}

export type AcceptCheck =
  | { ok: true; envelopeId: string; terms: OfferEnvelopeContent }
  | { ok: false; kind: 'equivocated' | 'missing' | 'unavailable' | 'invalid' | 'error'; reason?: string }

/** What a failed read of the latest envelope means. 404 -> missing, 409 -> unavailable, anything else (offline, 500) -> error. */
export function readFailure(err: unknown): Extract<AcceptCheck, { ok: false }> {
  const status = (err as { statusCode?: number } | null)?.statusCode
  if (status === 404) return { ok: false, kind: 'missing' }
  if (status === 409) return { ok: false, kind: 'unavailable' }
  return { ok: false, kind: 'error' }
}

/** The screen's sentence for a block: an expired version and a failed check say so; every other block is one sentence. */
export function blockedKey(c: Extract<AcceptCheck, { ok: false }>): 'offer.signed.expired' | 'offer.signed.error' | 'offer.signed.blocked' {
  if (c.kind === 'error') return 'offer.signed.error'
  return c.reason === 'envelope has expired' ? 'offer.signed.expired' : 'offer.signed.blocked'
}

/** The taker's gate: the offer can be accepted only with a signed version that verifies for this offer and owner. */
export function checkAcceptable(latest: LatestOfferEnvelope, offer: { id: string; ownerPublicKey: string }, now = new Date()): AcceptCheck {
  if (latest.status === 'EQUIVOCATED') return { ok: false, kind: 'equivocated' }
  const verdict = verifyOfferEnvelope(latest.envelope, { offerId: offer.id, ownerPublicKey: offer.ownerPublicKey, now })
  if (!verdict.valid) return { ok: false, kind: 'invalid', reason: verdict.reason }
  return { ok: true, envelopeId: latest.envelopeId, terms: verdict.content }
}

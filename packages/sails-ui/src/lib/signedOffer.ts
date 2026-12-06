/**
 * The owner-signed OfferEnvelope in the UI (#860, `sails-offer-envelope-v1`). Pure: no network, no React.
 * The owner signs on this device with the session key; the taker reads the signed terms and accepts only what verifies.
 * The terms shown on accept come from the SIGNED content, never from the ordinary offer view.
 */
import { signOfferEnvelope, verifyOfferEnvelope, type LatestOfferEnvelope, type OfferEnvelopeContent, type SignedOfferEnvelope } from '@satsails/p2p-trading-sdk'

/** The envelope's longest allowed life is 30 days; stay a day inside it so clock skew never refuses a publish. */
export const ENVELOPE_LIFETIME_MS = 29 * 24 * 60 * 60 * 1000

/**
 * "1" / "1.5" / "1.50000000" -> "1.50000000" (exactly 8 fraction digits, string math only). The node serialises its
 * Decimal(24,8) values as they come, so very small or large ones can arrive in exponent form ("1e-8"): those are
 * shifted exactly, never through a float. Throws on anything that does not fit exactly.
 */
export function toDecimal8(value: string): string {
  const m = /^(\d+)(?:\.(\d+))?(?:e([+-]?\d+))?$/i.exec(value.trim())
  if (!m) throw new Error(`not a plain decimal: ${value}`)
  const exp = Number(m[3] ?? 0)
  if (!Number.isSafeInteger(exp) || Math.abs(exp) > 40) throw new Error(`exponent out of range: ${value}`)
  // Digits and where the point sits, then move the point by the exponent.
  const digits = m[1] + (m[2] ?? '')
  const point = m[1].length + exp
  const whole = point <= 0 ? '' : digits.slice(0, point).padEnd(point, '0')
  const frac = point <= 0 ? '0'.repeat(-point) + digits : digits.slice(Math.max(point, 0))
  const intPart = whole.replace(/^0+(?=\d)/, '') || '0'
  const fracPart = frac.replace(/0+$/, '')
  if (fracPart.length > 8 || intPart.length > 16) throw new Error(`does not fit 8 fraction digits and 16 integer digits: ${value}`)
  return `${intPart}.${fracPart.padEnd(8, '0')}`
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
  | { ok: false; kind: 'equivocated' | 'missing' | 'unavailable' | 'invalid' | 'expired' | 'error'; reason?: string }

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
  return c.kind === 'expired' ? 'offer.signed.expired' : 'offer.signed.blocked'
}

/** The taker's gate: the offer can be accepted only with a signed version that verifies for this offer and owner. */
export function checkAcceptable(latest: LatestOfferEnvelope, offer: { id: string; ownerPublicKey: string }, now = new Date()): AcceptCheck {
  if (latest.status === 'EQUIVOCATED') return { ok: false, kind: 'equivocated' }
  const verdict = verifyOfferEnvelope(latest.envelope, { offerId: offer.id, ownerPublicKey: offer.ownerPublicKey, now })
  // The SDK words expiry as 'envelope has expired'; the one place that reads it, pinned by a test against the real SDK.
  if (!verdict.valid) return { ok: false, kind: verdict.reason === 'envelope has expired' ? 'expired' : 'invalid', reason: verdict.reason }
  return { ok: true, envelopeId: latest.envelopeId, terms: verdict.content }
}

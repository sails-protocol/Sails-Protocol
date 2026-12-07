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

/** First revision of an Offer just published. A later revision (renewal) is `nextEnvelopeContent`; there is no cancel in this lot. */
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

/** The node echoes the offer back and that echo is what gets signed: refuse any term the owner did not type. */
export function assertPublishedAsTyped(published: PublishedOffer, typed: Omit<PublishedOffer, 'id'>): void {
  // An amount field may give ".5"; the node writes it back as "0.5".
  const amount = (v: string) => toDecimal8(v.startsWith('.') ? `0${v}` : v)
  const terms = (o: Omit<PublishedOffer, 'id'>) => [o.asset, o.side, o.paymentMethod, amount(o.priceUsd), amount(o.minAmount), amount(o.maxAmount)].join('|')
  if (terms(published) !== terms(typed)) throw new Error('The node answered with terms other than the ones published')
}

/** The owner's first signed version of a just-published Offer. The secret key stays in this call. */
export function signFirstEnvelope(offer: PublishedOffer, keypair: { publicKey: Uint8Array; secretKey: Uint8Array }, now = new Date()): SignedOfferEnvelope {
  return signOfferEnvelope(firstEnvelopeContent(offer, hexOf(keypair.publicKey), now), keypair.secretKey)
}

/** A renewal (CTO, 2026-12-06): the next revision of the SAME Offer, same createdAt, new life. Past deals stay on the old revision. */
export function nextEnvelopeContent(offer: PublishedOffer, ownerPublicKey: string, prev: { revision: number; createdAt: string }, now = new Date()): OfferEnvelopeContent {
  return { ...firstEnvelopeContent(offer, ownerPublicKey, now), revision: prev.revision + 1, createdAt: prev.createdAt }
}

export function signNextEnvelope(offer: PublishedOffer, keypair: { publicKey: Uint8Array; secretKey: Uint8Array }, prev: { revision: number; createdAt: string }, now = new Date()): SignedOfferEnvelope {
  return signOfferEnvelope(nextEnvelopeContent(offer, hexOf(keypair.publicKey), prev, now), keypair.secretKey)
}

/**
 * What the owner sees about the signed version of their own Offer.
 * pending: the node holds none (Assinatura pendente -> Reenviar assinatura). renew: it expired or the terms changed
 * (Republicar signs the next revision). blocked: equivocated/unavailable, nothing the screen can fix.
 */
export type OwnerEnvelope =
  | { kind: 'ok' }
  | { kind: 'pending' }
  | { kind: 'renew'; why: 'expired' | 'changed'; revision: number; createdAt: string; signed: SignedTerms }
  | { kind: 'blocked' }
  | { kind: 'error' }

/** The terms of the version the node holds now, shown next to the ones about to be signed. */
export interface SignedTerms { priceUsd: string; minAmount: string; maxAmount: string; paymentMethod: OfferEnvelopeContent['paymentMethod'] }

/** A failed read of the owner's own envelope: 404 -> pending, 409 -> blocked, anything else (offline, 500) -> error. */
export function ownerReadFailure(err: unknown): OwnerEnvelope {
  const status = (err as { statusCode?: number } | null)?.statusCode
  return status === 404 ? { kind: 'pending' } : status === 409 ? { kind: 'blocked' } : { kind: 'error' }
}

export function ownerEnvelope(latest: LatestOfferEnvelope, offer: PublishedOffer, ownerPublicKey: string, now = new Date()): OwnerEnvelope {
  if (latest.status === 'EQUIVOCATED') return { kind: 'blocked' }
  const { revision, createdAt, priceUsd, minAmount, maxAmount, paymentMethod } = latest.envelope
  const signed = { priceUsd, minAmount, maxAmount, paymentMethod }
  const verdict = verifyOfferEnvelope(latest.envelope, { offerId: offer.id, ownerPublicKey, now })
  if (!verdict.valid) return verdict.reason === 'envelope has expired' ? { kind: 'renew', why: 'expired', revision, createdAt, signed } : { kind: 'blocked' }
  const c = verdict.content
  if (c.status !== 'ACTIVE') return { kind: 'blocked' }
  const same = c.asset === offer.asset && c.side === offer.side && c.paymentMethod === offer.paymentMethod
    && c.priceUsd === toDecimal8(offer.priceUsd) && c.minAmount === toDecimal8(offer.minAmount) && c.maxAmount === toDecimal8(offer.maxAmount)
  return same ? { kind: 'ok' } : { kind: 'renew', why: 'changed', revision, createdAt, signed }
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

/**
 * After the node refused an accept: why, according to its latest signed version. A page left open can hold a version
 * that has since expired or been replaced. null: nothing to add, show the node's own error.
 */
export function afterRefusal(err: unknown, sentId: string, fresh: AcceptCheck): { signed: AcceptCheck; key: 'offer.signed.updated' | ReturnType<typeof blockedKey> } | null {
  // Only a definite refusal (4xx): after a timeout or 5xx the trade may exist, so nothing is reinterpreted.
  const status = (err as { statusCode?: number } | null)?.statusCode
  if (!status || status < 400 || status >= 500) return null
  if (fresh.ok) return fresh.envelopeId === sentId ? null : { signed: fresh, key: 'offer.signed.updated' }
  return fresh.kind === 'error' ? null : { signed: fresh, key: blockedKey(fresh) }
}

/** The taker's gate: the offer can be accepted only with a signed version that verifies for this offer and owner. */
export function checkAcceptable(latest: LatestOfferEnvelope, offer: { id: string; ownerPublicKey: string; asset: string; side: string }, now = new Date()): AcceptCheck {
  if (latest.status === 'EQUIVOCATED') return { ok: false, kind: 'equivocated' }
  const verdict = verifyOfferEnvelope(latest.envelope, { offerId: offer.id, ownerPublicKey: offer.ownerPublicKey, now })
  // The SDK words expiry as 'envelope has expired'; the one place that reads it, pinned by a test against the real SDK.
  if (!verdict.valid) return { ok: false, kind: verdict.reason === 'envelope has expired' ? 'expired' : 'invalid', reason: verdict.reason }
  // What is bought or sold, and in which asset, is on screen from the ordinary view: it must be what the owner signed.
  const { asset, side } = verdict.content
  if (asset !== offer.asset || side !== offer.side) return { ok: false, kind: 'invalid', reason: 'asset or side differs from the signed version' }
  return { ok: true, envelopeId: latest.envelopeId, terms: verdict.content }
}

import nacl from 'tweetnacl'
import { bytesToHex } from '@noble/hashes/utils.js'
import { signOfferEnvelope, type LatestOfferEnvelope } from '@satsails/p2p-trading-sdk'
import { afterRefusal, blockedKey, checkAcceptable, ENVELOPE_LIFETIME_MS, firstEnvelopeContent, nextEnvelopeContent, ownerEnvelope, ownerReadFailure, readFailure, assertPublishedAsTyped, signNextEnvelope, toDecimal8, type PublishedOffer } from '../src/lib/signedOffer'

const key = nacl.sign.keyPair()
const owner = bytesToHex(key.publicKey)
const NOW = new Date('2026-12-07T12:00:00.000Z')
const OFFER: PublishedOffer = { id: 'offer-1', asset: 'BTC', side: 'SELL', priceUsd: '65000', minAmount: '0.001', maxAmount: '0.5', paymentMethod: 'PIX' }

const resolved = (envelope = signOfferEnvelope(firstEnvelopeContent(OFFER, owner, NOW), key.secretKey)): LatestOfferEnvelope =>
  ({ status: 'RESOLVED', envelopeId: 'env-1', contentDigest: 'd', envelope })

describe("toDecimal8", () => {
  it("pads to exactly 8 fraction digits with string math", () => {
    expect(toDecimal8('1')).toBe('1.00000000')
    expect(toDecimal8('0.001')).toBe('0.00100000')
    expect(toDecimal8('65000.5')).toBe('65000.50000000')
  })
  it("reads the exponent form the node's Decimal(24,8) can send, exactly", () => {
    expect(toDecimal8('1e-8')).toBe('0.00000001')
    expect(toDecimal8('1e-7')).toBe('0.00000010')
    expect(toDecimal8('1.5e-5')).toBe('0.00001500')
    expect(toDecimal8('1.5e+3')).toBe('1500.00000000')
    expect(toDecimal8('6.5e4')).toBe('65000.00000000')
  })
  it("accepts trailing zeros beyond 8 digits, never rounds", () => {
    expect(toDecimal8('65000.5000000000')).toBe('65000.50000000')
    expect(() => toDecimal8('0.000000001')).toThrow()
    expect(() => toDecimal8('1e-9')).toThrow()
  })
  it("refuses signs, empty text, a bare point, a 17-digit integer part and wild exponents", () => {
    for (const bad of ['0.123456789', '-1', '', '1.', '.5', '12345678901234567', '1e99', 'abc']) expect(() => toDecimal8(bad)).toThrow()
  })
  it("an offer row shaped like the node's (Decimal strings) signs and verifies", () => {
    const row = { id: 'offer-1', asset: 'BTC', side: 'SELL', priceUsd: '65000', minAmount: '1e-7', maxAmount: '0.5', paymentMethod: 'PIX' } as const
    const env = signOfferEnvelope(firstEnvelopeContent(row, owner, NOW), key.secretKey)
    expect(checkAcceptable(resolved(env), { id: 'offer-1', ownerPublicKey: owner, asset: 'BTC', side: 'SELL' }, NOW)).toMatchObject({ ok: true })
  })
})

describe("firstEnvelopeContent", () => {
  it("is revision 0, ACTIVE, with the offer's own terms and a life inside the 30 days", () => {
    const c = firstEnvelopeContent(OFFER, owner, NOW)
    expect(c).toMatchObject({ logicalOfferId: 'offer-1', ownerPublicKey: owner, revision: 0, status: 'ACTIVE', priceUsd: '65000.00000000', minAmount: '0.00100000', maxAmount: '0.50000000' })
    expect(Date.parse(c.expiresAt) - NOW.getTime()).toBe(ENVELOPE_LIFETIME_MS)
    expect(ENVELOPE_LIFETIME_MS).toBeLessThan(30 * 24 * 60 * 60 * 1000)
  })
})

describe("checkAcceptable", () => {
  const offer = { id: 'offer-1', ownerPublicKey: owner, asset: 'BTC', side: 'SELL' }

  it("accepts a signed version that verifies and returns the SIGNED terms and the envelope id", () => {
    const r = checkAcceptable(resolved(), offer, NOW)
    expect(r).toMatchObject({ ok: true, envelopeId: 'env-1' })
    if (r.ok) expect(r.terms.priceUsd).toBe('65000.00000000')
  })

  it("blocks an equivocated Offer", () => {
    expect(checkAcceptable({ status: 'EQUIVOCATED', revision: 0 }, offer, NOW)).toEqual({ ok: false, kind: 'equivocated' })
  })

  it("blocks changed terms (signature no longer verifies)", () => {
    const e = resolved()
    if (e.status !== 'RESOLVED') throw new Error('setup')
    const r = checkAcceptable(resolved({ ...e.envelope, priceUsd: '1.00000000' }), offer, NOW)
    expect(r).toMatchObject({ ok: false, kind: 'invalid' })
  })

  it("blocks an envelope signed by another key than the offer owner's", () => {
    const other = nacl.sign.keyPair()
    const r = checkAcceptable(resolved(), { id: 'offer-1', ownerPublicKey: bytesToHex(other.publicKey), asset: 'BTC', side: 'SELL' }, NOW)
    expect(r).toMatchObject({ ok: false, kind: 'invalid' })
  })

  it("blocks an envelope of another offer", () => {
    expect(checkAcceptable(resolved(), { id: 'offer-2', ownerPublicKey: owner, asset: 'BTC', side: 'SELL' }, NOW)).toMatchObject({ ok: false, kind: 'invalid' })
  })

  it("blocks an expired envelope and a cancelled one", () => {
    const later = new Date(NOW.getTime() + ENVELOPE_LIFETIME_MS + 1000)
    expect(checkAcceptable(resolved(), offer, later)).toMatchObject({ ok: false, kind: 'expired' })
    const cancelled = signOfferEnvelope({ ...firstEnvelopeContent(OFFER, owner, NOW), status: 'CANCELLED' }, key.secretKey)
    expect(checkAcceptable(resolved(cancelled), offer, NOW)).toMatchObject({ ok: false, kind: 'invalid' })
  })
})

describe("readFailure", () => {
  it("404 is a missing envelope, 409 an unavailable one, anything else is a real error", () => {
    expect(readFailure({ statusCode: 404 })).toEqual({ ok: false, kind: 'missing' })
    expect(readFailure({ statusCode: 409 })).toEqual({ ok: false, kind: 'unavailable' })
    expect(readFailure({ statusCode: 500 })).toEqual({ ok: false, kind: 'error' })
    expect(readFailure(new Error('offline'))).toEqual({ ok: false, kind: 'error' })
  })

  it("every block maps to one sentence, and expiry and a failed check say so", () => {
    expect(blockedKey({ ok: false, kind: 'expired' })).toBe('offer.signed.expired')
    expect(blockedKey({ ok: false, kind: 'error' })).toBe('offer.signed.error')
    for (const kind of ['equivocated', 'missing', 'unavailable'] as const) expect(blockedKey({ ok: false, kind })).toBe('offer.signed.blocked')
    expect(blockedKey({ ok: false, kind: 'invalid', reason: 'signature does not verify' })).toBe('offer.signed.blocked')
  })
})

describe("the owner's view of the signed version (CTO 2026-12-06)", () => {
  const LATER = new Date(NOW.getTime() + ENVELOPE_LIFETIME_MS + 1000)

  it("ok while the signed terms are the offer's terms and the life has not run out", () => {
    expect(ownerEnvelope(resolved(), OFFER, owner, NOW)).toEqual({ kind: 'ok' })
  })

  it("an expired version asks to republish the NEXT revision, keeping createdAt", () => {
    const state = ownerEnvelope(resolved(), OFFER, owner, LATER)
    expect(state).toMatchObject({ kind: 'renew', why: 'expired', revision: 0, createdAt: NOW.toISOString() })
    const next = nextEnvelopeContent(OFFER, owner, { revision: 0, createdAt: NOW.toISOString() }, LATER)
    expect(next).toMatchObject({ revision: 1, createdAt: NOW.toISOString(), revisedAt: LATER.toISOString(), status: 'ACTIVE' })
    expect(Date.parse(next.expiresAt) - LATER.getTime()).toBe(ENVELOPE_LIFETIME_MS)
  })

  it("changed terms ask to republish too; a republished version verifies for the same offer and owner", () => {
    const changed = { ...OFFER, priceUsd: '66000' }
    // The screen shows the signed terms beside the ones about to be signed, so the owner signs only what they saw.
    expect(ownerEnvelope(resolved(), changed, owner, NOW)).toMatchObject({ kind: 'renew', why: 'changed', revision: 0, signed: { priceUsd: '65000.00000000', minAmount: '0.00100000', maxAmount: '0.50000000', paymentMethod: 'PIX' } })
    expect(ownerEnvelope(resolved(), OFFER, owner, LATER)).toMatchObject({ kind: 'renew', why: 'expired', signed: { priceUsd: '65000.00000000' } })
    const signed = signNextEnvelope(changed, key, { revision: 0, createdAt: NOW.toISOString() }, NOW)
    expect(ownerEnvelope(resolved(signed), changed, owner, NOW)).toEqual({ kind: 'ok' })
  })

  it("a missing version is pending, an equivocated or unavailable one is blocked, an outage is an error", () => {
    expect(ownerReadFailure({ statusCode: 404 })).toEqual({ kind: 'pending' })
    expect(ownerReadFailure({ statusCode: 409 })).toEqual({ kind: 'blocked' })
    expect(ownerReadFailure(new Error('offline'))).toEqual({ kind: 'error' })
    expect(ownerEnvelope({ status: 'EQUIVOCATED', revision: 0 } as unknown as LatestOfferEnvelope, OFFER, owner, NOW)).toEqual({ kind: 'blocked' })
  })
})

describe("afterRefusal (a page left open while the signed version changed)", () => {
  const refused = { statusCode: 400 }
  const ok = (envelopeId: string) => ({ ok: true as const, envelopeId, terms: firstEnvelopeContent(OFFER, owner, NOW) })

  it("says the version expired and blocks", () => {
    expect(afterRefusal(refused, 'e0', { ok: false, kind: 'expired' })).toEqual({ signed: { ok: false, kind: 'expired' }, key: 'offer.signed.expired' })
  })
  it("shows the new version when the owner republished", () => {
    expect(afterRefusal(refused, 'e0', ok('e1'))?.key).toBe('offer.signed.updated')
  })
  it("keeps the node's own error when the version is the same or cannot be read", () => {
    expect(afterRefusal(refused, 'e0', ok('e0'))).toBeNull()
    expect(afterRefusal(refused, 'e0', { ok: false, kind: 'error' })).toBeNull()
  })
  it("reinterprets nothing when the trade may exist (timeout or 5xx)", () => {
    expect(afterRefusal(new Error('timeout'), 'e0', ok('e1'))).toBeNull()
    expect(afterRefusal({ statusCode: 500 }, 'e0', ok('e1'))).toBeNull()
  })
})

describe("terms the owner did not choose", () => {
  it("accept an amount typed without the leading zero, which the node writes back with it", () => {
    const { id: _id, ...typed } = OFFER
    expect(() => assertPublishedAsTyped(OFFER, { ...typed, minAmount: ".001", maxAmount: ".5" })).not.toThrow()
  })
  it("are never signed after a publish: any changed term refuses", () => {
    const { id: _id, ...typed } = OFFER
    expect(() => assertPublishedAsTyped(OFFER, typed)).not.toThrow()
    for (const changed of [{ priceUsd: '1' }, { maxAmount: '9' }, { side: 'BUY' as const }, { paymentMethod: 'TED' as typeof OFFER.paymentMethod }]) expect(() => assertPublishedAsTyped({ ...OFFER, ...changed }, typed)).toThrow()
  })
  it("block the accept when the ordinary view shows another side or asset than the signed one", () => {
    const view = { id: 'offer-1', ownerPublicKey: owner, asset: 'BTC', side: 'SELL' }
    expect(checkAcceptable(resolved(), { ...view, side: 'BUY' }, NOW)).toMatchObject({ ok: false, kind: 'invalid' })
    expect(checkAcceptable(resolved(), { ...view, asset: 'USDT' }, NOW)).toMatchObject({ ok: false, kind: 'invalid' })
  })
})

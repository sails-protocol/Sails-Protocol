// The taker's check of a signed OfferEnvelope. Parity with the server's bytes: tests/offerEnvelopeSdkParity.test.ts.
import nacl from 'tweetnacl'
import { createHash } from 'crypto'
import * as sdk from '../src/modules/offer-envelope'

describe('verifyOfferEnvelope', () => {
  const kp = nacl.sign.keyPair.fromSeed(new Uint8Array(32).fill(7))
  const base: sdk.OfferEnvelopeContent = {
    logicalOfferId: '7f0c2f0e-0000-4000-8000-000000000001', ownerPublicKey: Buffer.from(kp.publicKey).toString('hex'),
    asset: 'BTC', side: 'SELL', priceUsd: '100000.00000000', minAmount: '0.00100000', maxAmount: '1.00000000',
    paymentMethod: 'PIX', revision: 0, createdAt: '2026-01-01T00:00:00.000Z', revisedAt: '2026-01-01T00:00:00.000Z',
    expiresAt: '2026-01-02T00:00:00.000Z', status: 'ACTIVE',
  }

  const signed = sdk.signOfferEnvelope(base, kp.secretKey)
  const expected = { offerId: base.logicalOfferId, ownerPublicKey: base.ownerPublicKey, now: new Date('2026-01-01T12:00:00.000Z') }
  const check = (e: sdk.SignedOfferEnvelope, x = expected) => sdk.verifyOfferEnvelope(e, x)

  it("accepts the owner's envelope and returns the digest and only the signed fields", () => {
    // Unsigned extra fields must not travel with the verified content.
    expect(check({ ...signed, unsigned: 'x' } as sdk.SignedOfferEnvelope)).toEqual({ valid: true, content: base, contentDigest: createHash('sha256').update(sdk.canonicalizeOfferEnvelope(base), 'utf8').digest('hex') })
  })

  it.each([
    ['asset', 'LN_BTC'], ['side', 'BUY'], ['priceUsd', '99999.00000000'], ['minAmount', '0.00200000'], ['maxAmount', '2.00000000'],
    ['paymentMethod', 'TED'], ['revision', 1], ['createdAt', '2025-12-31T00:00:00.000Z'],
    ['revisedAt', '2025-12-31T00:00:00.000Z'], ['expiresAt', '2026-01-03T00:00:00.000Z'],
  ])('refuses an altered %s', (field, value) => {
    expect(check({ ...signed, [field]: value } as sdk.SignedOfferEnvelope)).toEqual({ valid: false, reason: 'signature does not verify' })
  })

  it('refuses an envelope another key signed, even if self-consistent', () => {
    const other = nacl.sign.keyPair.fromSeed(new Uint8Array(32).fill(9))
    const forged = sdk.signOfferEnvelope({ ...base, ownerPublicKey: Buffer.from(other.publicKey).toString('hex') }, other.secretKey)
    expect(check(forged)).toEqual({ valid: false, reason: 'envelope is signed under another owner key' })
    // Claiming the owner's key over the other key's signature.
    expect(check({ ...forged, ownerPublicKey: base.ownerPublicKey })).toEqual({ valid: false, reason: 'signature does not verify' })
  })

  it('refuses the envelope of another offer, a cancelled one and an expired one', () => {
    expect(check(signed, { ...expected, offerId: 'another' }).valid).toBe(false)
    expect(check(sdk.signOfferEnvelope({ ...base, status: 'CANCELLED' }, kp.secretKey)).valid).toBe(false)
    expect(check(signed, { ...expected, now: new Date(base.expiresAt) }).valid).toBe(false)
  })

  it('refuses a field carrying the separator, and the S + L twin of a good signature', () => {
    const shifted = sdk.signOfferEnvelope({ ...base, logicalOfferId: 'a\x1fb' }, kp.secretKey)
    expect(check(shifted, { ...expected, offerId: 'a\x1fb' })).toEqual({ valid: false, reason: 'malformed field' })
    const bytes = Buffer.from(signed.signature, 'hex')
    const L = 2n ** 252n + 27742317777372353535851937790883648493n
    let s = BigInt('0x' + Buffer.from(bytes.subarray(32)).reverse().toString('hex')) + L
    for (let i = 32; i < 64; i++, s >>= 8n) bytes[i] = Number(s & 0xffn)
    const twin = { ...signed, signature: bytes.toString('hex') }
    expect(check(twin)).toEqual({ valid: false, reason: 'non-canonical signature or key encoding' })
  })
})

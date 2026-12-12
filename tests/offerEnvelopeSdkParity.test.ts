// The SDK signs what the server verifies: same canonical bytes, and a signature made by the SDK passes the server check.
import nacl from 'tweetnacl'
import * as server from '../src/modules/open-liquidity/offer-envelope'
import * as sdk from '../packages/sails-sdk/src/modules/offer-envelope'

describe('OfferEnvelope: SDK and server agree', () => {
  const kp = nacl.sign.keyPair.fromSeed(new Uint8Array(32).fill(7))
  const base: sdk.OfferEnvelopeContent = {
    logicalOfferId: '7f0c2f0e-0000-4000-8000-000000000001', ownerPublicKey: Buffer.from(kp.publicKey).toString('hex'),
    asset: 'BTC', side: 'SELL', priceUsd: '100000.00000000', minAmount: '0.00100000', maxAmount: '1.00000000',
    paymentMethod: 'PIX', revision: 0, createdAt: '2026-01-01T00:00:00.000Z', revisedAt: '2026-01-01T00:00:00.000Z',
    expiresAt: '2026-01-02T00:00:00.000Z', status: 'ACTIVE',
  }
  it.each([base, { ...base, side: 'BUY' as const, revision: 31, status: 'CANCELLED' as const, logicalOfferId: 'oferta-ç' }])(
    'same bytes, and the SDK signature verifies on the server (%#)', (content) => {
      expect(Buffer.from(sdk.canonicalizeOfferEnvelope(content), 'utf8')).toEqual(server.canonicalizeOfferEnvelope(content))
      expect(server.verifyOfferEnvelope(sdk.signOfferEnvelope(content, kp.secretKey))).toEqual({ valid: true })
    })
  // The commitment binds this digest: the server compares it with hashOfferEnvelope() (commitment-admission.ts).
  it("computes the same content digest as the server for a fixed vector", () => {
    const verdict = sdk.verifyOfferEnvelope(sdk.signOfferEnvelope(base, kp.secretKey), {
      offerId: base.logicalOfferId, ownerPublicKey: base.ownerPublicKey, now: new Date('2026-01-01T12:00:00.000Z'),
    })
    expect(verdict).toMatchObject({ valid: true, contentDigest: server.hashOfferEnvelope(base).toString('hex') })
  })
})

/**
 * TradeCommitmentV2 / PaymentDestinationDigestV1 (SDK) against the same V2 golden vectors the server test reads
 * (tests/tradeCommitmentV2.test.ts). This package never imports `src/`.
 */
import nacl from 'tweetnacl'
import { bytesToHex, hexToBytes } from '@noble/hashes/utils.js'
import {
  TRADE_COMMITMENT_DOMAIN_TAG, TRADE_COMMITMENT_V2_DOMAIN_TAG, canonicalizeTradeCommitment, checkCommitmentVersionPolicy, hashTradeCommitment,
  newPaymentDestinationSalt, paymentDestinationDigestV1, paymentDestinationPreimage, tradeCommitmentDomainTag, validatePaymentInstruction, validateTradeCommitmentFields,
  verifyPaymentDestination, type TradeCommitmentV1,
} from '../src/modules/trade-commitment'
import { evaluateCommitmentPair, hashArbitrationCommitment } from '../src/modules/arbitration-commitment'

const V2 = require('../../../conformance/vectors/sails-trade-commitment-v2.vectors.json')
const V1 = require('../../../conformance/vectors/sails-trade-commitment-v1.vectors.json')
const derive = (rail: string) => V1.railCapability[rail] ?? 'UNKNOWN'
const pd = V2.paymentDestination
const c2 = V2.tradeCommitmentV2.fields
const { commitmentVersion: _v, paymentDestinationDigest: _d, ...v1Fields } = c2
const sign = (digestHex: string, role: string) => bytesToHex(nacl.sign.detached(hexToBytes(digestHex), nacl.sign.keyPair.fromSeed(hexToBytes(V1.keys[role].seed)).secretKey))

function pairFrom(trade: TradeCommitmentV1, tag: string) {
  const base = V1.pairCases.find((p: any) => p.expect.state === 'COMMITTED').input
  const digest = hashTradeCommitment(trade)
  const arb = { ...base.arbitration.commitment, commitmentDigest: digest, commitmentDomainTag: tag }
  const arbDigest = hashArbitrationCommitment(arb)
  const stamp = (role: string, d: string) => ({ signature: sign(d, role), receivedAt: base.trade[role].receivedAt })
  return {
    trade: { ...base.trade, commitment: trade, declaredDigest: digest, enabledRails: new Set<string>(base.trade.enabledRails), maker: stamp('maker', digest), taker: stamp('taker', digest) },
    arbitration: { ...base.arbitration, commitment: arb, declaredDigest: arbDigest, maker: stamp('maker', arbDigest), taker: stamp('taker', arbDigest) },
    deriveCapability: derive,
  }
}

describe("TradeCommitmentV2 / PaymentDestinationDigestV1 (SDK) - golden vectors", () => {
  it("the payment destination preimage and digest reproduce byte for byte", () => {
    expect(bytesToHex(paymentDestinationPreimage(pd.saltHex, pd.instruction))).toBe(pd.preimageHex)
    expect(paymentDestinationDigestV1(pd.saltHex, pd.instruction)).toBe(pd.digest)
  })

  it.each(['saltFlipped', 'keyTypeChanged', 'shiftedBoundary'])("negative %s reproduces and differs from the golden digest", (k) => {
    const n = V2.negatives[k]
    expect(bytesToHex(paymentDestinationPreimage(n.saltHex, n.instruction))).toBe(n.preimageHex)
    expect(paymentDestinationDigestV1(n.saltHex, n.instruction)).toBe(n.digest)
    expect(n.digest).not.toBe(pd.digest)
  })

  it("the V2 canonical text and digest reproduce; V1 is unchanged", () => {
    expect(canonicalizeTradeCommitment(c2)).toBe(V2.tradeCommitmentV2.canonicalUtf8)
    expect(hashTradeCommitment(c2)).toBe(V2.tradeCommitmentV2.digest)
    expect(hashTradeCommitment(v1Fields)).toBe(V2.negatives.v1Digest)
    expect(hashTradeCommitment(V1.tradeCommitment.fields)).toBe(V1.tradeCommitment.digest)
    expect(V2.negatives.v2FieldsUnderV1Tag.digest).not.toBe(hashTradeCommitment(c2))
    expect(tradeCommitmentDomainTag(c2)).toBe(TRADE_COMMITMENT_V2_DOMAIN_TAG)
    expect(tradeCommitmentDomainTag(v1Fields)).toBe(TRADE_COMMITMENT_DOMAIN_TAG)
  })
})

describe("TradeCommitmentV2 (SDK) - versions and the buyer's checks", () => {
  it.each<[string, unknown]>([['the string "2"', '2'], ['1', 1], ['3', 3]])("commitmentVersion %s is refused as an unknown version", (_n, v) => {
    expect(validateTradeCommitmentFields({ ...c2, commitmentVersion: v } as any)).toEqual({ ok: false, code: 'E25_NONCANONICAL_FIELD', field: 'commitmentVersion' })
  })

  it("compatibility: a V2 field in a V1 object is refused, as a V1-only SDK refuses a V2 proposal (never signed while ignoring it)", () => {
    expect(validateTradeCommitmentFields({ ...v1Fields, paymentDestinationDigest: pd.digest } as any)).toEqual({ ok: false, code: 'E25_NONCANONICAL_FIELD', field: 'keys' })
  })

  it("the buyer refuses to sign a new V1 commitment with a remote destination; V2 passes", () => {
    expect(checkCommitmentVersionPolicy(v1Fields)).toEqual({ ok: false, code: 'E25_COMMITMENT_VERSION_REQUIRED', field: 'commitmentVersion' })
    expect(checkCommitmentVersionPolicy(c2)).toEqual({ ok: true })
    expect(checkCommitmentVersionPolicy({ ...v1Fields, paymentMethod: 'CASH' })).toEqual({ ok: true })
  })

  it("the buyer's check: only the committed (salt, instruction) verifies, and a refusal never carries them", () => {
    expect(verifyPaymentDestination(c2, pd.saltHex, pd.instruction)).toEqual({ ok: true })
    const altered = { method: 'PIX', fields: { keyType: 'EVP', key: '123e4567-e89b-42d3-a456-426614174001' } }
    for (const [salt, instruction] of [[V2.negatives.saltFlipped.saltHex, pd.instruction], [pd.saltHex, altered]]) {
      const r = verifyPaymentDestination(c2, salt, instruction)
      expect(r).toEqual({ ok: false, code: 'E25_PAYMENT_DESTINATION_MISMATCH' })
      for (const secret of [V2.negatives.saltFlipped.saltHex, pd.saltHex, pd.instruction.fields.key, altered.fields.key]) expect(JSON.stringify(r)).not.toContain(secret)
    }
    // The keyTypeChanged negative (EMAIL type, UUID key) fails the schema before any digest is computed.
    expect(verifyPaymentDestination(c2, pd.saltHex, V2.negatives.keyTypeChanged.instruction)).toEqual({ ok: false, code: 'E25_NONCANONICAL_FIELD', field: 'fields' })
    expect(verifyPaymentDestination(c2, pd.saltHex.toUpperCase(), pd.instruction)).toEqual({ ok: false, code: 'E25_NONCANONICAL_FIELD', field: 'salt' })
    expect(verifyPaymentDestination(v1Fields, pd.saltHex, pd.instruction)).toEqual({ ok: false, code: 'E25_COMMITMENT_VERSION_REQUIRED', field: 'commitmentVersion' })
    const other = { method: 'LIGHTNING_DIRECT', fields: { lightningAddress: 'seller@example.com' } }
    expect(verifyPaymentDestination({ ...c2, paymentDestinationDigest: paymentDestinationDigestV1(pd.saltHex, other) }, pd.saltHex, other)).toEqual({ ok: false, code: 'E25_PAYMENT_DESTINATION_MISMATCH' })
  })

  it("one destination, one form: CASH is refused in V2, a bech32 address only lowercase, an EVM address only lowercase hex", () => {
    expect(validateTradeCommitmentFields({ ...c2, paymentMethod: 'CASH' })).toEqual({ ok: false, code: 'E25_NONCANONICAL_FIELD', field: 'paymentMethod' })
    const addr = (address: string) => validatePaymentInstruction({ method: 'CRYPTO_DIRECT', fields: { network: 'bitcoin', address } })
    expect(addr('bc1qarxsrrr7xfkvy5l643lydnw9re59gtzzwf5mdq')).toEqual({ ok: true })
    expect(addr('BC1QARXSRRR7XFKVY5L643LYDNW9RE59GTZZWF5MDQ')).toEqual({ ok: false, field: 'fields' })
    expect(addr('0x52908400098527886E0F7030069857D2E4169EE7')).toEqual({ ok: false, field: 'fields' })
  })

  it("the seller's salt is 32 fresh bytes as 64 lowercase hex characters", () => {
    const a = newPaymentDestinationSalt()
    expect(a).toMatch(/^[0-9a-f]{64}$/)
    expect(newPaymentDestinationSalt()).not.toBe(a)
  })
})

describe("TradeCommitmentV2 (SDK) - arbitration tag chosen by the trade version", () => {
  it("a V2 pair with the V2 tag commits with the V2 digest", () => {
    expect(evaluateCommitmentPair(pairFrom(c2, TRADE_COMMITMENT_V2_DOMAIN_TAG))).toMatchObject({ ok: true, state: 'COMMITTED', commitmentDigest: V2.tradeCommitmentV2.digest })
  })

  it("the V1 tag on a V2 trade and the V2 tag on a V1 trade are both refused", () => {
    expect(evaluateCommitmentPair(pairFrom(c2, TRADE_COMMITMENT_DOMAIN_TAG))).toEqual({ ok: false, code: 'E26_COMMITMENT_BINDING_MISMATCH', field: 'commitmentDomainTag' })
    expect(evaluateCommitmentPair(pairFrom(V1.tradeCommitment.fields, TRADE_COMMITMENT_V2_DOMAIN_TAG))).toEqual({ ok: false, code: 'E26_COMMITMENT_BINDING_MISMATCH', field: 'commitmentDomainTag' })
  })
})

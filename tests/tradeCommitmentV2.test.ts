/**
 * TradeCommitmentV2 / PaymentDestinationDigestV1 (server) against the V2 golden vectors
 * (conformance/vectors/sails-trade-commitment-v2.vectors.json, spec docs/TRADE_COMMITMENT_V2.md). The SDK runs the same
 * vectors against its own implementation (packages/sails-sdk/tests/trade-commitment-v2.test.ts).
 */
import nacl from 'tweetnacl'
import {
  TRADE_COMMITMENT_DOMAIN_TAG, TRADE_COMMITMENT_V2_DOMAIN_TAG, canonicalizeTradeCommitment, checkCommitmentVersionPolicy, hashTradeCommitment,
  paymentDestinationDigestV1, paymentDestinationPreimage, tradeCommitmentDomainTag, validatePaymentInstruction, validateTradeCommitmentFields,
  verifyPaymentDestination, type TradeCommitmentV1,
} from '../src/modules/open-p2p/trade-commitment'
import { evaluateCommitmentPair, hashArbitrationCommitment } from '../src/modules/open-p2p/arbitration-commitment'

const V2 = require('../conformance/vectors/sails-trade-commitment-v2.vectors.json')
const V1 = require('../conformance/vectors/sails-trade-commitment-v1.vectors.json')
const derive = (rail: string) => V1.railCapability[rail] ?? 'UNKNOWN'
const pd = V2.paymentDestination
const c2 = V2.tradeCommitmentV2.fields
const { commitmentVersion: _v, paymentDestinationDigest: _d, ...v1Fields } = c2
const sk = (role: string) => nacl.sign.keyPair.fromSeed(Buffer.from(V1.keys[role].seed, 'hex')).secretKey
const sign = (digestHex: string, role: string) => Buffer.from(nacl.sign.detached(Buffer.from(digestHex, 'hex'), sk(role))).toString('hex')

/** The V1 COMMITTED pair vector rebuilt as V2 (or with another tag), every digest and signature recomputed. */
function pairFrom(trade: TradeCommitmentV1, tag: string) {
  const base = V1.pairCases.find((p: any) => p.expect.state === 'COMMITTED').input
  const digest = hashTradeCommitment(trade)
  const arb = { ...base.arbitration.commitment, commitmentDigest: digest, commitmentDomainTag: tag }
  const arbDigest = hashArbitrationCommitment(arb)
  const stamp = (role: string, d: string) => ({ signature: sign(d, role), receivedAt: base.trade[role].receivedAt })
  return {
    trade: { ...base.trade, commitment: trade, declaredDigest: digest, enabledRails: new Set(base.trade.enabledRails), maker: stamp('maker', digest), taker: stamp('taker', digest) },
    arbitration: { ...base.arbitration, commitment: arb, declaredDigest: arbDigest, maker: stamp('maker', arbDigest), taker: stamp('taker', arbDigest) },
    deriveCapability: derive,
  }
}

describe("TradeCommitmentV2 / PaymentDestinationDigestV1 (server) - golden vectors", () => {
  it("the payment destination preimage and digest reproduce byte for byte", () => {
    expect(paymentDestinationPreimage(pd.saltHex, pd.instruction).toString('hex')).toBe(pd.preimageHex)
    expect(paymentDestinationDigestV1(pd.saltHex, pd.instruction)).toBe(pd.digest)
  })

  it.each(['saltFlipped', 'keyTypeChanged', 'shiftedBoundary'])("negative %s: its own preimage and digest reproduce, and differ from the golden digest", (k) => {
    const n = V2.negatives[k]
    expect(paymentDestinationPreimage(n.saltHex, n.instruction).toString('hex')).toBe(n.preimageHex)
    expect(paymentDestinationDigestV1(n.saltHex, n.instruction)).toBe(n.digest)
    expect(n.digest).not.toBe(pd.digest)
  })

  it("the V2 canonical bytes and digest reproduce; V1 is unchanged by the V2 code", () => {
    expect(canonicalizeTradeCommitment(c2).toString('utf8')).toBe(V2.tradeCommitmentV2.canonicalUtf8)
    expect(hashTradeCommitment(c2)).toBe(V2.tradeCommitmentV2.digest)
    expect(hashTradeCommitment(v1Fields)).toBe(V2.negatives.v1Digest)
    expect(hashTradeCommitment(V1.tradeCommitment.fields)).toBe(V1.tradeCommitment.digest)
  })

  it("domain separation: the V2 field set under the V1 tag is not the V2 digest, and the tag follows the version", () => {
    expect(V2.negatives.v2FieldsUnderV1Tag.canonicalUtf8.startsWith(TRADE_COMMITMENT_DOMAIN_TAG + '\x1f')).toBe(true)
    expect(V2.negatives.v2FieldsUnderV1Tag.digest).not.toBe(hashTradeCommitment(c2))
    expect(V2.negatives.v1Digest).not.toBe(hashTradeCommitment(c2))
    expect(tradeCommitmentDomainTag(c2)).toBe(TRADE_COMMITMENT_V2_DOMAIN_TAG)
    expect(tradeCommitmentDomainTag(v1Fields)).toBe(TRADE_COMMITMENT_DOMAIN_TAG)
  })
})

describe("TradeCommitmentV2 (server) - version selection and strict encodings", () => {
  it("no version is V1, 2 is V2", () => {
    expect(validateTradeCommitmentFields(v1Fields)).toEqual({ ok: true })
    expect(validateTradeCommitmentFields(c2)).toEqual({ ok: true })
  })

  it.each<[string, unknown]>([['the string "2"', '2'], ['1', 1], ['3', 3], ['2.5', 2.5], ['null', null], ['undefined', undefined]])("commitmentVersion %s is refused", (_n, v) => {
    expect(validateTradeCommitmentFields({ ...c2, commitmentVersion: v } as any)).toEqual({ ok: false, code: 'E25_NONCANONICAL_FIELD', field: 'commitmentVersion' })
  })

  it("a V2 field in a V1 object is refused, never read (this is also what a V1-only SDK sees)", () => {
    expect(validateTradeCommitmentFields({ ...v1Fields, paymentDestinationDigest: pd.digest } as any)).toEqual({ ok: false, code: 'E25_NONCANONICAL_FIELD', field: 'keys' })
  })

  it("a V2 object without its digest is refused", () => {
    const { paymentDestinationDigest: _x, ...noDigest } = c2
    expect(validateTradeCommitmentFields(noDigest as any)).toEqual({ ok: false, code: 'E25_NONCANONICAL_FIELD', field: 'keys' })
  })

  it.each<[string, string]>([['uppercase', pd.digest.toUpperCase()], ['short', pd.digest.slice(2)], ['long', pd.digest + '00']])("a %s paymentDestinationDigest is refused, never normalized", (_n, d) => {
    expect(validateTradeCommitmentFields({ ...c2, paymentDestinationDigest: d })).toEqual({ ok: false, code: 'E25_NONCANONICAL_FIELD', field: 'paymentDestinationDigest' })
  })

  it.each(['CASH', 'OTHER'])("%s under V2 is refused until its schema is decided; V1 keeps it", (m) => {
    expect(validateTradeCommitmentFields({ ...c2, paymentMethod: m })).toEqual({ ok: false, code: 'E25_NONCANONICAL_FIELD', field: 'paymentMethod' })
    expect(validateTradeCommitmentFields({ ...v1Fields, paymentMethod: m })).toEqual({ ok: true })
  })
})

describe("TradeCommitmentV2 (server) - version policy (no downgrade)", () => {
  it.each(['PIX', 'TED', 'BANK_TRANSFER', 'CRYPTO_DIRECT', 'LIGHTNING_DIRECT'])("a new V1 commitment with %s is refused; V2 is accepted", (m) => {
    expect(checkCommitmentVersionPolicy({ ...v1Fields, paymentMethod: m })).toEqual({ ok: false, code: 'E25_COMMITMENT_VERSION_REQUIRED', field: 'commitmentVersion' })
    expect(checkCommitmentVersionPolicy({ ...c2, paymentMethod: m })).toEqual({ ok: true })
  })

  it.each(['CASH', 'OTHER'])("a V1 commitment with %s (no remote destination) passes the policy", (m) => {
    expect(checkCommitmentVersionPolicy({ ...v1Fields, paymentMethod: m })).toEqual({ ok: true })
  })
})

describe("TradeCommitmentV2 (server) - arbitration tag chosen by the trade version", () => {
  it("a V2 pair with the V2 tag commits with the V2 digest", () => {
    expect(evaluateCommitmentPair(pairFrom(c2, TRADE_COMMITMENT_V2_DOMAIN_TAG))).toMatchObject({ ok: true, state: 'COMMITTED', commitmentDigest: V2.tradeCommitmentV2.digest })
  })

  it("the V1 tag on a V2 trade is refused", () => {
    expect(evaluateCommitmentPair(pairFrom(c2, TRADE_COMMITMENT_DOMAIN_TAG))).toEqual({ ok: false, code: 'E26_COMMITMENT_BINDING_MISMATCH', field: 'commitmentDomainTag' })
  })

  it("the V2 tag on a V1 trade is refused", () => {
    expect(evaluateCommitmentPair(pairFrom(V1.tradeCommitment.fields, TRADE_COMMITMENT_V2_DOMAIN_TAG))).toEqual({ ok: false, code: 'E26_COMMITMENT_BINDING_MISMATCH', field: 'commitmentDomainTag' })
  })

  it("a V1 trade signature never verifies a V2 trade (cross-version replay)", () => {
    const p = pairFrom(c2, TRADE_COMMITMENT_V2_DOMAIN_TAG)
    p.trade.maker = { ...p.trade.maker, signature: sign(V2.negatives.v1Digest, 'maker') }
    expect(evaluateCommitmentPair(p)).toEqual({ ok: false, code: 'E25_SIGNATURE_INVALID', field: 'maker' })
  })
})

describe("PaymentDestinationDigestV1 (server) - verification of a submitted (salt, instruction)", () => {
  it("the committed pair verifies", () => {
    expect(verifyPaymentDestination(c2, pd.saltHex, pd.instruction)).toEqual({ ok: true })
  })

  it("a wrong salt is refused with the stable code", () => {
    expect(verifyPaymentDestination(c2, V2.negatives.saltFlipped.saltHex, pd.instruction)).toEqual({ ok: false, code: 'E25_PAYMENT_DESTINATION_MISMATCH' })
  })

  it("an altered instruction in a valid form is refused with the stable code", () => {
    const altered = { method: 'PIX', fields: { keyType: 'EVP', key: '123e4567-e89b-42d3-a456-426614174001' } }
    expect(verifyPaymentDestination(c2, pd.saltHex, altered)).toEqual({ ok: false, code: 'E25_PAYMENT_DESTINATION_MISMATCH' })
  })

  it("the keyTypeChanged negative (EMAIL type with a UUID key) fails the schema before any digest is computed", () => {
    expect(verifyPaymentDestination(c2, pd.saltHex, V2.negatives.keyTypeChanged.instruction)).toEqual({ ok: false, code: 'E25_NONCANONICAL_FIELD', field: 'fields' })
  })

  it("another pair's digest is refused", () => {
    expect(verifyPaymentDestination({ ...c2, paymentDestinationDigest: V2.negatives.saltFlipped.digest }, pd.saltHex, pd.instruction)).toEqual({ ok: false, code: 'E25_PAYMENT_DESTINATION_MISMATCH' })
  })

  it("an instruction for another method than the commitment's is refused", () => {
    const i = { method: 'LIGHTNING_DIRECT', fields: { lightningAddress: 'seller@example.com' } }
    expect(verifyPaymentDestination({ ...c2, paymentDestinationDigest: paymentDestinationDigestV1(pd.saltHex, i) }, pd.saltHex, i)).toEqual({ ok: false, code: 'E25_PAYMENT_DESTINATION_MISMATCH' })
  })

  it("a V1 commitment has no destination to verify", () => {
    expect(verifyPaymentDestination(v1Fields, pd.saltHex, pd.instruction)).toEqual({ ok: false, code: 'E25_COMMITMENT_VERSION_REQUIRED', field: 'commitmentVersion' })
  })

  it.each<[string, unknown]>([['uppercase', pd.saltHex.toUpperCase()], ['short', pd.saltHex.slice(2)], ['a number', 1]])("a %s salt is refused, never normalized", (_n, s) => {
    expect(verifyPaymentDestination(c2, s, pd.instruction)).toEqual({ ok: false, code: 'E25_NONCANONICAL_FIELD', field: 'salt' })
  })

  it("a refusal never carries the salt or the instruction", () => {
    const n = V2.negatives.keyTypeChanged
    for (const r of [verifyPaymentDestination(c2, n.saltHex, n.instruction), verifyPaymentDestination(c2, pd.saltHex.toUpperCase(), pd.instruction), verifyPaymentDestination(c2, pd.saltHex, { ...pd.instruction, extra: 1 })]) {
      const text = JSON.stringify(r)
      for (const secret of [pd.saltHex, pd.saltHex.toUpperCase(), pd.instruction.fields.key, n.saltHex]) expect(text).not.toContain(secret)
    }
  })
})

describe("PaymentDestinationDigestV1 (server) - instruction schemas", () => {
  const ok = (method: string, fields: Record<string, string>) => expect(validatePaymentInstruction({ method, fields })).toEqual({ ok: true })
  const no = (method: string, fields: Record<string, unknown>, field = 'fields') => expect(validatePaymentInstruction({ method, fields })).toEqual({ ok: false, field })

  it("PIX accepts each key type only in its canonical form", () => {
    ok('PIX', { keyType: 'CPF', key: '12345678901' })
    ok('PIX', { keyType: 'CNPJ', key: '12345678000199' })
    ok('PIX', { keyType: 'EMAIL', key: 'seller@example.com' })
    ok('PIX', { keyType: 'PHONE', key: '+5511999998888' })
    ok('PIX', { keyType: 'EVP', key: pd.instruction.fields.key })
    no('PIX', { keyType: 'CPF', key: '123.456.789-01' })
    no('PIX', { keyType: 'EMAIL', key: 'Seller@example.com' })
    no('PIX', { keyType: 'PHONE', key: '11999998888' })
    no('PIX', { keyType: 'EVP', key: pd.instruction.fields.key.toUpperCase() })
    no('PIX', { keyType: 'RANDOM', key: 'x' })
    no('PIX', { keyType: 'toString', key: 'x' })
  })

  it("TED and BANK_TRANSFER take digits only and a fixed account type", () => {
    const f = { bankCode: '001', branch: '1234', account: '123456', accountType: 'CHECKING', holderTaxId: '12345678901' }
    ok('TED', f)
    ok('BANK_TRANSFER', { ...f, accountType: 'PAYMENT' })
    no('TED', { ...f, account: '12345-6' })
    no('TED', { ...f, accountType: 'checking' })
  })

  it("CRYPTO_DIRECT takes one canonical address form; LIGHTNING_DIRECT a lowercase address", () => {
    ok('CRYPTO_DIRECT', { network: 'bitcoin', address: 'bc1qar0srrr7xfkvy5l643lydnw9re59gtzzwf5mdq' })
    ok('CRYPTO_DIRECT', { network: 'ethereum', address: '0x52908400098527886e0f7030069857d2e4169ee7' })
    no('CRYPTO_DIRECT', { network: 'ethereum', address: '0x52908400098527886E0F7030069857D2E4169EE7' })
    // An uppercase bech32 with no 0 would otherwise pass the base58 shape: one destination must have one digest.
    ok('CRYPTO_DIRECT', { network: 'bitcoin', address: 'bc1qarxsrrr7xfkvy5l643lydnw9re59gtzzwf5mdq' })
    no('CRYPTO_DIRECT', { network: 'bitcoin', address: 'BC1QARXSRRR7XFKVY5L643LYDNW9RE59GTZZWF5MDQ' })
    ok('CRYPTO_DIRECT', { network: 'bitcoin', address: '1BoatSLRHtKNngkdXEeobR76b53LETtpyT' })
    ok('LIGHTNING_DIRECT', { lightningAddress: 'seller@example.com' })
    no('LIGHTNING_DIRECT', { lightningAddress: 'Seller@Example.com' })
  })

  it("a missing, extra or non-string field, an unknown method, CASH and OTHER are refused", () => {
    no('PIX', { keyType: 'EVP' })
    no('PIX', { keyType: 'EVP', key: pd.instruction.fields.key, holderName: 'x' })
    no('PIX', { keyType: 'EVP', key: 1 })
    no('CASH', {}, 'method')
    no('OTHER', {}, 'method')
    no('__proto__', {}, 'method')
    expect(validatePaymentInstruction({ ...pd.instruction, extra: 1 })).toEqual({ ok: false, field: 'instruction' })
    expect(validatePaymentInstruction(null)).toEqual({ ok: false, field: 'instruction' })
  })
})

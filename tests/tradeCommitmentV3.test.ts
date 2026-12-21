/**
 * TradeCommitmentV3 (server) against the V3 golden vectors (conformance/vectors/sails-trade-commitment-v3.vectors.json,
 * spec docs/TRADE_COMMITMENT_V3.md): the payment window both parties sign. The SDK runs the same vectors against its own
 * implementation (packages/sails-sdk/tests/trade-commitment-v3.test.ts). The V2 vectors stay untouched and pass as before.
 */
import nacl from 'tweetnacl'
import {
  TRADE_COMMITMENT_V2_DOMAIN_TAG, TRADE_COMMITMENT_V3_DOMAIN_TAG, canonicalizeTradeCommitment, checkCommitmentVersionPolicy, evaluateTradeCommitment,
  hashTradeCommitment, isTradeCommitmentV2, isTradeCommitmentV3, tradeCommitmentDomainTag, validateTradeCommitmentFields, verifyPaymentDestination,
  type TradeCommitmentV1,
} from '../src/modules/open-p2p/trade-commitment'
import { evaluateCommitmentPair, hashArbitrationCommitment } from '../src/modules/open-p2p/arbitration-commitment'

const V3 = require('../conformance/vectors/sails-trade-commitment-v3.vectors.json')
const V2 = require('../conformance/vectors/sails-trade-commitment-v2.vectors.json')
const V1 = require('../conformance/vectors/sails-trade-commitment-v1.vectors.json')
const c3 = V3.tradeCommitmentV3.fields
const c2 = V2.tradeCommitmentV2.fields
const sk = (role: string) => nacl.sign.keyPair.fromSeed(Buffer.from(V1.keys[role].seed, 'hex')).secretKey
const sign = (digestHex: string, role: string) => Buffer.from(nacl.sign.detached(Buffer.from(digestHex, 'hex'), sk(role))).toString('hex')

function pairFrom(trade: TradeCommitmentV1, tag: string) {
  const base = V1.pairCases.find((p: any) => p.expect.state === 'COMMITTED').input
  const digest = hashTradeCommitment(trade)
  const arb = { ...base.arbitration.commitment, commitmentDigest: digest, commitmentDomainTag: tag }
  const arbDigest = hashArbitrationCommitment(arb)
  const stamp = (role: string, d: string) => ({ signature: sign(d, role), receivedAt: base.trade[role].receivedAt })
  return {
    trade: { ...base.trade, commitment: trade, declaredDigest: digest, enabledRails: new Set(base.trade.enabledRails), maker: stamp('maker', digest), taker: stamp('taker', digest) },
    arbitration: { ...base.arbitration, commitment: arb, declaredDigest: arbDigest, maker: stamp('maker', arbDigest), taker: stamp('taker', arbDigest) },
    deriveCapability: (rail: string) => V1.railCapability[rail] ?? 'UNKNOWN',
  }
}
// The V1 COMMITTED pair case's own rail, so the pair checks are about the version and tag only.
const c3OnBaseRail = () => ({ ...c3, rail: V1.pairCases.find((p: any) => p.expect.state === 'COMMITTED').input.trade.commitment.rail })

describe("TradeCommitmentV3 (server) - golden vectors", () => {
  it("the V3 canonical text and digest reproduce byte for byte", () => {
    expect(validateTradeCommitmentFields(c3)).toEqual({ ok: true })
    expect(canonicalizeTradeCommitment(c3).toString('utf8')).toBe(V3.tradeCommitmentV3.canonicalUtf8)
    expect(hashTradeCommitment(c3)).toBe(V3.tradeCommitmentV3.digest)
    expect(tradeCommitmentDomainTag(c3)).toBe(TRADE_COMMITMENT_V3_DOMAIN_TAG)
  })

  it("the V2 vector is intact: same canonical bytes, same digest, same tag", () => {
    expect(validateTradeCommitmentFields(c2)).toEqual({ ok: true })
    expect(canonicalizeTradeCommitment(c2).toString('utf8')).toBe(V2.tradeCommitmentV2.canonicalUtf8)
    expect(hashTradeCommitment(c2)).toBe(V2.tradeCommitmentV2.digest)
    expect(tradeCommitmentDomainTag(c2)).toBe(TRADE_COMMITMENT_V2_DOMAIN_TAG)
    expect(isTradeCommitmentV3(c2)).toBe(false)
  })

  it("the window is signed: another window is another digest; the same fields under the V2 tag, or without the window, are not the V3 digest", () => {
    expect(hashTradeCommitment({ ...c3, paymentWindowMinutes: 31 })).toBe(V3.negatives.windowChanged.digest)
    expect(V3.negatives.windowChanged.digest).not.toBe(V3.tradeCommitmentV3.digest)
    expect(V3.negatives.v3FieldsUnderV2Tag.digest).not.toBe(V3.tradeCommitmentV3.digest)
    expect(V3.negatives.v3WithoutWindowField.digest).not.toBe(V3.tradeCommitmentV3.digest)
  })
})

describe("TradeCommitmentV3 (server) - strict window and keys", () => {
  it.each(V3.negatives.acceptedWindows as number[])("window %s is accepted", (w) => {
    expect(validateTradeCommitmentFields({ ...c3, paymentWindowMinutes: w })).toEqual({ ok: true })
  })

  it.each((V3.negatives.refusedWindows as Array<{ paymentWindowMinutes: unknown }>).map((r) => [JSON.stringify(r.paymentWindowMinutes), r.paymentWindowMinutes]))("window %s is refused, never normalized", (_n, w) => {
    expect(validateTradeCommitmentFields({ ...c3, paymentWindowMinutes: w } as any)).toEqual({ ok: false, code: 'E25_NONCANONICAL_FIELD', field: 'paymentWindowMinutes' })
  })

  it("a V3 object without its window, or a V2 object carrying one, is refused by its keys", () => {
    const { paymentWindowMinutes: _w, ...noWindow } = c3
    expect(validateTradeCommitmentFields(noWindow as any)).toEqual({ ok: false, code: 'E25_NONCANONICAL_FIELD', field: 'keys' })
    expect(validateTradeCommitmentFields({ ...c2, paymentWindowMinutes: 30 } as any)).toEqual({ ok: false, code: 'E25_NONCANONICAL_FIELD', field: 'keys' })
  })

  it("V3 still carries the destination digest: isTradeCommitmentV2 is true and the destination verifies as in V2", () => {
    expect(isTradeCommitmentV2(c3)).toBe(true)
    const pd = V2.paymentDestination
    expect(verifyPaymentDestination(c3, pd.saltHex, pd.instruction)).toEqual({ ok: true })
  })
})

describe("TradeCommitmentV3 (server) - version policy and tag", () => {
  it("a new commitment on the window rail must be V3: V2 and V1 there are refused, never accepted without a window", () => {
    const { commitmentVersion: _v, paymentDestinationDigest: _d, ...v1Fields } = c2
    expect(checkCommitmentVersionPolicy(c3)).toEqual({ ok: true })
    expect(checkCommitmentVersionPolicy({ ...c2, rail: 'MULTISIG_TAPROOT' })).toEqual({ ok: false, code: 'E25_COMMITMENT_VERSION_REQUIRED', field: 'commitmentVersion' })
    expect(checkCommitmentVersionPolicy({ ...v1Fields, rail: 'MULTISIG_TAPROOT', paymentMethod: 'CASH' })).toEqual({ ok: false, code: 'E25_COMMITMENT_VERSION_REQUIRED', field: 'commitmentVersion' })
  })

  it("V2 on the other rails passes the policy as before", () => {
    expect(checkCommitmentVersionPolicy(c2)).toEqual({ ok: true })
  })

  it("a V3 pair commits with the V3 tag; the V2 tag on a V3 trade (and the V3 tag on a V2 trade) is refused", () => {
    const t = c3OnBaseRail()
    expect(evaluateCommitmentPair(pairFrom(t, TRADE_COMMITMENT_V3_DOMAIN_TAG))).toMatchObject({ ok: true, state: 'COMMITTED', commitmentDigest: hashTradeCommitment(t) })
    expect(evaluateCommitmentPair(pairFrom(t, TRADE_COMMITMENT_V2_DOMAIN_TAG))).toEqual({ ok: false, code: 'E26_COMMITMENT_BINDING_MISMATCH', field: 'commitmentDomainTag' })
    expect(evaluateCommitmentPair(pairFrom(c2, TRADE_COMMITMENT_V3_DOMAIN_TAG))).toEqual({ ok: false, code: 'E26_COMMITMENT_BINDING_MISMATCH', field: 'commitmentDomainTag' })
  })

  it("the window cannot change after signing: a signature over 30 does not verify the same terms with 60 (digest mismatch, then signature)", () => {
    const t = c3OnBaseRail()
    const p = pairFrom(t, TRADE_COMMITMENT_V3_DOMAIN_TAG)
    const changed = { ...t, paymentWindowMinutes: 60 }
    expect(evaluateTradeCommitment({ ...p.trade, commitment: changed })).toEqual({ ok: false, code: 'E25_DIGEST_MISMATCH' })
    expect(evaluateTradeCommitment({ ...p.trade, commitment: changed, declaredDigest: hashTradeCommitment(changed) })).toEqual({ ok: false, code: 'E25_SIGNATURE_INVALID', field: 'maker' })
  })
})

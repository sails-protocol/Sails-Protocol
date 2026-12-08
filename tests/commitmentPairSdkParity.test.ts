/**
 * E25/E26: the SDK completes the node's commitment terms into exactly the digests the node verifies, and refuses terms
 * that do not hold together (docs/E25_COMMITMENT_PAIR_API.md).
 */
import nacl from 'tweetnacl'
import { prepareCommitmentPair, signCommitmentDigest, withdrawProofDigest } from '../packages/sails-sdk/src/modules/commitment-pair'
import { hashTradeCommitment, feePolicyDigest, verifyDigestSignature, TRADE_COMMITMENT_V2_DOMAIN_TAG, paymentDestinationDigestV1 } from '../src/modules/open-p2p/trade-commitment'
import { hashArbitrationCommitment, hashArbitrationPolicy, evaluateCommitmentPair } from '../src/modules/open-p2p/arbitration-commitment'
import { withdrawProofDigest as nodeWithdrawDigest } from '../src/modules/open-p2p/commitment-pair.service'
import { ARBITRATION_POLICIES } from '../src/modules/open-p2p/commitment-terms'
import { sealPaymentDestination, openPaymentDestination } from '../packages/sails-sdk/src/modules/commitment-pair'
import { encryptChatMessage } from '../packages/sails-sdk/src/chat-encryption'
import { verifyPaymentDestination } from '../packages/sails-sdk/src/modules/trade-commitment'
import { signOfferCapacity } from '../packages/sails-sdk/src/modules/offer-envelope'
import { verifyOfferCapacity } from '../src/modules/open-liquidity/offer-capacity-declaration'

const hex = (b: Uint8Array) => Buffer.from(b).toString('hex')
const maker = nacl.sign.keyPair.fromSeed(new Uint8Array(32).fill(7)), taker = nacl.sign.keyPair.fromSeed(new Uint8Array(32).fill(8))
const SALT = 'ab'.repeat(32)
const PIX = { method: 'PIX', fields: { keyType: 'EVP', key: '123e4567-e89b-12d3-a456-426614174000' } }

function terms(): any {
  const feePolicy = { protocolFeeRate: '0.004', payerModel: 'SELLER_PAYS', economicBasis: 'SELLER_DELIVERED_VALUE', requiredConfirmations: 2, smallTradeRule: null }
  const policy = { ...ARBITRATION_POLICIES.MULTISIG }
  const common = { anchorRef: '123e4567-e89b-12d3-a456-426614174001', makerPublicKey: hex(maker.publicKey), takerPublicKey: hex(taker.publicKey), rail: 'MULTISIG', proposedAt: '2026-12-07T12:00:00.000Z', expiresAt: '2026-12-07T12:15:00.000Z' }
  return {
    trade: {
      commitmentVersion: 2, ...common, offerEnvelopeDigest: 'cd'.repeat(32), offerLogicalId: 'offer-1', offerRevision: 1, side: 'SELL', asset: 'BTC',
      network: 'regtest', amount: '0.00500000', priceUsd: '100.00000000', paymentMethod: 'PIX', feePolicyVersionId: '123e4567-e89b-12d3-a456-426614174002',
      feePolicyDigest: feePolicyDigest(feePolicy),
    },
    feePolicy,
    arbitration: {
      commitment: { ...common, commitmentDomainTag: TRADE_COMMITMENT_V2_DOMAIN_TAG, arbitrationCapability: policy.capability, arbitrationPolicyDigest: hashArbitrationPolicy(policy), arbiterRef: 'ef'.repeat(32) },
      policy,
    },
    offerEnvelope: {},
  }
}

describe("SDK commitment pair helpers match the node", () => {
  it("prepareCommitmentPair yields the node's digests, and both parties' signatures make a COMMITTED verdict", () => {
    const x = terms()
    const p = prepareCommitmentPair(x, SALT, PIX)
    expect(p.trade.paymentDestinationDigest).toBe(paymentDestinationDigestV1(SALT, PIX))
    expect(p.tradeDigest).toBe(hashTradeCommitment(p.trade))
    expect(p.arbitration.commitmentDigest).toBe(p.tradeDigest)
    expect(p.arbitrationDigest).toBe(hashArbitrationCommitment(p.arbitration))
    const sig = (d: string, k: nacl.SignKeyPair) => signCommitmentDigest(d, hex(k.secretKey))
    expect(verifyDigestSignature(p.tradeDigest, sig(p.tradeDigest, taker), hex(taker.publicKey))).toBe(true)
    const at = (r: string) => ({ signature: r, receivedAt: '2026-12-07T12:01:00.000Z' })
    const verdict = evaluateCommitmentPair({
      trade: {
        commitment: p.trade, declaredDigest: p.tradeDigest, feePolicy: x.feePolicy, enabledRails: new Set(['MULTISIG']),
        offer: { digest: p.trade.offerEnvelopeDigest, logicalOfferId: 'offer-1', revision: 1, ownerPublicKey: hex(maker.publicKey), side: 'SELL', asset: 'BTC', priceUsd: '100.00000000', paymentMethod: 'PIX', minAmount: '0.00100000', maxAmount: '1.00000000', expiresAt: '2026-12-08T00:00:00.000Z' },
        maker: at(sig(p.tradeDigest, maker)), taker: at(sig(p.tradeDigest, taker)),
      },
      arbitration: { commitment: p.arbitration, declaredDigest: p.arbitrationDigest, policy: x.arbitration.policy, maker: at(sig(p.arbitrationDigest, maker)), taker: at(sig(p.arbitrationDigest, taker)) },
      deriveCapability: () => 'FIXED_ARBITER_COMMITMENT',
    } as any)
    expect(verdict).toMatchObject({ ok: true, state: 'COMMITTED' })
  })

  it("withdrawProofDigest is the node's", () => {
    expect(withdrawProofDigest('aa'.repeat(32), 'bb'.repeat(32))).toBe(nodeWithdrawDigest('aa'.repeat(32), 'bb'.repeat(32)))
  })

  it("refuses terms that do not hold together: fee policy, arbitration policy, binding, payment instruction", () => {
    const cases: Array<[(x: any) => void, any, RegExp]> = [
      [(x) => { x.feePolicy.protocolFeeRate = '0.005' }, PIX, /fee policy/],
      [(x) => { x.arbitration.policy.appeal = 'APPEAL_ALLOWED' }, PIX, /arbitration policy/],
      [(x) => { x.arbitration.commitment.expiresAt = '2026-12-07T12:30:00.000Z' }, PIX, /not bound/],
      [() => undefined, { method: 'TED', fields: {} }, /payment instruction/],
      [() => undefined, { method: 'PIX', fields: { keyType: 'EVP', key: 'not-a-key' } }, /payment instruction/],
    ]
    for (const [mutate, instruction, msg] of cases) {
      const x = terms(); mutate(x)
      expect(() => prepareCommitmentPair(x, SALT, instruction)).toThrow(msg)
    }
  })
})

describe("payment-destination-v1 on the trade's encrypted chat", () => {
  // SELL Offer: the maker sells, the taker buys and proposes.
  const seller = maker, buyer = taker
  const open = (x: any, msg: any) => openPaymentDestination(x, msg, buyer)

  it("normal flow: the buyer opens the seller's message and binds the same digest into V2; the seller confirms the proposal", () => {
    const x = terms()
    const got = open(x, sealPaymentDestination(x, SALT, PIX, seller))
    expect(got).toEqual({ salt: SALT, instruction: PIX })
    const p = prepareCommitmentPair(x, got.salt, got.instruction)
    expect(verifyPaymentDestination(p.trade, SALT, PIX)).toEqual({ ok: true })
  })

  it("refuses a message for another trade (OTHER_TRADE)", () => {
    const other = terms(); other.trade.anchorRef = '123e4567-e89b-12d3-a456-426614174099'
    expect(() => open(terms(), sealPaymentDestination(other, SALT, PIX, seller))).toThrow(expect.objectContaining({ reason: 'OTHER_TRADE' }))
  })

  it("refuses a message for an old revision (OLD_REVISION)", () => {
    const old = terms(); old.trade.offerEnvelopeDigest = 'ee'.repeat(32)
    expect(() => open(terms(), sealPaymentDestination(old, SALT, PIX, seller))).toThrow(expect.objectContaining({ reason: 'OLD_REVISION' }))
  })

  it("refuses a divergent digest: the proposal's destination is not the one the seller sent (E25_PAYMENT_DESTINATION_MISMATCH)", () => {
    const x = terms()
    const proposed = prepareCommitmentPair(x, 'cd'.repeat(32), PIX).trade
    expect(verifyPaymentDestination(proposed, SALT, PIX)).toMatchObject({ ok: false, code: 'E25_PAYMENT_DESTINATION_MISMATCH' })
  })

  it("refuses a message not signed by the seller's key (NOT_FROM_SELLER), and one it cannot decrypt (UNREADABLE)", () => {
    const x = terms()
    // The buyer can encrypt with the shared key too; without the seller's signature it is refused.
    const forged = { type: 'payment-destination-v1', anchorRef: x.trade.anchorRef, offerEnvelopeDigest: x.trade.offerEnvelopeDigest, salt: SALT, instruction: PIX, signature: 'aa'.repeat(64) }
    expect(() => open(x, encryptChatMessage(JSON.stringify(forged), hex(seller.publicKey), buyer))).toThrow(expect.objectContaining({ reason: 'NOT_FROM_SELLER' }))
    const stranger = nacl.sign.keyPair()
    expect(() => open(x, encryptChatMessage(JSON.stringify(forged), hex(buyer.publicKey), stranger))).toThrow(expect.objectContaining({ reason: 'UNREADABLE' }))
    expect(() => sealPaymentDestination(x, SALT, PIX, buyer)).toThrow(/only the seller/)
  })
})

describe("SDK offer capacity declaration matches the node", () => {
  it("a declaration signed by the SDK verifies on the node for its network, and is refused on another", () => {
    const d = signOfferCapacity({ ownerPublicKey: hex(maker.publicKey), logicalOfferId: 'offer-1', asset: 'BTC', capacityTotal: '0.01000000', capacityRevision: 1, networkId: 'regtest', issuedAt: '2026-12-07T12:00:00.000Z' }, maker.secretKey)
    expect(verifyOfferCapacity(d, 'regtest')).toEqual({ valid: true })
    expect(verifyOfferCapacity(d, 'testnet')).toMatchObject({ valid: false })
  })

  it("a V2 declaration signed by the SDK verifies on the node; its revision and envelope digest are signed, and its bytes are not V1's", () => {
    const v1 = { ownerPublicKey: hex(maker.publicKey), logicalOfferId: 'offer-1', asset: 'BTC', capacityTotal: '0.01000000', capacityRevision: 1, networkId: 'regtest', issuedAt: '2026-12-07T12:00:00.000Z' }
    const d = signOfferCapacity({ ...v1, offerEnvelopeDigest: 'ab'.repeat(32), offerRevision: 3 }, maker.secretKey)
    expect(verifyOfferCapacity(d, 'regtest')).toEqual({ valid: true })
    expect(verifyOfferCapacity({ ...d, offerRevision: 4 }, 'regtest')).toMatchObject({ valid: false })
    expect(verifyOfferCapacity({ ...d, offerEnvelopeDigest: 'cd'.repeat(32) }, 'regtest')).toMatchObject({ valid: false })
    expect(verifyOfferCapacity({ ...v1, signature: d.signature }, 'regtest')).toMatchObject({ valid: false }) // stripped to V1
    expect(verifyOfferCapacity({ ...d, offerRevision: undefined }, 'regtest')).toMatchObject({ valid: false }) // half V2
  })
})

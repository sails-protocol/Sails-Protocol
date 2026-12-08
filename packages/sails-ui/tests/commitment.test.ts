/** The commitment step's device-side checks, against the real SDK (rehearsal profile: the only one that signs). */
import nacl from 'tweetnacl'
import { bytesToHex, hexToBytes } from '@noble/hashes/utils.js'
import { offerCapacityDigest, prepareCommitmentPair, sealPaymentDestination, verifyOfferEnvelope, type CommitmentPairListing, type CommitmentTerms } from '@satsails/p2p-trading-sdk'
import { feePolicyDigest, TRADE_COMMITMENT_V2_DOMAIN_TAG } from '../../sails-sdk/src/modules/trade-commitment'
import { hashArbitrationPolicy } from '../../sails-sdk/src/modules/arbitration-commitment'
import {
  canSignCommitment, checkTerms, committedDestination, instructionOf, livePair, needsCapacity, offerCapacity, readDestination, readSigned, rebuildPair, rememberSigned,
} from '../src/lib/commitment'
import { signFirstEnvelope } from '../src/lib/signedOffer'
import { decryptIncoming } from '../src/lib/tradeMessages'

jest.mock('../src/lib/releaseProfile', () => jest.requireActual('../rehearsal/releaseProfile'))

const seller = nacl.sign.keyPair.fromSeed(new Uint8Array(32).fill(7))
const buyer = nacl.sign.keyPair.fromSeed(new Uint8Array(32).fill(8))
const NOW = new Date('2026-12-07T12:00:00.000Z')
const ANCHOR = '123e4567-e89b-12d3-a456-426614174001'
const SALT = 'ab'.repeat(32)
const PIX = { method: 'PIX', fields: { keyType: 'EVP', key: '123e4567-e89b-12d3-a456-426614174000' } }
const OTHER_PIX = { method: 'PIX', fields: { keyType: 'EVP', key: '123e4567-e89b-12d3-a456-426614174999' } }

// SELL offer: the maker (offer owner) sells, the taker buys and proposes.
function terms(): CommitmentTerms {
  const envelope = signFirstEnvelope({ id: 'offer-1', asset: 'BTC', side: 'SELL', priceUsd: '100', minAmount: '0.001', maxAmount: '1', paymentMethod: 'PIX' }, seller, NOW)
  const verdict = verifyOfferEnvelope(envelope, { offerId: 'offer-1', ownerPublicKey: bytesToHex(seller.publicKey), now: NOW })
  if (!verdict.valid) throw new Error('fixture envelope')
  const feePolicy = { protocolFeeRate: '0.004', payerModel: 'SELLER_PAYS', economicBasis: 'SELLER_DELIVERED_VALUE', requiredConfirmations: 2, smallTradeRule: null }
  const policy = { policyVersion: 'v1', capability: 'FIXED_ARBITER_COMMITMENT', mode: 'MANUAL', rail: 'MULTISIG', arbiterSelection: 'FIXED', appeal: 'NONE_SCRIPT_FIXED', hosting: 'NODE', liveness: 'NONE_UNDER_CURRENT_SCRIPT' }
  const common = { anchorRef: ANCHOR, makerPublicKey: bytesToHex(seller.publicKey), takerPublicKey: bytesToHex(buyer.publicKey), rail: 'MULTISIG', proposedAt: NOW.toISOString(), expiresAt: '2026-12-07T12:15:00.000Z' }
  return {
    trade: {
      commitmentVersion: 2, ...common, offerEnvelopeDigest: verdict.contentDigest, offerLogicalId: 'offer-1', offerRevision: 0, side: 'SELL', asset: 'BTC',
      network: 'regtest', amount: '0.00500000', priceUsd: '100.00000000', paymentMethod: 'PIX', feePolicyVersionId: '123e4567-e89b-12d3-a456-426614174002',
      feePolicyDigest: feePolicyDigest(feePolicy)!,
    },
    feePolicy,
    arbitration: { commitment: { ...common, commitmentDomainTag: TRADE_COMMITMENT_V2_DOMAIN_TAG, arbitrationCapability: policy.capability, arbitrationPolicyDigest: hashArbitrationPolicy(policy), arbiterRef: 'ef'.repeat(32) }, policy },
    offerEnvelope: envelope,
  }
}

const trade = { tradeIntentId: ANCHOR, asset: 'BTC', amount: '0.005', buyerId: 'u-buyer', sellerId: 'u-seller' }
const asBuyer = { trade, userId: 'u-buyer', myKey: bytesToHex(buyer.publicKey), counterpartyKey: bytesToHex(seller.publicKey), now: NOW }
const sent = (x: CommitmentTerms, instruction = PIX, createdAt = '2026-12-07T12:01:00.000Z') =>
  ({ senderId: 'u-seller', sealed: JSON.stringify(sealPaymentDestination(x, SALT, instruction, seller)), createdAt })
const pairOf = (x: CommitmentTerms, state: CommitmentPairListing['state'] = 'PROPOSED', instruction = PIX): CommitmentPairListing => {
  const p = prepareCommitmentPair(x, SALT, instruction)
  return { pairId: 'p1', anchorRef: ANCHOR, state, executable: false, reason: null, commitmentDigest: p.tradeDigest, arbitrationCommitmentDigest: p.arbitrationDigest, trade: p.trade, arbitration: p.arbitration, policy: x.arbitration.policy, expiresAt: x.trade.expiresAt, signed: { maker: false, taker: true } }
}

describe("commitment step", () => {
  it("signs on the rehearsal build only", () => {
    expect(canSignCommitment()).toBe(true)
    expect(jest.requireActual('../src/lib/releaseProfile').releaseProfile.signingHold).toBe(true)
  })

  it("accepts the terms of this trade and tells who is who", () => {
    expect(checkTerms(terms(), asBuyer)).toEqual({ ok: true, party: { role: 'taker', seller: false } })
    expect(checkTerms(terms(), { ...asBuyer, userId: 'u-seller', myKey: bytesToHex(seller.publicKey), counterpartyKey: bytesToHex(buyer.publicKey) }))
      .toEqual({ ok: true, party: { role: 'maker', seller: true } })
  })

  it.each([
    ['amount', (x: CommitmentTerms) => { x.trade.amount = '0.00600000' }],
    ['anchorRef', (x: CommitmentTerms) => { x.trade.anchorRef = '123e4567-e89b-12d3-a456-426614174099' }],
    ['network', (x: CommitmentTerms) => { x.trade.network = 'mainnet' }],
    ['offerTerms', (x: CommitmentTerms) => { x.trade.priceUsd = '90.00000000' }],
    ['offerEnvelope', (x: CommitmentTerms) => { x.trade.offerEnvelopeDigest = 'cd'.repeat(32) }],
    ['side', (x: CommitmentTerms) => { x.trade.side = 'BUY' }],
    ['counterpartyKey', (x: CommitmentTerms) => { x.trade.makerPublicKey = 'aa'.repeat(32) }],
  ])("refuses terms that differ in %s", (field, mutate) => {
    const x = terms(); mutate(x)
    expect(checkTerms(x, asBuyer)).toEqual({ ok: false, field })
  })

  it("reads the seller's latest destination, and ignores one sent by the buyer", () => {
    const x = terms()
    const party = { role: 'taker' as const, seller: false }
    expect(readDestination(x, [], 'u-seller', buyer, party)).toEqual({ kind: 'none' })
    expect(readDestination(x, [sent(x), sent(x, OTHER_PIX, '2026-12-07T12:02:00.000Z')], 'u-seller', buyer, party)).toMatchObject({ kind: 'ok', instruction: OTHER_PIX })
    expect(readDestination(x, [{ ...sent(x), senderId: 'u-buyer' }], 'u-seller', buyer, party)).toEqual({ kind: 'none' })
    expect(readDestination(x, [sent(x)], 'u-seller', seller, { role: 'maker', seller: true })).toMatchObject({ kind: 'ok', instruction: PIX })
    const old = terms(); old.trade.offerEnvelopeDigest = 'ee'.repeat(32)
    expect(readDestination(x, [sent(old)], 'u-seller', buyer, party)).toEqual({ kind: 'refused', reason: 'OLD_REVISION' })
  })

  it("keeps the salt and details out of the chat view", () => {
    const m = decryptIncoming(sent(terms()).sealed, 'ENCRYPTED_TEXT', buyer, bytesToHex(seller.publicKey))
    expect(m.sealed).toBeDefined()
    expect(m.content).not.toContain(SALT)
    expect(m.content).not.toContain(PIX.fields.key)
  })

  it("rebuilds a proposal only when both digests are the ones this device computes", () => {
    const x = terms()
    // The node's clock moved: fresh terms, the proposal keeps its own times.
    const later = terms(); later.trade.proposedAt = later.arbitration.commitment.proposedAt = '2026-12-07T12:05:00.000Z'
    expect(rebuildPair(later, pairOf(x), SALT, PIX)?.tradeDigest).toBe(pairOf(x).commitmentDigest)
    expect(rebuildPair(x, pairOf(x, 'PROPOSED', OTHER_PIX), SALT, PIX)).toBeNull()
    expect(rebuildPair(x, { ...pairOf(x), arbitrationCommitmentDigest: 'aa'.repeat(32) }, SALT, PIX)).toBeNull()
  })

  it("picks the committed pair, else the open unexpired one", () => {
    const x = terms()
    expect(livePair([pairOf(x, 'WITHDRAWN'), pairOf(x, 'PROPOSED')], NOW)?.state).toBe('PROPOSED')
    expect(livePair([pairOf(x, 'PROPOSED')], new Date('2026-12-07T13:00:00.000Z'))).toBeNull()
    expect(livePair([pairOf(x, 'PROPOSED'), pairOf(x, 'COMMITTED')], NOW)?.state).toBe('COMMITTED')
  })

  it("shows a destination to pay only for what this device signed", () => {
    const x = terms()
    const memory = new Map<string, string>()
    rememberSigned(prepareCommitmentPair(x, SALT, PIX), { setItem: (k, v) => void memory.set(k, v) })
    const signed = readSigned(ANCHOR, { getItem: (k) => memory.get(k) ?? null })
    const messages = [sent(x), sent(x, OTHER_PIX, '2026-12-07T12:09:00.000Z')]
    const show = (pair: CommitmentPairListing, s = signed) => committedDestination(pair, s, messages, 'u-seller', buyer, bytesToHex(seller.publicKey))
    expect(show(pairOf(x, 'COMMITTED'))).toEqual(PIX)
    expect(show(pairOf(x, 'PROPOSED'))).toBeNull()
    expect(show(pairOf(x, 'COMMITTED', OTHER_PIX))).toBeNull()
    expect(show(pairOf(x, 'COMMITTED'), null)).toBeNull()
  })

  it("declares as capacity exactly the signed maximum, bound to the accepted revision and digest", () => {
    const x = terms()
    const d = offerCapacity(x, seller, NOW)
    expect(d).toMatchObject({ logicalOfferId: 'offer-1', asset: 'BTC', capacityTotal: '1.00000000', networkId: 'regtest', capacityRevision: NOW.getTime() / 1000, offerEnvelopeDigest: x.trade.offerEnvelopeDigest, offerRevision: x.trade.offerRevision })
    // Signed as V2: the signature covers the two new fields.
    const covers = (content: typeof d) => nacl.sign.detached.verify(hexToBytes(offerCapacityDigest(content)), hexToBytes(d.signature), seller.publicKey)
    expect(covers(d)).toBe(true)
    expect(covers({ ...d, offerRevision: 1 })).toBe(false)
    expect(covers({ ...d, offerEnvelopeDigest: 'cd'.repeat(32) })).toBe(false)
  })

  it("declares again only when the owner is told capacity is missing or bound to another revision", () => {
    expect(needsCapacity('maker', 'E25_OFFER_CAPACITY_NOT_CONFIGURED')).toBe(true)
    expect(needsCapacity('maker', 'E25_OFFER_CAPACITY_UNBOUND')).toBe(true)
    expect(needsCapacity('maker', 'E25_OFFER_CAPACITY_EXCEEDED')).toBe(false)
    expect(needsCapacity('taker', 'E25_OFFER_CAPACITY_UNBOUND')).toBe(false)
  })

  it("never declares a maximum or revision the owner did not sign: tampered terms are refused before any signature", () => {
    const bigger = terms(); bigger.offerEnvelope = { ...bigger.offerEnvelope, maxAmount: '9.00000000' }
    expect(checkTerms(bigger, asBuyer)).toEqual({ ok: false, field: 'offerEnvelope' })
    const revised = terms(); revised.trade.offerRevision = 1
    expect(checkTerms(revised, asBuyer)).toEqual({ ok: false, field: 'offerTerms' })
  })

  it("builds an instruction only when the SDK accepts it", () => {
    expect(instructionOf('PIX', { keyType: 'EVP', key: ` ${PIX.fields.key} ` })).toEqual(PIX)
    expect(instructionOf('PIX', { keyType: 'EVP', key: 'abc' })).toBeNull()
    expect(instructionOf('CASH', {})).toBeNull()
  })
})

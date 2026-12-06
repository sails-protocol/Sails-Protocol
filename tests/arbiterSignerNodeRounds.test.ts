// The external arbiter signer against the node's own rounds: every RELEASE, REFUND and SPLIT the MULTISIG provider builds
// under a committed fee policy (with and without break-even, market rates above and below the cap, several trade sizes
// and splits) is signed; the same round with one sat moved, its collection dropped, or a collection added, is refused.
// The signer gets only the committed terms (trade commitment + fee policy) and its own configured collection address.
export {}
import * as crypto from 'crypto'
import * as ecc from 'tiny-secp256k1'
import * as bitcoin from 'bitcoinjs-lib'
import { ECPairFactory } from 'ecpair'
import nacl from 'tweetnacl'
import { recordedAddress } from './helpers/recordedMultisigAddress'
import { checkAndSign, SignerRefusal, type Ledger, type SignRequest, type SignerDeps } from '../scripts/arbiter-signer/core'
import { signAuthorityDecision, type AuthorityDecisionPayload } from '../src/modules/open-settlement/arbitration-authority'
import { payoutDestinationDigest, type PayoutDestinationFields } from '../src/modules/open-settlement/payout-destination'
import { feePolicyDigest, hashTradeCommitment, type FeePolicyV1, type TradeCommitmentV1 } from '../src/modules/open-p2p/trade-commitment'
import { reserveRequired, type BreakEven } from '../src/modules/open-settlement/fee-break-even'
import { dustThresholdSats } from '../src/modules/open-settlement/bitcoin-dust-policy'

bitcoin.initEccLib(ecc)
const ECPair = ECPairFactory(ecc)
const network = bitcoin.networks.testnet
const SEED = 'node-rounds-seed'
const ARBITER = 'arb-1'
const authority = nacl.sign.keyPair()
const key = (seed: string) => ECPair.fromPrivateKey(crypto.createHash('sha256').update(seed).digest(), { network })
const buyerKey = key('nr-buyer')
const sellerKey = key('nr-seller')
const hex = (b: Uint8Array) => Buffer.from(b).toString('hex')
const p2wpkh = (seed: string) => bitcoin.payments.p2wpkh({ pubkey: Buffer.from(key(seed).publicKey), network }).address!
const p2tr = (seed: string) => bitcoin.payments.p2tr({ internalPubkey: Buffer.from(key(seed).publicKey).subarray(1, 33), network }).address!
const dustOf = (address: string) => Number(dustThresholdSats(Buffer.from(bitcoin.address.toOutputScript(address, network))))

const RATE = '0.004'
const BE: BreakEven = { fMaxSatPerVb: 25, vBytes: 43, dMaxSats: 330, collectionDustSats: 330, allowedPayoutTypes: ['P2WPKH', 'P2WSH', 'P2TR'] }
const BASE: FeePolicyV1 = { protocolFeeRate: RATE, payerModel: 'SELLER_PAYS', economicBasis: 'SELLER_DELIVERED_VALUE', requiredConfirmations: 1, smallTradeRule: null }
const POLICIES: [string, FeePolicyV1][] = [['break-even', { ...BASE, smallTradeRule: { breakEven: BE } }], ['no break-even', BASE]]

const commitmentFor = (policy: FeePolicyV1, sats: number): TradeCommitmentV1 => ({
  anchorRef: '11111111-1111-4111-8111-111111111111', offerEnvelopeDigest: 'cd'.repeat(32), offerLogicalId: 'offer-1', offerRevision: 0,
  makerPublicKey: '01'.repeat(32), takerPublicKey: '02'.repeat(32), side: 'SELL', asset: 'BTC', rail: 'MULTISIG', network: 'testnet',
  amount: (sats / 1e8).toFixed(8), priceUsd: '65000.00000000', paymentMethod: 'PIX', feePolicyVersionId: '22222222-2222-4222-8222-222222222222',
  feePolicyDigest: feePolicyDigest(policy)!, proposedAt: '2026-12-05T00:00:00.000Z', expiresAt: '2026-12-06T00:00:00.000Z',
})

function memoryLedger(): Ledger {
  const spends: Record<string, string> = {}
  const decisions: Record<string, string> = {}
  return { spendFor: (o) => spends[o], outpointFor: (d) => decisions[d], record: (o, t, d) => { spends[o] = t; decisions[d] = o } }
}

const ORIGINAL_ENV = process.env
afterAll(() => { process.env = ORIGINAL_ENV })
const fetchMock = jest.fn()
beforeEach(() => { fetchMock.mockReset(); (global as unknown as { fetch: unknown }).fetch = fetchMock })
function loadProvider(collection: string) {
  jest.resetModules()
  process.env = { ...ORIGINAL_ENV, MOCK_ESCROW: 'false', MULTISIG_NETWORK: 'testnet', MULTISIG_SEED: SEED, TRUSTED_ARBITRATORS: ARBITER, SAILS_PROTOCOL_FEE_COLLECTION_ADDRESS: collection }
  return require('../src/modules/open-settlement/multisig.provider').multisigProvider
}

type Outcome = 'RELEASE' | 'REFUND' | 'SPLIT'
/** Asks a fresh signer (own ledger) about one round; returns the refusal code, or 'SIGNED'. */
async function ask(round: string, outcome: Outcome, bps: number | null, policy: FeePolicyV1, sats: number, buyerDest: string, sellerDest: string, collection: string): Promise<string> {
  const psbt = bitcoin.Psbt.fromBase64(round, { network })
  const input = psbt.data.inputs[0]
  const txid = Buffer.from(psbt.txInputs[0].hash).reverse().toString('hex')
  const outpoint = `${txid}:0`
  const payload: AuthorityDecisionPayload = { disputeId: `d-${txid}`, escrowId: 'escrow-1', appealRound: 0, authorityId: ARBITER, outcome, buyerBps: bps, issuedAt: '2026-12-05T00:00:00.000Z', version: 2, outpoint }
  const commitment = commitmentFor(policy, sats)
  const record = (k: typeof buyerKey, role: 'BUYER' | 'SELLER', destination: string) => {
    const fields: PayoutDestinationFields = { commitmentDigest: hashTradeCommitment(commitment), escrowId: 'escrow-1', role, destination, network: 'testnet' }
    return { ...fields, signerPubkey: hex(k.publicKey), signature: hex(ecc.sign(payoutDestinationDigest(fields), k.privateKey!)) }
  }
  const req: SignRequest = {
    psbtBase64: round, outpoint: { txid, vout: 0 }, arbiterId: ARBITER, decision: { ...payload, signature: signAuthorityDecision(payload, authority.secretKey) },
    payoutRecords: [record(buyerKey, 'BUYER', buyerDest), record(sellerKey, 'SELLER', sellerDest)], commitment, feePolicy: policy,
  }
  const deps: SignerDeps = {
    seed: SEED, network: 'testnet', authorities: { [ARBITER]: hex(authority.publicKey) }, maxFeeSats: 1_000_000, ledger: memoryLedger(), feeCollectionAddress: collection,
    explorer: async (path) => (path.includes('outspend') ? { spent: false } : { vout: [{ scriptpubkey: hex(input.witnessUtxo!.script), value: Number(input.witnessUtxo!.value) }] }),
  }
  try {
    await checkAndSign(req, deps)
    return 'SIGNED'
  } catch (err) {
    if (err instanceof SignerRefusal) return err.code
    throw err
  }
}

/** The same round with other outputs (same input). */
function withOutputs(round: string, outs: { address: string; value: number }[]): string {
  const src = bitcoin.Psbt.fromBase64(round, { network })
  const psbt = new bitcoin.Psbt({ network })
  psbt.addInput({ hash: src.txInputs[0].hash, index: 0, witnessUtxo: src.data.inputs[0].witnessUtxo!, witnessScript: src.data.inputs[0].witnessScript! })
  for (const o of outs) psbt.addOutput({ address: o.address, value: BigInt(o.value) })
  return psbt.toBase64()
}
const outputsOf = (round: string) => bitcoin.Psbt.fromBase64(round, { network }).txOutputs.map((o) => ({ address: o.address!, value: Number(o.value) }))

describe("arbiter signer: every round the node builds under the committed fee terms is signed, and no altered one", () => {
  const T_VALUES = [100_000, 351_250, 25_000_000]
  const MARKET = [1, 2.5, 12, 26, 80]
  const BPS = [100, 1000, 5000, 9900]
  const COLLECTIONS: [string, string][] = [['P2WPKH', p2wpkh('nr-collect')], ['P2TR', p2tr('nr-collect')]]

  for (const [policyName, policy] of POLICIES) {
    for (const [collectionType, collection] of COLLECTIONS) {
      it(`${policyName}, collection ${collectionType}`, async () => {
        const provider = loadProvider(collection)
        const arbiterPubkey = provider.getArbiterPubkeyHex(ARBITER)
        const counts = { signed: 0, collected: 0, refused: 0 }
        for (const T of T_VALUES) {
          const fmaxCandidate = Math.floor(T * Number(RATE))
          const reserve = policy.smallTradeRule ? reserveRequired(BE, fmaxCandidate) && dustOf(collection) <= BE.collectionDustSats : fmaxCandidate >= dustOf(collection)
          const R = T + (reserve ? fmaxCandidate : 0)
          for (const market of MARKET) {
            const buyerDest = p2wpkh(`b-${T}-${market}`)
            const sellerDest = p2wpkh(`s-${T}-${market}`)
            const escrow = recordedAddress({
              tradeId: `t-${T}-${market}`, buyerId: 'buyer-1', sellerId: 'seller-1', status: 'DISPUTED', triggeredBy: ARBITER,
              buyerPubkey: hex(buyerKey.publicKey), sellerPubkey: hex(sellerKey.publicKey), arbiterPubkey,
              lockedAmount: (T / 1e8).toFixed(8), txLockId: crypto.createHash('sha256').update(`${policyName}-${collectionType}-${T}-${market}`).digest('hex'), txLockVout: 0,
              feePolicyVersionId: 'policy-1', snapshotProtocolFeeRate: RATE, snapshotFeeCollectionAddress: reserve ? collection : null,
              snapshotFeeCollectionWaivedPreFunding: !reserve, feeBreakEven: policy.smallTradeRule ? BE : null,
            })
            const build = async (outcome: Outcome, bps: number | null): Promise<string> => {
              fetchMock.mockImplementation(async (url: string) => ({
                ok: true, json: async () => (url.endsWith('/v1/fees/recommended') ? { halfHourFee: market } : [{ txid: escrow.txLockId, vout: 0, value: R, status: { confirmed: true } }]),
              }))
              if (outcome === 'RELEASE') return (await provider.buildUnsignedRelease(escrow, buyerDest)).psbtBase64
              if (outcome === 'REFUND') return (await provider.buildUnsignedRefund(escrow, sellerDest)).psbtBase64
              return (await provider.buildUnsignedSplit(escrow, buyerDest, sellerDest, bps!)).psbtBase64
            }
            const rounds: [Outcome, number | null][] = [['RELEASE', null], ['REFUND', null], ...BPS.map((b): [Outcome, number] => ['SPLIT', b])]
            for (const [outcome, bps] of rounds) {
              const round = await build(outcome, bps)
              const verdict = (r: string) => ask(r, outcome, bps, policy, T, buyerDest, sellerDest, collection)
              expect([outcome, bps, T, market, await verdict(round)]).toEqual([outcome, bps, T, market, 'SIGNED'])
              counts.signed++
              const outs = outputsOf(round)
              const c = outs.findIndex((o) => o.address === collection)
              const altered: { address: string; value: number }[][] = []
              if (c >= 0) {
                counts.collected++
                // The rate is a market input, not a committed term: with break-even, two rates within the cap that give the
                // same miner fee can move one sat between the first party and the collection (both are the node's rule).
                // Two sats never can; without break-even the collection is exact.
                const d = policy.smallTradeRule ? 2 : 1
                altered.push(outs.map((o, i) => (i === c ? { ...o, value: o.value - d } : i === 0 ? { ...o, value: o.value + d } : o)))
                altered.push(outs.map((o, i) => (i === c ? { ...o, value: o.value + d } : i === 0 ? { ...o, value: o.value - d } : o)))
                altered.push(outs.filter((_, i) => i !== c).map((o, i) => (i === outs.length - 2 ? { ...o, value: o.value + outs[c].value } : o))) // dropped
              } else {
                altered.push([...outs.map((o, i) => (i === outs.length - 1 ? { ...o, value: o.value - 400 } : o)), { address: collection, value: 400 }]) // added
              }
              for (const outsAltered of altered) {
                expect([outcome, bps, T, market, (await verdict(withOutputs(round, outsAltered))) === 'SIGNED']).toEqual([outcome, bps, T, market, false])
                counts.refused++
              }
            }
          }
        }
        expect(counts.signed).toBe(T_VALUES.length * MARKET.length * 6)
        expect(counts.collected).toBeGreaterThan(0)
        expect(counts.refused).toBeGreaterThan(counts.collected)
      })
    }
  }
})

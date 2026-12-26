// External arbiter signer on a real regtest chain. The node holds only MULTISIG_ARBITER_XPUB (no MULTISIG_SEED); the
// signer (scripts/arbiter-signer) runs apart with the seed, its own trusted authority key, its own explorer and its own
// ledger. The node's client asks it directly: no dispute rows exist here, the decision (v2, bound to the funding
// outpoint) is signed by a test authority and both parties sign their payout destination records.
//   A1 the seller is absent: the buyer and the external signer release; confirmed; asking again returns the same
//      round; a different spend of that outpoint is refused before the broadcast (ledger) and after it (chain view).
//   A2 the signer is unavailable: the node gets ARBITER_SIGNER_UNAVAILABLE and the outpoint stays unspent; a signer
//      with another seed is refused by its own checks; the same signer restored (same seed, ledger backup) signs; one
//      spend confirmed.
//   A3 one signature alone (buyer or arbiter) cannot finalize: the outpoint stays unspent.
//   A4 a valid decision reused on another escrow is refused (OUTPOINT_NOT_DECIDED); a round the node builds to
//      another destination is refused (DESTINATION_MISMATCH); both outpoints stay unspent.
//   A5 protocol fee committed (1%, seller-funded reserve, break-even capped at 10 sat/vB): rounds that drop
//      the fee or pay it elsewhere are refused; its RELEASE and SPLIT collecting exactly the committed fee are signed and
//      confirmed with the collection output on chain.
//   A6 no collection: a REFUND of a reserved escrow returns the whole reserve to the seller (a round adding a collection
//      is refused, FEE_NOT_AUTHORIZED); a SPLIT whose fee the committed rule returns to the seller is signed; both
//      confirmed with no output to the collection address.
import { randomBytes } from 'crypto'
import * as fs from 'fs'
import * as os from 'os'
import * as path from 'path'
import type { Server } from 'http'
import type { AddressInfo } from 'net'
import nacl from 'tweetnacl'
import * as ecc from 'tiny-secp256k1'
import * as bitcoin from 'bitcoinjs-lib'
import { ECPairFactory } from 'ecpair'
import { createExternalWallet } from './externalWallet'
import { esplora, mine, startChain, startExplorer, synced, waitFor, ESPLORA_URL } from './stack'
import { arbiterXpub, type SignerDeps } from '../../scripts/arbiter-signer/core'
import { fileLedger, startSigner } from '../../scripts/arbiter-signer/server'
import { signAuthorityDecision, type AuthorityDecisionPayload } from '../../src/modules/open-settlement/arbitration-authority'
import { payoutDestinationDigest, type PayoutDestinationFields } from '../../src/modules/open-settlement/payout-destination'
import { feePolicyDigest, hashTradeCommitment, type FeePolicyV1, type TradeCommitmentV1 } from '../../src/modules/open-p2p/trade-commitment'
import { market, SHIM_FEE_SATS_PER_VBYTE } from './stack'

const ECPair = ECPairFactory(ecc)
const network = bitcoin.networks.regtest
const ARBITER = 'regtest-signer-arbiter'
const SATS = 100_000
const COLLECT = bitcoin.payments.p2wpkh({ pubkey: Buffer.from(ECPair.makeRandom({ network }).publicKey), network }).address!
const NO_FEE: FeePolicyV1 = { protocolFeeRate: '0', payerModel: 'SELLER_PAYS', economicBasis: 'SELLER_DELIVERED_VALUE', requiredConfirmations: 1, smallTradeRule: null }
const BREAK_EVEN = { fMaxSatPerVb: 10, vBytes: 43, dMaxSats: 294, collectionDustSats: 294, allowedPayoutTypes: ['P2WPKH'] }
const FEE_POLICY: FeePolicyV1 = { ...NO_FEE, protocolFeeRate: '0.01', smallTradeRule: { breakEven: BREAK_EVEN } }
const FMAX = 1000 // 1% of SATS: the seller-funded reserve
/** The escrow's frozen fee snapshot, as createEscrow() records it for FEE_POLICY. */
const FEE_SNAPSHOT = {
  feePolicyVersionId: '33333333-3333-4333-8333-333333333333', snapshotProtocolFeeRate: '0.01', snapshotFeeCollectionAddress: COLLECT,
  snapshotFeeCollectionWaivedPreFunding: false, feeBreakEven: BREAK_EVEN,
}
/** The trade commitment both parties signed for this escrow: its digest is what their payout records bind. */
const commitmentFor = (policy: FeePolicyV1): TradeCommitmentV1 => ({
  anchorRef: '11111111-1111-4111-8111-111111111111', offerEnvelopeDigest: 'cd'.repeat(32), offerLogicalId: 'regtest-offer', offerRevision: 0,
  makerPublicKey: '01'.repeat(32), takerPublicKey: '02'.repeat(32), side: 'SELL', asset: 'BTC', rail: 'MULTISIG', network: 'regtest',
  amount: (SATS / 1e8).toFixed(8), priceUsd: '65000.00000000', paymentMethod: 'PIX', feePolicyVersionId: FEE_SNAPSHOT.feePolicyVersionId,
  feePolicyDigest: feePolicyDigest(policy)!, proposedAt: '2026-12-05T00:00:00.000Z', expiresAt: '2026-12-06T00:00:00.000Z',
})

describe('BTC regtest: external arbiter signer', () => {
  jest.setTimeout(600_000)
  let explorer: Awaited<ReturnType<typeof startExplorer>>
  let wallet: ReturnType<typeof createExternalWallet>
  let signer: Server | undefined
  let port = 0
  const authority = nacl.sign.keyPair()
  const ledgerDir = fs.mkdtempSync(path.join(os.tmpdir(), 'arbiter-signer-'))
  const ledgerFile = path.join(ledgerDir, 'ledger.json')
  const signerDeps = (seed: string): SignerDeps => ({
    seed, network: 'regtest', maxFeeSats: 20_000, ledger: fileLedger(ledgerFile), feeCollectionAddress: COLLECT,
    authorities: { [ARBITER]: Buffer.from(authority.publicKey).toString('hex') },
    explorer: async (p) => JSON.parse(await esplora(p)),
  })
  const SEED = randomBytes(32).toString('hex')

  async function startOn(seed: string): Promise<void> {
    signer = await startSigner(signerDeps(seed), port)
    port = (signer.address() as AddressInfo).port
  }
  async function stop(): Promise<void> {
    const s = signer
    signer = undefined
    if (s) await new Promise<void>((resolve) => { s.closeAllConnections(); s.close(() => resolve()) })
  }

  beforeAll(async () => {
    await startChain()
    explorer = await startExplorer()
    await startOn(SEED)
    // Set before the product is loaded: its config is read at import time. No arbiter seed on the node.
    process.env.MULTISIG_EXPLORER_API_URL = explorer.url
    process.env.MULTISIG_NETWORK = 'regtest'
    process.env.MOCK_ESCROW = 'false'
    process.env.MULTISIG_SEED = ''
    process.env.MULTISIG_ARBITER_XPUB = arbiterXpub({ seed: SEED, network: 'regtest' })
    process.env.MULTISIG_ARBITER_SIGNER_URL = `http://127.0.0.1:${port}`
    process.env.TRUSTED_ARBITRATORS = ARBITER
    wallet = createExternalWallet()
    await wallet.fund('0.01')
  })
  afterAll(async () => {
    await stop()
    await explorer?.close()
    fs.rmSync(ledgerDir, { recursive: true, force: true })
    await require('../../src/common/database').prisma.$disconnect()
  })

  /** A funded escrow in dispute, its release round to the buyer, and the buyer's signature on it. */
  async function disputedRelease(label: string, to?: string, fee?: { policy: FeePolicyV1; reserve: number; snapshot: Record<string, unknown> }) {
    const { multisigProvider } = require('../../src/modules/open-settlement/multisig.provider')
    const tradeId = `regtest-signer-${label}-${randomBytes(6).toString('hex')}`
    const buyer = ECPair.makeRandom({ network })
    const seller = ECPair.makeRandom({ network })
    const buyerPubkey = Buffer.from(buyer.publicKey).toString('hex')
    const sellerPubkey = Buffer.from(seller.publicKey).toString('hex')
    const { address, arbiterPubkeyHex } = await multisigProvider.getDepositAddress(tradeId, buyerPubkey, sellerPubkey)
    const txid = await wallet.pay(address, SATS + (fee?.reserve ?? 0))
    await waitFor('the deposit in the mempool', async () =>
      (JSON.parse(await esplora(`/address/${address}/utxo`)) as { txid: string }[]).some((u) => u.txid === txid) ? true : undefined)
    await mine(1)
    const locked = await multisigProvider.lockFunds({ tradeId, lockedAmount: (SATS / 1e8).toFixed(8), buyerPubkey, sellerPubkey, arbiterPubkey: arbiterPubkeyHex, multisigAddr: address, ...fee?.snapshot })
    const escrow = {
      tradeId, buyerPubkey, sellerPubkey, arbiterPubkey: arbiterPubkeyHex, buyerId: 'buyer-id', sellerId: 'seller-id',
      txLockId: locked.txId, txLockVout: locked.vout, multisigAddr: address, lockedAmount: (SATS / 1e8).toFixed(8),
      status: 'DISPUTED', triggeredBy: ARBITER, ...fee?.snapshot,
    }
    const buyerDestination = bitcoin.payments.p2wpkh({ pubkey: Buffer.from(buyer.publicKey), network }).address!
    const sellerDestination = bitcoin.payments.p2wpkh({ pubkey: Buffer.from(seller.publicKey), network }).address!
    const { psbtBase64, requiredSigners } = await multisigProvider.buildUnsignedRelease(escrow, to ?? buyerDestination)
    expect(requiredSigners).toEqual(['buyer-id'])
    const buyerCopy = bitcoin.Psbt.fromBase64(psbtBase64, { network })
    buyerCopy.signInput(0, buyer)
    const decide = (outcome: AuthorityDecisionPayload['outcome'], buyerBps: number | null = null) => {
      const payload: AuthorityDecisionPayload = {
        disputeId: `dispute-${tradeId}`, escrowId: tradeId, appealRound: 0, authorityId: ARBITER,
        outcome, buyerBps, issuedAt: new Date().toISOString(), version: 2, outpoint: `${locked.txId}:${locked.vout}`,
      }
      return { ...payload, signature: signAuthorityDecision(payload, authority.secretKey) }
    }
    const decision = decide('RELEASE')
    const policy = fee?.policy ?? NO_FEE
    const commitment = commitmentFor(policy)
    const record = (key: typeof buyer, role: 'BUYER' | 'SELLER', destination: string) => {
      const fields: PayoutDestinationFields = { commitmentDigest: hashTradeCommitment(commitment), escrowId: tradeId, role, destination, network: 'regtest' }
      return { ...fields, signerPubkey: Buffer.from(key.publicKey).toString('hex'), signature: Buffer.from(ecc.sign(payoutDestinationDigest(fields), key.privateKey!)).toString('hex') }
    }
    const payoutRecords = [record(buyer, 'BUYER', buyerDestination), record(seller, 'SELLER', sellerDestination)]
    const request = (round = psbtBase64, signed = decision) => ({
      psbtBase64: round, outpoint: { txid: locked.txId, vout: locked.vout }, arbiterId: ARBITER, decision: signed, payoutRecords,
      commitment, feePolicy: policy,
    })
    const outspend = async () => JSON.parse(await esplora(`/tx/${locked.txId}/outspend/${locked.vout}`)) as { spent: boolean; txid?: string }
    return { multisigProvider, escrow, psbtBase64, buyerCopy: buyerCopy.toBase64(), request, outspend, buyer, seller, decision, decide, buyerDestination, sellerDestination }
  }

  const ask = (req: unknown): Promise<string> =>
    require('../../src/modules/open-settlement/arbiter-signer-client').requestExternalArbiterSignature(req)

  async function broadcastAndConfirm(e: Awaited<ReturnType<typeof disputedRelease>>, arbiterCopy: string): Promise<string> {
    const { txId } = await e.multisigProvider.finalizeRelease(e.escrow, e.psbtBase64, [e.buyerCopy, arbiterCopy])
    await mine(1)
    await synced()
    const status = JSON.parse(await esplora(`/tx/${txId}/status`)) as { confirmed: boolean }
    expect(status.confirmed).toBe(true)
    expect(await e.outspend()).toMatchObject({ spent: true, txid: txId })
    return txId
  }

  it('A1: seller absent, the buyer and the external signer release; resumption returns the same round only', async () => {
    const e = await disputedRelease('a1')
    const arbiterCopy = await ask(e.request())
    // A different spend of the same outpoint (same destination, another miner fee): before the broadcast the signer's
    // own ledger refuses it; after, its chain view does. Either way there is no second spend.
    const tampered = bitcoin.Psbt.fromBase64(e.psbtBase64, { network })
    const round = new bitcoin.Psbt({ network })
    round.addInput({ hash: e.escrow.txLockId, index: e.escrow.txLockVout, witnessUtxo: tampered.data.inputs[0].witnessUtxo!, witnessScript: tampered.data.inputs[0].witnessScript! })
    round.addOutput({ address: e.buyerDestination, value: tampered.txOutputs[0].value - 100n })
    await expect(ask(e.request(round.toBase64()))).rejects.toMatchObject({ code: 'ARBITER_SIGNER_REFUSED', message: expect.stringContaining('ALREADY_SIGNED_OTHER_SPEND') })
    expect(await e.outspend()).toMatchObject({ spent: false })

    const txId = await broadcastAndConfirm(e, arbiterCopy)
    console.log(`[signer] A1 release confirmed tx=${txId}`)
    // Asked again after the broadcast: the same round is signed again, nothing new.
    expect(await ask(e.request())).toBe(arbiterCopy) // deterministic ECDSA: the same round, the same signature
    await expect(ask(e.request(round.toBase64()))).rejects.toMatchObject({ code: 'ARBITER_SIGNER_REFUSED', message: expect.stringContaining('OUTPOINT_ALREADY_SPENT') })
    expect(await e.outspend()).toMatchObject({ spent: true, txid: txId })
    console.log('REGTEST ARBITER SIGNER A1: PASS')
  })

  it('A2 + A3: signer down then restored with the same key; one signature alone never finalizes', async () => {
    const e = await disputedRelease('a2')

    // A3: neither the buyer's nor the arbiter's signature alone completes the 2-of-3.
    await expect(e.multisigProvider.finalizeRelease(e.escrow, e.psbtBase64, [e.buyerCopy])).rejects.toThrow('failed to combine/finalize')

    // A2: the signer is down. The node waits: an error, nothing broadcast, the outpoint unspent.
    const backup = `${ledgerFile}.bak`
    fs.copyFileSync(ledgerFile, backup)
    await stop()
    await expect(ask(e.request())).rejects.toMatchObject({ code: 'ARBITER_SIGNER_UNAVAILABLE' })
    expect(await e.outspend()).toMatchObject({ spent: false })

    // A signer with another seed on that address does not hold the committed key: refused by its own checks.
    await startOn(randomBytes(32).toString('hex'))
    await expect(ask(e.request())).rejects.toMatchObject({ code: 'ARBITER_SIGNER_REFUSED', message: expect.stringContaining('ARBITER_KEY_NOT_IN_SCRIPT') })
    await stop()
    expect(await e.outspend()).toMatchObject({ spent: false })

    // The same signer restored: same seed, ledger from the backup. No key change on the escrow.
    fs.copyFileSync(backup, ledgerFile)
    await startOn(SEED)
    const arbiterCopy = await ask(e.request())
    await expect(e.multisigProvider.finalizeRelease(e.escrow, e.psbtBase64, [arbiterCopy])).rejects.toThrow('failed to combine/finalize')
    expect(await e.outspend()).toMatchObject({ spent: false })
    const txId = await broadcastAndConfirm(e, arbiterCopy)
    console.log(`[signer] A2 release confirmed after restore tx=${txId} explorer=${ESPLORA_URL}`)
    console.log('REGTEST ARBITER SIGNER A2 A3: PASS')
  })

  it('A4: a decision reused on another escrow, and a round to a destination the node chose, are refused', async () => {
    const a = await disputedRelease('a4-a')
    const b = await disputedRelease('a4-b')
    // b's round and outpoint, a's valid decision: refused by the outpoint the decision names.
    await expect(ask(b.request(b.psbtBase64, a.decision))).rejects.toMatchObject({ code: 'ARBITER_SIGNER_REFUSED', message: expect.stringContaining('OUTPOINT_NOT_DECIDED') })
    // a's own decision, but the node built the round to another address: refused by the buyer's signed record.
    const attacker = bitcoin.payments.p2wpkh({ pubkey: Buffer.from(ECPair.makeRandom({ network }).publicKey), network }).address!
    const { psbtBase64: swapped } = await a.multisigProvider.buildUnsignedRelease(a.escrow, attacker)
    await expect(ask(a.request(swapped))).rejects.toMatchObject({ code: 'ARBITER_SIGNER_REFUSED', message: expect.stringContaining('DESTINATION_MISMATCH') })
    expect(await a.outspend()).toMatchObject({ spent: false })
    expect(await b.outspend()).toMatchObject({ spent: false })
    console.log('REGTEST ARBITER SIGNER A4: PASS')
  })

  const FEE = { policy: FEE_POLICY, reserve: FMAX, snapshot: FEE_SNAPSHOT }
  const signedBy = (round: string, key: ReturnType<typeof ECPair.makeRandom>) => { const p = bitcoin.Psbt.fromBase64(round, { network }); p.signInput(0, key); return p.toBase64() }
  async function confirmed(e: Awaited<ReturnType<typeof disputedRelease>>, finalize: 'finalizeRelease' | 'finalizeRefund' | 'finalizeSplit', round: string, copies: string[]) {
    const { txId } = await e.multisigProvider[finalize](e.escrow, round, copies)
    await mine(1)
    await synced()
    const tx = JSON.parse(await esplora(`/tx/${txId}`)) as { status: { confirmed: boolean }; vout: { scriptpubkey_address: string; value: number }[] }
    expect(tx.status.confirmed).toBe(true)
    expect(await e.outspend()).toMatchObject({ spent: true, txid: txId })
    return { txId, outs: tx.vout.map((o) => ({ address: o.scriptpubkey_address, value: o.value })) }
  }

  it('A5: a committed protocol fee is collected exactly; rounds that drop it or pay it elsewhere are refused', async () => {
    market.feeRate = 25 // above the committed cap: the node builds at 10 sat/vB
    try {
      const e = await disputedRelease('a5-release', undefined, FEE)
      // The same round without the fee output (by hand: the node only builds a release of the agreed amount), and the
      // node's round with the fee to another address: refused.
      const own = bitcoin.Psbt.fromBase64(e.psbtBase64, { network })
      const dropped = new bitcoin.Psbt({ network })
      dropped.addInput({ hash: e.escrow.txLockId, index: e.escrow.txLockVout, witnessUtxo: own.data.inputs[0].witnessUtxo!, witnessScript: own.data.inputs[0].witnessScript! })
      dropped.addOutput({ address: e.buyerDestination, value: own.txOutputs[0].value + own.txOutputs[1].value })
      await expect(ask(e.request(dropped.toBase64()))).rejects.toMatchObject({ message: expect.stringContaining('FEE_OUTPUT_MISSING') })
      const elsewhere = bitcoin.payments.p2wpkh({ pubkey: Buffer.from(ECPair.makeRandom({ network }).publicKey), network }).address!
      const { psbtBase64: redirected } = await e.multisigProvider.buildUnsignedRelease({ ...e.escrow, snapshotFeeCollectionAddress: elsewhere }, e.buyerDestination)
      await expect(ask(e.request(redirected))).rejects.toMatchObject({ message: expect.stringContaining('DESTINATION_MISMATCH') })
      expect(await e.outspend()).toMatchObject({ spent: false })

      // RELEASE at 10 sat/vB: buyer T - ceil(10*164), collection Fmax - (ceil(10*207) - ceil(10*164)) = 570.
      const release = await confirmed(e, 'finalizeRelease', e.psbtBase64, [e.buyerCopy, await ask(e.request())])
      expect(release.outs).toEqual([{ address: e.buyerDestination, value: SATS - 1640 }, { address: COLLECT, value: 570 }])
      console.log(`[signer] A5 release with collection confirmed tx=${release.txId}`)

      // SPLIT 10/90: fee on the seller's 90000 (900) less its own output's cost at 10 sat/vB (430) = 470 collected.
      const s = await disputedRelease('a5-split', undefined, FEE)
      const { psbtBase64: splitRound } = await s.multisigProvider.buildUnsignedSplit(s.escrow, s.buyerDestination, s.sellerDestination, 1000)
      const split = await confirmed(s, 'finalizeSplit', splitRound, [signedBy(splitRound, s.buyer), await ask(s.request(splitRound, s.decide('SPLIT', 1000)))])
      expect(split.outs).toHaveLength(3)
      expect(split.outs[2]).toEqual({ address: COLLECT, value: 470 })
      console.log(`[signer] A5 split with collection confirmed tx=${split.txId}`)
    } finally {
      market.feeRate = SHIM_FEE_SATS_PER_VBYTE
    }
    console.log('REGTEST ARBITER SIGNER A5 FEE COLLECTED: PASS')
  })

  it('A6: no collection where the committed terms give none; a collection added to a REFUND is refused', async () => {
    const e = await disputedRelease('a6-refund', undefined, FEE)
    const { psbtBase64: refundRound } = await e.multisigProvider.buildUnsignedRefund(e.escrow, e.sellerDestination)
    const refund = e.decide('REFUND')
    // The same refund with a collection taken out of the seller's output: refused.
    const r = bitcoin.Psbt.fromBase64(refundRound, { network })
    const taken = new bitcoin.Psbt({ network })
    taken.addInput({ hash: e.escrow.txLockId, index: e.escrow.txLockVout, witnessUtxo: r.data.inputs[0].witnessUtxo!, witnessScript: r.data.inputs[0].witnessScript! })
    taken.addOutput({ address: e.sellerDestination, value: r.txOutputs[0].value - BigInt(FMAX) })
    taken.addOutput({ address: COLLECT, value: BigInt(FMAX) })
    await expect(ask(e.request(taken.toBase64(), refund))).rejects.toMatchObject({ message: expect.stringContaining('FEE_NOT_AUTHORIZED') })
    const refunded = await confirmed(e, 'finalizeRefund', refundRound, [signedBy(refundRound, e.seller), await ask(e.request(refundRound, refund))])
    expect(refunded.outs).toEqual([{ address: e.sellerDestination, value: SATS + FMAX - Math.ceil(SHIM_FEE_SATS_PER_VBYTE * 164) }])
    console.log(`[signer] A6 refund without collection confirmed tx=${refunded.txId}`)

    // SPLIT 99.9/0.1: the fee on the seller's 100 sats is 1, below the committed collection dust: returned to the seller.
    const s = await disputedRelease('a6-split', undefined, FEE)
    const { psbtBase64: splitRound } = await s.multisigProvider.buildUnsignedSplit(s.escrow, s.buyerDestination, s.sellerDestination, 9990)
    const split = await confirmed(s, 'finalizeSplit', splitRound, [signedBy(splitRound, s.buyer), await ask(s.request(splitRound, s.decide('SPLIT', 9990)))])
    expect(split.outs.map((o) => o.address)).toEqual([s.buyerDestination, s.sellerDestination])
    console.log(`[signer] A6 split without collection confirmed tx=${split.txId}`)
    console.log('REGTEST ARBITER SIGNER A6 NO FEE COLLECTED: PASS')
  })
})


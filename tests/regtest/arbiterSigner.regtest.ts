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

const ECPair = ECPairFactory(ecc)
const network = bitcoin.networks.regtest
const ARBITER = 'regtest-signer-arbiter'
const SATS = 100_000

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
    seed, network: 'regtest', maxFeeSats: 20_000, ledger: fileLedger(ledgerFile),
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
  async function disputedRelease(label: string, to?: string) {
    const { multisigProvider } = require('../../src/modules/open-settlement/multisig.provider')
    const tradeId = `regtest-signer-${label}-${randomBytes(6).toString('hex')}`
    const buyer = ECPair.makeRandom({ network })
    const seller = ECPair.makeRandom({ network })
    const buyerPubkey = Buffer.from(buyer.publicKey).toString('hex')
    const sellerPubkey = Buffer.from(seller.publicKey).toString('hex')
    const { address, arbiterPubkeyHex } = await multisigProvider.getDepositAddress(tradeId, buyerPubkey, sellerPubkey)
    const txid = await wallet.pay(address, SATS)
    await waitFor('the deposit in the mempool', async () =>
      (JSON.parse(await esplora(`/address/${address}/utxo`)) as { txid: string }[]).some((u) => u.txid === txid) ? true : undefined)
    await mine(1)
    const locked = await multisigProvider.lockFunds({ tradeId, lockedAmount: (SATS / 1e8).toFixed(8), buyerPubkey, sellerPubkey, arbiterPubkey: arbiterPubkeyHex, multisigAddr: address })
    const escrow = {
      tradeId, buyerPubkey, sellerPubkey, arbiterPubkey: arbiterPubkeyHex, buyerId: 'buyer-id', sellerId: 'seller-id',
      txLockId: locked.txId, txLockVout: locked.vout, multisigAddr: address, lockedAmount: (SATS / 1e8).toFixed(8),
      status: 'DISPUTED', triggeredBy: ARBITER,
    }
    const buyerDestination = bitcoin.payments.p2wpkh({ pubkey: Buffer.from(buyer.publicKey), network }).address!
    const sellerDestination = bitcoin.payments.p2wpkh({ pubkey: Buffer.from(seller.publicKey), network }).address!
    const { psbtBase64, requiredSigners } = await multisigProvider.buildUnsignedRelease(escrow, to ?? buyerDestination)
    expect(requiredSigners).toEqual(['buyer-id'])
    const buyerCopy = bitcoin.Psbt.fromBase64(psbtBase64, { network })
    buyerCopy.signInput(0, buyer)
    const payload: AuthorityDecisionPayload = {
      disputeId: `dispute-${tradeId}`, escrowId: tradeId, appealRound: 0, authorityId: ARBITER,
      outcome: 'RELEASE', buyerBps: null, issuedAt: new Date().toISOString(), version: 2, outpoint: `${locked.txId}:${locked.vout}`,
    }
    const decision = { ...payload, signature: signAuthorityDecision(payload, authority.secretKey) }
    const record = (key: typeof buyer, role: 'BUYER' | 'SELLER', destination: string) => {
      const fields: PayoutDestinationFields = { commitmentDigest: 'ab'.repeat(32), escrowId: tradeId, role, destination, network: 'regtest' }
      return { ...fields, signerPubkey: Buffer.from(key.publicKey).toString('hex'), signature: Buffer.from(ecc.sign(payoutDestinationDigest(fields), key.privateKey!)).toString('hex') }
    }
    const payoutRecords = [record(buyer, 'BUYER', buyerDestination), record(seller, 'SELLER', sellerDestination)]
    const request = (round = psbtBase64, signed = decision) => ({
      psbtBase64: round, outpoint: { txid: locked.txId, vout: locked.vout }, arbiterId: ARBITER, decision: signed, payoutRecords,
    })
    const outspend = async () => JSON.parse(await esplora(`/tx/${locked.txId}/outspend/${locked.vout}`)) as { spent: boolean; txid?: string }
    return { multisigProvider, escrow, psbtBase64, buyerCopy: buyerCopy.toBase64(), request, outspend, buyer, decision, buyerDestination }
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
})

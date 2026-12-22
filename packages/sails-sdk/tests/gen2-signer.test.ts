import { buildGen2Policy, gen2DestinationRequest, gen2EscrowFromPolicy, gen2PublicPolicy, gen2TapleafHash, gen2ProofPsbt, gen2PossessionMessage, gen2DestinationMessage, GEN2_POSSESSION_NOTE, verifyGen2KeyPossession, verifyGen2PublicDestination, type Gen2Policy, type Gen2Role } from '../src/modules/gen2-escrow'
import { checkGen2SignedPsbt, finalizeGen2Psbt, gen2RecoveryFile } from '../src/modules/gen2-spend'
import {
  Gen2Signer, gen2AccountIndex, gen2AccountPath, outputFromPastedTx,
  type Gen2Decision, type Gen2Registration, type Gen2RegistryStore,
} from '../src/modules/gen2-signer'
import * as bitcoin from 'bitcoinjs-lib'
import { gen2SpendPsbt } from '../src/modules/gen2-spend'
import { checkEscrowSigningRequest, checkEscrowSigningReturn, verifyEscrowSigningResponse } from '../src/modules/escrow-signing'
import { gen2DepositRecordSigningRequest, gen2KeyRoundSigningRequest, gen2PolicyConfirmationSigningRequest, gen2SpendSigningRequest, type Gen2KeyProofPayloadV2, type Gen2NodeSpendRequest, type Gen2ProofPayloadV1 } from '../src/modules/gen2-escrow-verifier'
import type { EscrowSigningRequest } from '../src/modules/escrow-signing'
import { HDKey } from '@scure/bip32'
import { gen2KeyProofMessage, gen2KeyProofPsbt, gen2KeyProofSignatureValid, gen2PublicPolicyV2, verifyGen2KeyProof, GEN2_KEY_PROOF_NOTE } from '../src/modules/gen2-escrow'
import * as ecc from '@bitcoinerlab/secp256k1'

const ROLES: Gen2Role[] = ['BUYER', 'SELLER', 'ARBITER_1', 'ARBITER_2', 'ARBITER_3']
const ESCROW = 'esc_test_1'
const PAYOUT = 'bcrt1q6rz28mcfaxtmd6v789l9rrlrusdprr9pz3cppk' // regtest P2WPKH, test address
const funded = { txid: 'ab'.repeat(32), vout: 1, amountSats: 100_000n }

function memStore(): Gen2RegistryStore {
  const m = new Map<string, Gen2Registration>()
  // Atomic by construction: f runs synchronously between the read and the write (one event loop).
  return { get: async (id) => m.get(id), update: async (id, f) => { const r = f(m.get(id)); m.set(id, r); return r }, list: async () => [...m.values()] }
}
// Test seeds only: one signer per role.
const signer = (i: number, cap = 10) => new Gen2Signer(new Uint8Array(32).fill(i + 1), memStore(), { maxFeeRateSatPerVb: cap })

async function setup(cap = 10) {
  const signers = ROLES.map((_, i) => signer(i, cap))
  const x = await Promise.all(signers.map((s, i) => s.accountXpub(ESCROW, 'regtest', ROLES[i])))
  const policy = buildGen2Policy({ buyer: x[0], seller: x[1], arbiters: [x[2], x[3], x[4]] }, 'regtest')
  await Promise.all(signers.map((s, i) => s.register(ESCROW, 'regtest', ROLES[i], policy)))
  return { signers, policy }
}
const decision = (over: Partial<Gen2Decision> = {}): Gen2Decision => ({ escrowId: ESCROW, path: 'BILATERAL', funded, outputs: [{ address: PAYOUT, valueSats: 99_000n }], ...over })
const reqOf = (d: Gen2Decision, cap: number) => ({ funded: d.funded, path: d.path, outputs: d.outputs, maxFeeRateSatPerVb: cap })

describe("gen2 reference signer: account per escrow", () => {
  it("hardened account from network, role and escrow; same inputs give the same path, any change another", () => {
    expect(gen2AccountPath('regtest', 'BUYER', ESCROW)).toMatch(/^m\/48'\/1'\/\d+'\/3'$/)
    expect(gen2AccountPath('mainnet', 'BUYER', ESCROW)).toMatch(/^m\/48'\/0'\//)
    const a = gen2AccountIndex('regtest', 'BUYER', ESCROW)
    expect(a).toBe(gen2AccountIndex('regtest', 'BUYER', ESCROW))
    expect(a).toBeLessThan(2 ** 31)
    expect(new Set([a, gen2AccountIndex('regtest', 'SELLER', ESCROW), gen2AccountIndex('testnet', 'BUYER', ESCROW), gen2AccountIndex('regtest', 'BUYER', 'esc_test_2')]).size).toBe(4)
    expect(() => gen2AccountIndex('regtest', 'BUYER', 'bad id!')).toThrow('bad escrow id')
  })
})

describe("gen2 reference signer: two-step registration", () => {
  it("registers once; the same policy again is a no-op; another policy for the escrow is refused, never replaced", async () => {
    const { signers, policy } = await setup()
    await expect(signers[0].register(ESCROW, 'regtest', 'BUYER', policy)).resolves.toMatchObject({ escrowId: ESCROW, role: 'BUYER' })
    await expect(signers[0].accountXpub(ESCROW, 'regtest', 'BUYER')).rejects.toThrow('already registered')
    // Same buyer key, another seller: verifies at the buyer's role, but the escrow already has a policy.
    const other = signer(9)
    const otherSeller = await other.accountXpub(ESCROW, 'regtest', 'SELLER')
    const k = policy.keys
    const swapped: Gen2Policy = buildGen2Policy({ buyer: k[0], seller: otherSeller, arbiters: [k[2], k[3], k[4]] }, 'regtest')
    await expect(signers[0].register(ESCROW, 'regtest', 'BUYER', swapped)).rejects.toThrow('never replaced')
  })

  it("refuses a policy without this signer's own key at its role", async () => {
    const { policy } = await setup()
    await expect(signer(7).register(ESCROW, 'regtest', 'BUYER', policy)).rejects.toThrow()
  })

  it("refuses to review or sign an escrow it never registered, or a way out its role does not sign", async () => {
    const { signers } = await setup()
    await expect(signer(8).review(decision())).rejects.toThrow('not registered')
    await expect(signers[0].review(decision({ path: 'SELLER_WITH_QUORUM' }))).rejects.toThrow('does not sign this way out')
  })
})

describe("gen2 reference signer: review and sign", () => {
  it("shows amounts and fee computed here, under its own fee cap", async () => {
    const { signers } = await setup()
    const r = await signers[0].review(decision())
    expect(r).toMatchObject({ leaf: 'parties', inputSats: 100_000n, feeSats: 1_000n, maxFeeRateSatPerVb: 10, outputs: [{ address: PAYOUT, valueSats: 99_000n }] })
  })

  it("its own fee cap wins: a fee the Market would accept is refused here", async () => {
    const { signers } = await setup(1)
    await expect(signers[0].review(decision())).rejects.toThrow()
  })

  it("bilateral: buyer and seller sign only the parties' leaf; the spend finalizes", async () => {
    const { signers, policy } = await setup()
    const d = decision()
    const req = reqOf(d, 10)
    const merged = bitcoin.Psbt.fromBase64(await signers[0].sign(d), { network: bitcoin.networks.regtest })
    merged.combine(bitcoin.Psbt.fromBase64(await signers[1].sign(d), { network: bitcoin.networks.regtest }))
    const check = checkGen2SignedPsbt(merged.toBase64(), policy, 'regtest', req)
    expect(check).toMatchObject({ ok: true, complete: true, signers: ['BUYER', 'SELLER'], discarded: 0 })
    expect(() => finalizeGen2Psbt(merged.toBase64(), policy, 'regtest', req)).not.toThrow()
  })

  it("arbitral: the seller and 2 operators sign the seller's quorum leaf; one operator alone does not complete", async () => {
    const { signers, policy } = await setup()
    const d = decision({ path: 'SELLER_WITH_QUORUM' })
    const req = reqOf(d, 10)
    const merge = async (idx: number[]) => {
      const [first, ...rest] = await Promise.all(idx.map((i) => signers[i].sign(d)))
      const p = bitcoin.Psbt.fromBase64(first, { network: bitcoin.networks.regtest })
      rest.forEach((b) => p.combine(bitcoin.Psbt.fromBase64(b, { network: bitcoin.networks.regtest })))
      return p.toBase64()
    }
    expect(checkGen2SignedPsbt(await merge([1, 2]), policy, 'regtest', req)).toMatchObject({ ok: true, complete: false })
    const full = await merge([1, 2, 4])
    expect(checkGen2SignedPsbt(full, policy, 'regtest', req)).toMatchObject({ ok: true, complete: true, signers: ['SELLER', 'ARBITER_1', 'ARBITER_3'], discarded: 0 })
    expect(() => finalizeGen2Psbt(full, policy, 'regtest', req)).not.toThrow()
  })
})

describe("gen2 reference signer: one decision per escrow output for operators", () => {
  it("an operator re-signs the same decision but refuses a refund after a release of the same deposit", async () => {
    const { signers } = await setup()
    const release = decision({ path: 'SELLER_WITH_QUORUM' })
    const refund = decision({ path: 'BUYER_WITH_QUORUM' })
    await signers[2].sign(release)
    await expect(signers[2].sign(release)).resolves.toEqual(expect.any(String))
    await expect(signers[2].sign(refund)).rejects.toThrow('another decision was already signed')
    // The review that comes before the confirmation already refuses it, and still shows the decision already signed.
    await expect(signers[2].review(refund)).rejects.toThrow('another decision was already signed')
    await expect(signers[2].review(release)).resolves.toEqual(expect.objectContaining({ path: 'SELLER_WITH_QUORUM' }))
    await expect(signers[2].sign(decision({ path: 'SELLER_WITH_QUORUM', outputs: [{ address: PAYOUT, valueSats: 99_100n }] }))).rejects.toThrow('another decision')
    // Another output of the same escrow is its own decision; the parties are not bound by this rule.
    await expect(signers[2].sign(decision({ path: 'BUYER_WITH_QUORUM', funded: { ...funded, vout: 2 } }))).resolves.toEqual(expect.any(String))
    await signers[1].sign(release)
    await expect(signers[1].sign(decision())).resolves.toEqual(expect.any(String))
  })
})

describe("gen2 reference signer: recovery", () => {
  it("a restored signer (same seed, empty storage) opens the escrow's file with only the file and the pasted deposit transaction", async () => {
    const { policy } = await setup()
    const e = gen2EscrowFromPolicy(policy, 'regtest')
    const tx = new bitcoin.Transaction()
    tx.addInput(Buffer.alloc(32, 7), 0)
    tx.addOutput(Buffer.from(e.outputScript, 'hex'), 100_000n)
    const real = { txid: tx.getId(), vout: 0, amountSats: 100_000n }
    const file = gen2RecoveryFile(policy, 'regtest', 'SELLER', real, ESCROW)
    const restored = signer(1)
    await expect(restored.openRecovery(file, tx.toHex(), 'regtest')).resolves.toMatchObject({ ok: true, escrowId: ESCROW, role: 'SELLER' })
    // Another transaction pasted: refused (txid does not match the file's outpoint).
    const other = new bitcoin.Transaction(); other.addInput(Buffer.alloc(32, 8), 0); other.addOutput(Buffer.from(e.outputScript, 'hex'), 100_000n)
    await expect(restored.openRecovery(file, other.toHex(), 'regtest')).resolves.toMatchObject({ ok: false })
    // Another seed at the same role: refused.
    await expect(signer(6).openRecovery(file, tx.toHex(), 'regtest')).resolves.toMatchObject({ ok: false })
    expect(outputFromPastedTx('zz', real.txid, 0)).toBeNull()
    expect(outputFromPastedTx(tx.toHex(), real.txid, 5)).toBeNull()
  })
})

describe("gen2 reference signer: flows without any Sails service", () => {
  const depositFor = (policy: Gen2Policy, extra = false) => {
    const e = gen2EscrowFromPolicy(policy, 'regtest')
    const tx = new bitcoin.Transaction()
    tx.addInput(Buffer.alloc(32, 9), 0)
    tx.addOutput(Buffer.from(e.outputScript, 'hex'), 100_000n)
    if (extra) tx.addOutput(Buffer.from(e.outputScript, 'hex'), 5_000n)
    return tx
  }

  it("records the deposit once and returns the recovery file; refuses a transaction that does not pay the escrow once", async () => {
    const { signers, policy } = await setup()
    const tx = depositFor(policy)
    const { funded, recoveryFile } = await signers[1].recordDeposit(ESCROW, tx.toHex())
    expect(funded).toEqual({ txid: tx.getId(), vout: 0, amountSats: 100_000n })
    expect(JSON.parse(recoveryFile)).toMatchObject({ escrowId: ESCROW, role: 'SELLER' })
    await expect(signers[1].recordDeposit(ESCROW, tx.toHex())).resolves.toBeTruthy()
    await expect(signers[1].recordDeposit(ESCROW, depositFor(policy, true).toHex())).rejects.toThrow('more than once')
    const other = new bitcoin.Transaction(); other.addInput(Buffer.alloc(32, 1), 0); other.addOutput(Buffer.from('0014' + '11'.repeat(20), 'hex'), 1n)
    await expect(signers[1].recordDeposit(ESCROW, other.toHex())).rejects.toThrow('does not pay this escrow')
    const second = new bitcoin.Transaction(); second.addInput(Buffer.alloc(32, 2), 0); second.addOutput(Buffer.from(gen2EscrowFromPolicy(policy, 'regtest').outputScript, 'hex'), 100_000n)
    await expect(signers[1].recordDeposit(ESCROW, second.toHex())).rejects.toThrow('another deposit')
  })

  it("restored seller (seed + file + pasted deposit) and buyer exchange PSBT files; the joined PSBT gives the transaction to broadcast", async () => {
    const { signers, policy } = await setup()
    const tx = depositFor(policy)
    const { recoveryFile } = await signers[1].recordDeposit(ESCROW, tx.toHex())
    await signers[0].recordDeposit(ESCROW, tx.toHex())
    const restored = signer(1)
    await expect(restored.restore(recoveryFile, tx.toHex(), 'regtest')).resolves.toMatchObject({ escrowId: ESCROW, role: 'SELLER' })
    const funded = { txid: tx.getId(), vout: 0, amountSats: 100_000n }
    const sellerPsbt = await restored.sign({ escrowId: ESCROW, path: 'BILATERAL', funded, outputs: [{ address: PAYOUT, valueSats: 99_000n }] })
    // The buyer reads the decision from the received PSBT, reviews it and signs the same transaction.
    const d = await signers[0].decisionFromPsbt(sellerPsbt, ESCROW)
    expect(d).toMatchObject({ path: 'BILATERAL', outputs: [{ address: PAYOUT, valueSats: 99_000n }] })
    const buyerPsbt = await signers[0].sign(d)
    const half = await restored.combine([sellerPsbt], ESCROW)
    expect(half).toMatchObject({ complete: false, signers: ['SELLER'] })
    const done = await restored.combine([sellerPsbt, buyerPsbt], ESCROW)
    expect(done).toMatchObject({ complete: true, signers: ['BUYER', 'SELLER'] })
    const final = bitcoin.Transaction.fromHex((done as { txHex: string }).txHex)
    expect(final.ins[0].witness).toHaveLength(4)
  })

  it("refuses a received PSBT that its decision does not allow, or above this signer's own fee cap", async () => {
    const { signers, policy } = await setup()
    const tx = depositFor(policy)
    await signers[0].recordDeposit(ESCROW, tx.toHex())
    await signers[1].recordDeposit(ESCROW, tx.toHex())
    const funded = { txid: tx.getId(), vout: 0, amountSats: 100_000n }
    const good = await signers[1].sign({ escrowId: ESCROW, path: 'BILATERAL', funded, outputs: [{ address: PAYOUT, valueSats: 99_000n }] })
    const p = bitcoin.Psbt.fromBase64(good, { network: bitcoin.networks.regtest })
    delete (p.data.inputs[0] as { tapScriptSig?: unknown }).tapScriptSig
    p.setLocktime(5)
    await expect(signers[0].decisionFromPsbt(p.toBase64(), ESCROW)).rejects.toThrow('not the one its decision allows')
    const strict = new Gen2Signer(new Uint8Array(32).fill(1), memStore(), { maxFeeRateSatPerVb: 1 })
    await strict.restore(gen2RecoveryFile(policy, 'regtest', 'BUYER', funded, ESCROW), tx.toHex(), 'regtest')
    await expect(strict.decisionFromPsbt(good, ESCROW)).rejects.toThrow('cap')
    await expect(signer(8).decisionFromPsbt(good, ESCROW)).rejects.toThrow('not registered')
  })
})

describe("gen2 reference signer: release requests from the Market (signing envelope, public policy)", () => {
  async function funded5(buyerCap = 10) {
    const { signers, policy } = await setup()
    const pub = gen2PublicPolicy(policy, 'regtest')
    const e = gen2EscrowFromPolicy(policy, 'regtest')
    const tx = new bitcoin.Transaction()
    tx.addInput(Buffer.alloc(32, 9), 0)
    tx.addOutput(Buffer.from(e.outputScript, 'hex'), 100_000n)
    for (const s of signers) await s.recordDeposit(ESCROW, tx.toHex())
    const dep = { txid: tx.getId(), vout: 0, amountSats: 100_000n }
    // The buyer's signed payout address for this deposit (its account's /0/0 key on the parties' leaf), as the node keeps it.
    const toSign = gen2DestinationRequest({ network: 'regtest', escrowId: ESCROW, role: 'BUYER', funded: { txid: dep.txid, vout: 0 }, address: PAYOUT }, e).toSign
    const leafHash = gen2TapleafHash(Buffer.from(e.leaves.buyerSeller, 'hex'))
    const buyerKey = HDKey.fromMasterSeed(new Uint8Array(32).fill(1)).derive(gen2AccountPath('regtest', 'BUYER', ESCROW)).deriveChild(0).deriveChild(0)
    const signature = Buffer.from(ecc.signSchnorr(toSign.hashForWitnessV1(0, [Buffer.from(e.outputScript, 'hex')], [1n], bitcoin.Transaction.SIGHASH_DEFAULT, leafHash), buyerKey.privateKey!)).toString('hex')
    const psbt = gen2SpendPsbt(policy, 'regtest', { funded: dep, path: 'BILATERAL', outputs: [{ address: PAYOUT, valueSats: 99_000n }], maxFeeRateSatPerVb: 10 })
    const node: Gen2NodeSpendRequest = {
      escrowId: ESCROW, kind: 'RELEASE', path: 'BILATERAL', txid: bitcoin.Transaction.fromBuffer(bitcoin.Psbt.fromBase64(psbt).data.getTransaction()).getId(), psbt,
      funded: { txid: dep.txid, vout: 0, amountSats: '100000' }, destination: { role: 'BUYER', address: PAYOUT, signature },
    }
    const request = (over: Partial<Gen2NodeSpendRequest> = {}) => gen2SpendSigningRequest({ ...node, ...over }, pub, 'regtest', { expiresAt: '2999-01-01T00:00:00Z', returnTo: 'https://market.example/trade/t-1' })
    const buyer = new Gen2Signer(new Uint8Array(32).fill(1), memStore(), { maxFeeRateSatPerVb: buyerCap })
    return { signers, buyer, request, pub, policy, dep }
  }

  it("cooperative release: buyer then seller answer from the public policy alone; each answer passes the Market's check and the joined PSBT is final", async () => {
    const { signers, buyer, request } = await funded5()
    const toBuyer = request()
    await expect(buyer.reviewRequest(toBuyer)).resolves.toMatchObject({ escrowId: ESCROW, role: 'BUYER', path: 'BILATERAL', feeSats: 1_000n, operation: 'RELEASE', payee: { role: 'BUYER', address: PAYOUT } })
    const a = await buyer.signRequest(toBuyer)
    expect(verifyEscrowSigningResponse(toBuyer, a)).toEqual({ ok: true })
    const toSeller = request({ psbt: a.payload!.psbt })
    const b = await signers[1].signRequest(toSeller)
    expect(verifyEscrowSigningResponse(toSeller, b)).toEqual({ ok: true })
    await expect(signers[1].combine([b.payload!.psbt], ESCROW)).resolves.toMatchObject({ complete: true, signers: ['BUYER', 'SELLER'] })
  })

  it("cooperative refund: the seller reviews and signs a REFUND that pays the seller at the address the seller signed; the buyer's key is refused as payee", async () => {
    const { signers, request, pub, policy, dep } = await funded5()
    const e = gen2EscrowFromPolicy(policy, 'regtest')
    const toSign = gen2DestinationRequest({ network: 'regtest', escrowId: ESCROW, role: 'SELLER', funded: { txid: dep.txid, vout: 0 }, address: PAYOUT }, e).toSign
    const leafHash = gen2TapleafHash(Buffer.from(e.leaves.buyerSeller, 'hex'))
    const sellerKey = HDKey.fromMasterSeed(new Uint8Array(32).fill(2)).derive(gen2AccountPath('regtest', 'SELLER', ESCROW)).deriveChild(0).deriveChild(0)
    const signature = Buffer.from(ecc.signSchnorr(toSign.hashForWitnessV1(0, [Buffer.from(e.outputScript, 'hex')], [1n], bitcoin.Transaction.SIGHASH_DEFAULT, leafHash), sellerKey.privateKey!)).toString('hex')
    const psbt = gen2SpendPsbt(policy, 'regtest', { funded: dep, path: 'BILATERAL', outputs: [{ address: PAYOUT, valueSats: 99_000n }], maxFeeRateSatPerVb: 10 })
    const refund = gen2SpendSigningRequest({
      escrowId: ESCROW, kind: 'REFUND', path: 'BILATERAL', txid: bitcoin.Transaction.fromBuffer(bitcoin.Psbt.fromBase64(psbt).data.getTransaction()).getId(), psbt,
      funded: { txid: dep.txid, vout: 0, amountSats: '100000' }, destination: { role: 'SELLER', address: PAYOUT, signature },
    }, pub, 'regtest', { expiresAt: '2999-01-01T00:00:00Z', returnTo: 'https://market.example/trade/t-1' })
    await expect(signers[1].reviewRequest(refund)).resolves.toMatchObject({ role: 'SELLER', path: 'BILATERAL', operation: 'REFUND', payee: { role: 'SELLER', address: PAYOUT } })
    const answer = await signers[1].signRequest(refund)
    expect(verifyEscrowSigningResponse(refund, answer)).toEqual({ ok: true })
    await expect(signers[1].reviewRequest({ ...refund, operation: 'RELEASE' })).rejects.toThrow('a RELEASE pays the buyer, not the seller')
  })

  it("a refund is refused when it is labeled for a buyer payout, or pays another address or another outpoint than the seller signed", async () => {
    const { signers, buyer, request, pub, policy, dep } = await funded5()
    const e = gen2EscrowFromPolicy(policy, 'regtest')
    const OTHER = bitcoin.payments.p2wpkh({ hash: Buffer.alloc(20, 5), network: bitcoin.networks.regtest }).address!
    const leafHash = gen2TapleafHash(Buffer.from(e.leaves.buyerSeller, 'hex'))
    const sellerKey = HDKey.fromMasterSeed(new Uint8Array(32).fill(2)).derive(gen2AccountPath('regtest', 'SELLER', ESCROW)).deriveChild(0).deriveChild(0)
    const signFor = (address: string, vout: number) => {
      const toSign = gen2DestinationRequest({ network: 'regtest', escrowId: ESCROW, role: 'SELLER', funded: { txid: dep.txid, vout }, address }, e).toSign
      return Buffer.from(ecc.signSchnorr(toSign.hashForWitnessV1(0, [Buffer.from(e.outputScript, 'hex')], [1n], bitcoin.Transaction.SIGHASH_DEFAULT, leafHash), sellerKey.privateKey!)).toString('hex')
    }
    const refundFor = (over: { destAddress?: string; signedFor?: { address: string; vout: number }; outputAddress?: string }) => {
      const psbt = gen2SpendPsbt(policy, 'regtest', { funded: dep, path: 'BILATERAL', outputs: [{ address: over.outputAddress ?? PAYOUT, valueSats: 99_000n }], maxFeeRateSatPerVb: 10 })
      const signed = over.signedFor ?? { address: PAYOUT, vout: 0 }
      return gen2SpendSigningRequest({
        escrowId: ESCROW, kind: 'REFUND', path: 'BILATERAL', txid: bitcoin.Transaction.fromBuffer(bitcoin.Psbt.fromBase64(psbt).data.getTransaction()).getId(), psbt,
        funded: { txid: dep.txid, vout: 0, amountSats: '100000' }, destination: { role: 'SELLER', address: over.destAddress ?? PAYOUT, signature: signFor(signed.address, signed.vout) },
      }, pub, 'regtest', { expiresAt: '2999-01-01T00:00:00Z', returnTo: 'https://market.example/trade/t-1' })
    }
    // (a) a release that pays the buyer, labeled as a refund
    await expect(buyer.reviewRequest({ ...request(), operation: 'REFUND' })).rejects.toThrow('a REFUND pays the seller, not the buyer')
    // (b) the address in the request is not the one the seller signed; the outpoint the seller signed is not this deposit; the spend pays a third address
    await expect(signers[1].reviewRequest(refundFor({ destAddress: OTHER }))).rejects.toThrow('was not authorized by the seller for this deposit')
    await expect(signers[1].reviewRequest(refundFor({ signedFor: { address: PAYOUT, vout: 1 } }))).rejects.toThrow('was not authorized by the seller for this deposit')
    await expect(signers[1].reviewRequest(refundFor({ outputAddress: OTHER }))).rejects.toThrow("pays someone other than the seller's authorized address")
    await expect(signers[1].signRequest(refundFor({ destAddress: OTHER }))).rejects.toThrow()
  })

  /** A dispute decision's spend as the node asks for it: the favoured party's quorum way out, paying its signed address. */
  async function decided(kind: 'RELEASE' | 'REFUND', over: { path?: Gen2NodeSpendRequest['path']; fundedTxid?: string } = {}) {
    const f = await funded5()
    const e = gen2EscrowFromPolicy(f.policy, 'regtest')
    const payee = kind === 'RELEASE' ? 'BUYER' as const : 'SELLER' as const
    const path = over.path ?? (kind === 'RELEASE' ? 'BUYER_WITH_QUORUM' : 'SELLER_WITH_QUORUM')
    const toSign = gen2DestinationRequest({ network: 'regtest', escrowId: ESCROW, role: payee, funded: { txid: f.dep.txid, vout: 0 }, address: PAYOUT }, e).toSign
    const leafHash = gen2TapleafHash(Buffer.from(e.leaves.buyerSeller, 'hex'))
    const key = HDKey.fromMasterSeed(new Uint8Array(32).fill(payee === 'BUYER' ? 1 : 2)).derive(gen2AccountPath('regtest', payee, ESCROW)).deriveChild(0).deriveChild(0)
    const signature = Buffer.from(ecc.signSchnorr(toSign.hashForWitnessV1(0, [Buffer.from(e.outputScript, 'hex')], [1n], bitcoin.Transaction.SIGHASH_DEFAULT, leafHash), key.privateKey!)).toString('hex')
    const spent = over.fundedTxid ? { ...f.dep, txid: over.fundedTxid } : f.dep
    const psbt = gen2SpendPsbt(f.policy, 'regtest', { funded: spent, path, outputs: [{ address: PAYOUT, valueSats: 99_000n }], maxFeeRateSatPerVb: 10 })
    const req = gen2SpendSigningRequest({
      escrowId: ESCROW, kind, path, txid: bitcoin.Transaction.fromBuffer(bitcoin.Psbt.fromBase64(psbt).data.getTransaction()).getId(), psbt,
      funded: { txid: f.dep.txid, vout: 0, amountSats: '100000' }, destination: { role: payee, address: PAYOUT, signature },
    }, f.pub, 'regtest', { expiresAt: '2999-01-01T00:00:00Z', returnTo: 'https://market.example/trade/t-1' })
    return { ...f, req, path, decision: decision({ path, funded: f.dep }) }
  }

  it.each([
    ['RELEASE', 0, 'BUYER', 'BUYER_WITH_QUORUM'],
    ['REFUND', 1, 'SELLER', 'SELLER_WITH_QUORUM'],
  ] as const)("a %s by dispute decision: the favoured party signs its quorum way out from the Market request; with two operators the spend is complete, without the other party", async (kind, i, role, path) => {
    const { signers, req, decision: d } = await decided(kind)
    expect(checkEscrowSigningRequest(req)).toEqual({ ok: true })
    await expect(signers[i].reviewRequest(req)).resolves.toMatchObject({ role, path, operation: kind, payee: { role, address: PAYOUT } })
    const answer = await signers[i].signRequest(req)
    expect(verifyEscrowSigningResponse(req, answer)).toEqual({ ok: true })
    // The operators sign the same transaction on their own (the received-PSBT flow); the parties' other key never signs.
    const op1 = await signers[2].sign(d)
    const op2 = await signers[3].sign(d)
    const joined = await signers[i].combine([answer.payload!.psbt, op1, op2], ESCROW)
    expect(joined).toMatchObject({ complete: true })
    expect([...joined.signers].sort()).toEqual([role, 'ARBITER_1', 'ARBITER_2'].sort())
  })

  it("the losing party is refused before any key of its signer is derived (registered), and by its role when not registered", async () => {
    const { signers, req } = await decided('RELEASE') // the buyer is favoured
    // This signer's keys come only from its seed by path (HDKey.derive) through account(); neither runs. (The envelope check
    // still derives the policy's public keys from its xpubs: public data, not this signer's keys.)
    const derive = jest.spyOn(HDKey.prototype, 'derive')
    const account = jest.spyOn(Gen2Signer.prototype as unknown as { account: () => unknown }, 'account')
    try {
      await expect(signers[1].reviewRequest(req)).rejects.toThrow("your role does not sign this decision's way out")
      await expect(signers[1].signRequest(req)).rejects.toThrow("your role does not sign this decision's way out")
      expect(account).not.toHaveBeenCalled()
      expect(derive).not.toHaveBeenCalled()
    } finally {
      derive.mockRestore()
      account.mockRestore()
    }
    const unregisteredSeller = new Gen2Signer(new Uint8Array(32).fill(2), memStore(), { maxFeeRateSatPerVb: 10 })
    await expect(unregisteredSeller.signRequest(req)).rejects.toThrow("your role does not sign this decision's way out")
    const { signers: s2, req: refund } = await decided('REFUND') // the seller is favoured
    await expect(s2[0].signRequest(refund)).rejects.toThrow("your role does not sign this decision's way out")
  })

  it("a role that is not the favoured party (an operator) gets no signature from a Market request on a decision's way out", async () => {
    const { signers, req, request } = await decided('RELEASE')
    for (const operator of [signers[2], signers[3], signers[4]]) {
      await expect(operator.reviewRequest(req)).rejects.toThrow("your role does not sign this decision's way out")
      await expect(operator.signRequest(req)).rejects.toThrow("your role does not sign this decision's way out")
      await expect(operator.reviewRequest(request())).rejects.toThrow('your key is not a party in this escrow')
    }
  })

  it("a swapped decision is refused by the one way-out rule, on the screen's check and in the signer: a release by the seller's quorum, a refund by the buyer's", async () => {
    const swappedRelease = (await decided('RELEASE', { path: 'SELLER_WITH_QUORUM' }))
    expect(checkEscrowSigningRequest(swappedRelease.req)).toEqual({ ok: false, reason: 'a RELEASE does not leave by the SELLER_WITH_QUORUM way out' })
    await expect(swappedRelease.signers[0].signRequest(swappedRelease.req)).rejects.toThrow('a RELEASE does not leave by the SELLER_WITH_QUORUM way out')
    await expect(swappedRelease.signers[1].signRequest(swappedRelease.req)).rejects.toThrow('does not leave by')
    const swappedRefund = (await decided('REFUND', { path: 'BUYER_WITH_QUORUM' }))
    expect(checkEscrowSigningRequest(swappedRefund.req)).toEqual({ ok: false, reason: 'a REFUND does not leave by the BUYER_WITH_QUORUM way out' })
    await expect(swappedRefund.signers[0].signRequest(swappedRefund.req)).rejects.toThrow('does not leave by')
    // The trade page's return check (checkEscrowSigningReturn, used by TradeReturn.tsx) refuses an answer whose stored
    // request has the way out swapped, even when the answer carries a valid signature for the right one.
    const ok = await decided('RELEASE')
    const answer = await ok.signers[0].signRequest(ok.req)
    const swapped = { ...ok.req, payload: { ...ok.req.payload, path: 'SELLER_WITH_QUORUM' as const } }
    const page = { origin: 'https://market.example', path: '/trade/t-1', escrowId: ESCROW, roundId: ok.req.roundId, operation: 'RELEASE' as const }
    expect(checkEscrowSigningReturn(ok.req, answer, page)).toEqual({ ok: true })
    expect(checkEscrowSigningReturn(swapped, answer, page).ok).toBe(false)
    // The payee still follows the operation: a release request naming the seller as payee is refused as before.
    const { signers, req } = await decided('RELEASE')
    await expect(signers[0].signRequest({ ...req, operation: 'REFUND' })).rejects.toThrow()
  })

  it("a decision's spend of another outpoint than the deposit is refused", async () => {
    const { signers, req } = await decided('RELEASE', { fundedTxid: 'ab'.repeat(32) })
    expect(checkEscrowSigningRequest(req).ok).toBe(false)
    await expect(signers[0].signRequest(req)).rejects.toThrow()
  })

  it("never offers a release it cannot vouch for: another chain or network, expired, relabeled, not a cooperative release, not a party, above its own fee cap, signed twice", async () => {
    const { signers, buyer, request } = await funded5()
    const ok = request()
    await expect(buyer.reviewRequest({ ...ok, chain: 'liquid' })).rejects.toThrow('not for a Bitcoin escrow')
    await expect(buyer.reviewRequest({ ...ok, network: 'testnet' })).rejects.toThrow('unknown network')
    await expect(buyer.reviewRequest({ ...ok, expiresAt: '2020-01-01T00:00:00Z' })).rejects.toThrow('the request has expired')
    await expect(buyer.reviewRequest({ ...ok, operation: 'REFUND' })).rejects.toThrow('a REFUND pays the seller, not the buyer')
    await expect(buyer.reviewRequest({ ...ok, payload: { ...ok.payload, payee: { ...ok.payload.payee, signature: '00'.repeat(64) } } })).rejects.toThrow('not authorized by the buyer')
    await expect(signers[2].reviewRequest(ok)).rejects.toThrow('your key is not a party in this escrow')
    const lowCap = (await funded5(5)).buyer
    await expect(lowCap.reviewRequest(ok)).rejects.toThrow('above the cap set in this signer')
    const once = await buyer.signRequest(ok)
    await expect(buyer.signRequest(request({ psbt: once.payload!.psbt }))).rejects.toThrow('already carries your signature')
  })
})

describe("gen2 reference signer: proof requests from the Market (key possession, payout address)", () => {
  const ORIGIN = { fingerprint: '00000000', path: 'm' }
  const CHALLENGE = '76'.repeat(32)
  const FUNDED = { txid: 'cd'.repeat(32), vout: 0 }
  const expiresAt = '2999-01-01T00:00:00Z'
  function possession(policy: Gen2Policy, role: Gen2Role): EscrowSigningRequest<Gen2ProofPayloadV1> {
    const pub = gen2PublicPolicy(policy, 'regtest')
    const message = gen2PossessionMessage({ network: 'regtest', escrowId: ESCROW, role, challenge: CHALLENGE }, gen2EscrowFromPolicy(policy, 'regtest'))
    return { envelope: 1, chain: 'bitcoin', network: 'regtest', escrowId: ESCROW, roundId: CHALLENGE, operation: 'KEY_POSSESSION', payloadVersion: 1, expiresAt,
      payload: { psbt: gen2ProofPsbt(pub, 'regtest', role, { message, opReturnNote: GEN2_POSSESSION_NOTE }, ORIGIN), policy: pub, role, message, opReturnNote: GEN2_POSSESSION_NOTE, challenge: CHALLENGE } }
  }
  function destination(policy: Gen2Policy, role: 'BUYER' | 'SELLER'): EscrowSigningRequest<Gen2ProofPayloadV1> {
    const pub = gen2PublicPolicy(policy, 'regtest')
    const message = gen2DestinationMessage({ network: 'regtest', escrowId: ESCROW, role, funded: FUNDED, address: PAYOUT }, gen2EscrowFromPolicy(policy, 'regtest'))
    const opReturnNote = `Sails payout to ${PAYOUT}`
    return { envelope: 1, chain: 'bitcoin', network: 'regtest', escrowId: ESCROW, roundId: `${FUNDED.txid}:${FUNDED.vout}`, operation: 'PAYOUT_DESTINATION', payloadVersion: 1, expiresAt,
      payload: { psbt: gen2ProofPsbt(pub, 'regtest', role, { message, opReturnNote }, ORIGIN), policy: pub, role, message, opReturnNote, funded: FUNDED, address: PAYOUT } }
  }
  const sigOf = (b64: string) => Buffer.from(bitcoin.Psbt.fromBase64(b64).data.inputs[0].tapScriptSig![0].signature).toString('hex')

  it("a party and an operator answer key possession; the Market's check and the node's own check both accept it", async () => {
    const { signers, policy } = await setup()
    for (const i of [0, 2]) {
      const r = possession(policy, ROLES[i])
      await expect(signers[i].reviewProof(r)).resolves.toMatchObject({ escrowId: ESCROW, role: ROLES[i], operation: 'KEY_POSSESSION' })
      const a = await signers[i].signProof(r)
      expect(verifyEscrowSigningResponse(r, a)).toEqual({ ok: true })
      expect(await verifyGen2KeyPossession({ network: 'regtest', escrowId: ESCROW, role: ROLES[i], challenge: CHALLENGE }, sigOf(a.payload!.psbt), gen2EscrowFromPolicy(policy, 'regtest'), () => true)).toBe(true)
    }
  })

  it("the seller authorizes its payout address for one deposit; the signature is the one the spend request later carries", async () => {
    const { signers, policy } = await setup()
    const r = destination(policy, 'SELLER')
    await expect(signers[1].reviewProof(r)).resolves.toEqual({ escrowId: ESCROW, network: 'regtest', role: 'SELLER', operation: 'PAYOUT_DESTINATION', address: PAYOUT, funded: FUNDED })
    const a = await signers[1].signProof(r)
    expect(verifyEscrowSigningResponse(r, a)).toEqual({ ok: true })
    expect(verifyGen2PublicDestination({ network: 'regtest', escrowId: ESCROW, role: 'SELLER', funded: FUNDED, address: PAYOUT }, sigOf(a.payload!.psbt), gen2PublicPolicy(policy, 'regtest'))).toBe(true)
  })

  it("refuses a proof for another role's key, an altered text, a spend sent as a proof and a proof it already signed", async () => {
    const { signers, policy } = await setup()
    await expect(signers[0].reviewProof(destination(policy, 'SELLER'))).rejects.toThrow('your key is not at this role in this escrow')
    const r = possession(policy, 'BUYER')
    await expect(signers[0].reviewProof({ ...r, payload: { ...r.payload, message: r.payload.message + ' ' } })).rejects.toThrow('the proof text is not the one for this escrow and operation')
    await expect(signers[0].reviewProof({ ...r, operation: 'RELEASE' })).rejects.toThrow('this is not a proof request')
    const once = await signers[0].signProof(r)
    await expect(signers[0].signProof({ ...r, payload: { ...r.payload, psbt: once.payload!.psbt } })).rejects.toThrow('already carries a signature')
  })
})

describe("gen2 reference signer: registration without an account xpub (version 2)", () => {
  const ESC = 'esc_v2_1'
  const registrationRequest = (role: Gen2Role, slot: 0 | 2, key: string, challenge = '3c'.repeat(32)): EscrowSigningRequest<Gen2KeyProofPayloadV2> => {
    const f = { network: 'regtest' as const, escrowId: ESC, role, slot, key, challenge }
    return {
      envelope: 1, chain: 'bitcoin', network: 'regtest', escrowId: ESC, roundId: challenge, operation: 'KEY_POSSESSION', payloadVersion: 2,
      payload: { psbt: gen2KeyProofPsbt(f, { fingerprint: '00000000', path: 'm' }), role, slot, key, message: gen2KeyProofMessage(f), opReturnNote: GEN2_KEY_PROOF_NOTE, challenge },
      expiresAt: new Date(Date.now() + 600_000).toISOString(),
    }
  }
  /** Five signers give their two leaf keys, each proved through a registration request; the node's policy is then registered by all. */
  async function setupV2() {
    const signers = ROLES.map((_, i) => signer(i))
    const keys = await Promise.all(signers.map((s, i) => s.leafKeys(ESC, 'regtest', ROLES[i])))
    for (const [i, s] of signers.entries()) for (const slot of [0, 2] as const) {
      const req = registrationRequest(ROLES[i], slot, keys[i][slot === 0 ? 0 : 1])
      const answer = await s.signKeyRegistration(req)
      expect(verifyEscrowSigningResponse(req, answer)).toEqual({ ok: true })
    }
    const pub = gen2PublicPolicyV2('regtest', { buyer: keys[0], seller: keys[1], arbiters: [keys[2], keys[3], keys[4]] })
    await Promise.all(signers.map((s, i) => s.registerPublic(ESC, 'regtest', ROLES[i], pub)))
    return { signers, keys, pub }
  }
  const depositFor = (outputScript: string) => {
    const tx = new bitcoin.Transaction()
    tx.addInput(Buffer.alloc(32, 7), 0)
    tx.addOutput(Buffer.from(outputScript, 'hex'), 100_000n)
    return tx
  }

  it("gives its two leaf keys and answers each key registration request; the node's own check accepts the signature", async () => {
    const s = signer(1)
    const [k0, k2] = await s.leafKeys(ESC, 'regtest', 'SELLER')
    expect(k0).not.toBe(k2)
    const req = registrationRequest('SELLER', 2, k2)
    expect(await s.reviewKeyRegistration(req)).toEqual({ escrowId: ESC, network: 'regtest', role: 'SELLER', slot: 2, key: k2 })
    const answer = await s.signKeyRegistration(req)
    const sig = bitcoin.Psbt.fromBase64(answer.payload!.psbt).data.inputs[0].tapScriptSig![0]
    expect(await verifyGen2KeyProof({ network: 'regtest', escrowId: ESC, role: 'SELLER', slot: 2, key: k2, challenge: '3c'.repeat(32) }, Buffer.from(sig.signature).toString('hex'), () => true)).toBe(true)
  })

  it("refuses another slot's or role's key, someone else's key, a version-1 proof sent as registration, and an escrow already registered", async () => {
    const s = signer(1)
    const [k0, k2] = await s.leafKeys(ESC, 'regtest', 'SELLER')
    await expect(s.reviewKeyRegistration(registrationRequest('SELLER', 0, k2))).rejects.toThrow('your key is not at this role and slot in this escrow')
    await expect(s.reviewKeyRegistration(registrationRequest('BUYER', 0, k0))).rejects.toThrow('your key is not at this role and slot in this escrow')
    const [other] = await signer(6).leafKeys(ESC, 'regtest', 'SELLER')
    await expect(s.reviewKeyRegistration(registrationRequest('SELLER', 0, other))).rejects.toThrow('your key is not at this role and slot in this escrow')
    await expect(s.reviewKeyRegistration({ ...registrationRequest('SELLER', 0, k0), payloadVersion: 1 })).rejects.toThrow('not a key registration request')
    const { signers } = await setupV2()
    await expect(signers[1].reviewKeyRegistration(registrationRequest('SELLER', 0, k0))).rejects.toThrow('already registered')
  })

  it("registers the version-2 policy only with its own keys at its role, never a version-1 one, never replaced", async () => {
    const { signers, pub } = await setupV2()
    expect(await signers[0].registerPublic(ESC, 'regtest', 'BUYER', pub)).toMatchObject({ outputScript: pub.outputScript })
    await expect(signer(7).registerPublic(ESC, 'regtest', 'BUYER', pub)).rejects.toThrow()
    const { policy: v1 } = await setup()
    await expect(signer(8).registerPublic(ESCROW, 'regtest', 'BUYER', gen2PublicPolicy(v1, 'regtest'))).rejects.toThrow('not built from leaf keys')
  })

  it("the version-3 recovery file restores the same escrow on an empty signer from the seed, the file and the pasted deposit alone, and it spends", async () => {
    const { signers, pub } = await setupV2()
    const tx = depositFor(pub.outputScript)
    const { recoveryFile } = await signers[1].recordDeposit(ESC, tx.toHex())
    expect(JSON.parse(recoveryFile)).toMatchObject({ version: 3, escrowId: ESC, role: 'SELLER', outputScript: pub.outputScript })
    await signers[0].recordDeposit(ESC, tx.toHex())
    // No node, no Market, no xpub: a fresh signer with the same seed and empty storage.
    const restored = signer(1)
    const r = await restored.restore(recoveryFile, tx.toHex(), 'regtest')
    expect(r).toMatchObject({ escrowId: ESC, role: 'SELLER', outputScript: pub.outputScript, address: pub.address })
    const funded = { txid: tx.getId(), vout: 0, amountSats: 100_000n }
    const sellerPsbt = await restored.sign({ escrowId: ESC, path: 'BILATERAL', funded, outputs: [{ address: PAYOUT, valueSats: 99_000n }] })
    const buyerPsbt = await signers[0].sign(await signers[0].decisionFromPsbt(sellerPsbt, ESC))
    const done = await restored.combine([sellerPsbt, buyerPsbt], ESC)
    expect(done).toMatchObject({ complete: true, signers: ['BUYER', 'SELLER'] })
    expect(bitcoin.Transaction.fromHex((done as { txHex: string }).txHex).ins[0].witness).toHaveLength(4)
    // Another seed cannot open the file: its keys are not at the file's role.
    await expect(signer(6).restore(recoveryFile, tx.toHex(), 'regtest')).rejects.toThrow('your key is not at your role in this policy')
  })
})

describe("gen2 reference signer: the signet rehearsal names its network explicitly (tb1 never proves it)", () => {
  const ESC = 'esc_signet_1'
  it("signet keys, proofs and the recovery file are bound to 'signet': never the testnet escrow, never opened as testnet", async () => {
    const s = signer(1)
    const [s0, s2] = await s.leafKeys(ESC, 'signet', 'SELLER')
    const [t0] = await signer(1).leafKeys(ESC, 'testnet', 'SELLER')
    expect(s0).not.toBe(t0) // the account depends on the network name
    // A key registration proof for signet does not verify as testnet.
    const f = { network: 'signet' as const, escrowId: ESC, role: 'SELLER' as const, slot: 2 as const, key: s2, challenge: '5e'.repeat(32) }
    const req: EscrowSigningRequest<Gen2KeyProofPayloadV2> = {
      envelope: 1, chain: 'bitcoin', network: 'signet', escrowId: ESC, roundId: f.challenge, operation: 'KEY_POSSESSION', payloadVersion: 2,
      payload: { psbt: gen2KeyProofPsbt(f, { fingerprint: '00000000', path: 'm' }), role: 'SELLER', slot: 2, key: s2, message: gen2KeyProofMessage(f), opReturnNote: GEN2_KEY_PROOF_NOTE, challenge: f.challenge },
      expiresAt: new Date(Date.now() + 600_000).toISOString(),
    }
    const answer = await s.signKeyRegistration(req)
    const sig = Buffer.from(bitcoin.Psbt.fromBase64(answer.payload!.psbt).data.inputs[0].tapScriptSig![0].signature).toString('hex')
    expect(await verifyGen2KeyProof(f, sig, () => true)).toBe(true)
    expect(await verifyGen2KeyProof({ ...f, network: 'testnet' }, sig, () => true)).toBe(false)
    // The version-3 recovery file says 'signet' and is refused as testnet.
    const signers = ROLES.map((_, i) => signer(i))
    const keys = await Promise.all(signers.map((x, i) => x.leafKeys(ESC, 'signet', ROLES[i])))
    const pub = gen2PublicPolicyV2('signet', { buyer: keys[0], seller: keys[1], arbiters: [keys[2], keys[3], keys[4]] })
    expect(pub.address.startsWith('tb1p')).toBe(true)
    await signers[1].registerPublic(ESC, 'signet', 'SELLER', pub)
    const tx = new bitcoin.Transaction(); tx.addInput(Buffer.alloc(32, 3), 0); tx.addOutput(Buffer.from(pub.outputScript, 'hex'), 100_000n)
    const { recoveryFile } = await signers[1].recordDeposit(ESC, tx.toHex())
    expect(JSON.parse(recoveryFile)).toMatchObject({ version: 3, network: 'signet' })
    await expect(signer(1).restore(recoveryFile, tx.toHex(), 'testnet')).rejects.toThrow('the file is for signet, not testnet')
    await expect(signer(1).restore(recoveryFile, tx.toHex(), 'signet')).resolves.toMatchObject({ escrowId: ESC, network: 'signet' })
  })
})

describe("gen2 reference signer: the Market round trip (key round, policy confirmation, deposit record)", () => {
  const ESC = 'esc_rt_1'
  const opts = () => ({ expiresAt: new Date(Date.now() + 600_000).toISOString(), returnTo: 'http://localhost:5240/trade' })
  const round = (role: Gen2Role, n = 1) => gen2KeyRoundSigningRequest({ network: 'regtest', escrowId: ESC, role, challenges: [String(n).padStart(2, '0').repeat(32), String(n + 50).padStart(2, '0').repeat(32)] }, opts())
  /** Five signers answer their key rounds; the node builds the policy from the ten answered keys. */
  async function roundTrip() {
    const signers = ROLES.map((_, i) => signer(i))
    const keys: [string, string][] = []
    for (const [i, s] of signers.entries()) {
      const req = round(ROLES[i], i + 1)
      const answer = await s.signKeyRound(req)
      expect(verifyEscrowSigningResponse(req, answer)).toEqual({ ok: true })
      keys.push(answer.payload!.keys)
    }
    const pub = gen2PublicPolicyV2('regtest', { buyer: keys[0], seller: keys[1], arbiters: [keys[2], keys[3], keys[4]] })
    return { signers, pub }
  }
  const depositFor = (outputScript: string, times = 1) => {
    const tx = new bitcoin.Transaction()
    tx.addInput(Buffer.alloc(32, 9), 0)
    tx.addOutput(Buffer.from('0014' + '22'.repeat(20), 'hex'), 500n)
    for (let i = 0; i < times; i++) tx.addOutput(Buffer.from(outputScript, 'hex'), 100_000n)
    return tx
  }

  it("a key round answer is only the role's two public leaf keys and a proof for each, after review; no xpub, no other key", async () => {
    const s = signer(1)
    const req = round('SELLER')
    expect(await s.reviewKeyRound(req)).toEqual({ escrowId: ESC, network: 'regtest', role: 'SELLER' })
    const answer = await s.signKeyRound(req)
    expect(Object.keys(answer.payload!).sort()).toEqual(['keys', 'signatures'])
    expect(answer.payload!.keys).toEqual(await s.leafKeys(ESC, 'regtest', 'SELLER'))
    expect(JSON.stringify(answer)).not.toMatch(/[tx]pub|[tx]prv/)
    for (const [i, slot] of ([0, 2] as const).entries()) {
      expect(gen2KeyProofSignatureValid({ network: 'regtest', escrowId: ESC, role: 'SELLER', slot, key: answer.payload!.keys[i], challenge: req.payload.challenges[i] }, answer.payload!.signatures[i])).toBe(true)
    }
    // The answer counts for its own round only: another round, role or escrow refuses it.
    expect(verifyEscrowSigningResponse(round('SELLER', 2), answer).ok).toBe(false)
    expect(verifyEscrowSigningResponse(round('BUYER'), answer).ok).toBe(false)
    expect(verifyEscrowSigningResponse({ ...req, escrowId: 'esc_rt_2' }, answer).ok).toBe(false)
  })

  it("a round that carries a key, or a round for an escrow already registered here, is refused", async () => {
    const s = signer(1)
    const withKey = { ...round('SELLER'), payload: { ...round('SELLER').payload, key: '11'.repeat(32) } } as unknown as ReturnType<typeof round>
    await expect(s.reviewKeyRound(withKey)).rejects.toThrow('never a key')
    const { signers, pub } = await roundTrip()
    await signers[1].signPolicyConfirmation(gen2PolicyConfirmationSigningRequest(ESC, pub, 'regtest', 'SELLER', opts()))
    await expect(signers[1].reviewKeyRound(round('SELLER'))).rejects.toThrow('already registered')
  })

  it("policy confirmation: checked against the signer's own keys at its role, then registered; the answer is the checksum the node compares", async () => {
    const { signers, pub } = await roundTrip()
    const req = gen2PolicyConfirmationSigningRequest(ESC, pub, 'regtest', 'BUYER', opts())
    expect(checkEscrowSigningRequest(req)).toEqual({ ok: true })
    expect(await signers[0].reviewPolicyConfirmation(req)).toEqual({ escrowId: ESC, network: 'regtest', role: 'BUYER', address: pub.address, checksum: pub.publicDescriptorChecksum })
    const answer = await signers[0].signPolicyConfirmation(req)
    expect(answer.payload).toEqual({ publicDescriptorChecksum: pub.publicDescriptorChecksum })
    expect(verifyEscrowSigningResponse(req, answer)).toEqual({ ok: true })
    await expect(signer(7).reviewPolicyConfirmation(req)).rejects.toThrow()
    await expect(signers[1].reviewPolicyConfirmation(req)).rejects.toThrow() // the seller's keys are not at the buyer's role
    expect(checkEscrowSigningRequest({ ...req, payload: { ...req.payload, role: 'ARBITER_1' as never } }).ok).toBe(false)
  })

  it("deposit record: the signer checks the policy it registered with its own keys and the exact output itself, then writes the version-3 file", async () => {
    const { signers, pub } = await roundTrip()
    const tx = depositFor(pub.outputScript)
    const req = gen2DepositRecordSigningRequest(ESC, pub, 'regtest', 'SELLER', tx.toHex(), opts())
    expect(req.roundId).toBe(`${tx.getId()}:1`)
    await expect(signers[1].reviewDepositRecord(req)).rejects.toThrow('not registered here')
    await signers[1].signPolicyConfirmation(gen2PolicyConfirmationSigningRequest(ESC, pub, 'regtest', 'SELLER', opts()))
    expect(await signers[1].reviewDepositRecord(req)).toMatchObject({ role: 'SELLER', address: pub.address, funded: { txid: tx.getId(), vout: 1, amountSats: 100_000n } })
    const { response, recoveryFile } = await signers[1].signDepositRecord(req)
    expect(response.payload).toEqual({ txid: tx.getId(), vout: 1 })
    expect(verifyEscrowSigningResponse(req, response)).toEqual({ ok: true })
    expect(JSON.parse(recoveryFile)).toMatchObject({ version: 3, escrowId: ESC, role: 'SELLER', outputScript: pub.outputScript })
    // Paying the escrow twice, or not at all, is refused before any request exists; a tampered request is refused by the signer.
    expect(() => gen2DepositRecordSigningRequest(ESC, pub, 'regtest', 'SELLER', depositFor(pub.outputScript, 2).toHex(), opts())).toThrow('more than once')
    expect(() => gen2DepositRecordSigningRequest(ESC, pub, 'regtest', 'SELLER', depositFor('5120' + '33'.repeat(32)).toHex(), opts())).toThrow('does not pay this escrow')
    const other = depositFor(pub.outputScript)
    other.addOutput(Buffer.from('0014' + '44'.repeat(20), 'hex'), 1n)
    await expect(signers[1].reviewDepositRecord({ ...req, payload: { ...req.payload, txHex: other.toHex() } })).rejects.toThrow()
    await expect(signers[1].reviewDepositRecord(gen2DepositRecordSigningRequest(ESC, pub, 'regtest', 'SELLER', other.toHex(), opts()))).rejects.toThrow('another deposit is already recorded')
  })
})

describe("gen2 reference signer: one decision per output holds through the store's atomic update", () => {
  // The mutant: the same writes as memStore without the guarantee. Once armed, the first update reads the record, then
  // waits until another update has written before writing its own (a read-modify-write that interleaves). Each test
  // below that holds on memStore must fail on this store.
  function racyStore(): Gen2RegistryStore & { arm(): void } {
    const m = new Map<string, Gen2Registration>()
    let armed = false
    let waiting: (() => void) | null = null
    return {
      get: async (id) => m.get(id), list: async () => [...m.values()],
      arm: () => { armed = true },
      update: async (id, f) => {
        const current = m.get(id)
        if (armed) { armed = false; await new Promise<void>((r) => { waiting = r }) }
        const next = f(current)
        m.set(id, next)
        const w = waiting; waiting = null; w?.()
        return next
      },
    }
  }
  // Test seeds only. The operator (ARBITER_1) is set up on the given store; the others only build the policy.
  async function operatorOn(store: Gen2RegistryStore) {
    const x = await Promise.all(ROLES.map((role, i) => signer(i).accountXpub(ESCROW, 'regtest', role)))
    const policy = buildGen2Policy({ buyer: x[0], seller: x[1], arbiters: [x[2], x[3], x[4]] }, 'regtest')
    const seed = new Uint8Array(32).fill(3)
    const op = new Gen2Signer(seed, store, { maxFeeRateSatPerVb: 10 })
    await op.register(ESCROW, 'regtest', 'ARBITER_1', policy)
    const e = gen2EscrowFromPolicy(policy, 'regtest')
    const tx = new bitcoin.Transaction()
    tx.addInput(Buffer.alloc(32, 7), 0)
    tx.addOutput(Buffer.from(e.outputScript, 'hex'), 100_000n)
    return { op, seed, policy, tx }
  }
  const release = decision({ path: 'SELLER_WITH_QUORUM' })
  const refund = decision({ path: 'BUYER_WITH_QUORUM' })
  const statuses = (out: PromiseSettledResult<unknown>[]) => out.map((o) => o.status).sort()

  it("a store without update() is refused when the signer is built: no write path without the guarantee", () => {
    const legacy = { get: async () => undefined, put: async () => {}, list: async () => [] }
    expect(() => new Gen2Signer(new Uint8Array(32).fill(3), legacy as never, { maxFeeRateSatPerVb: 10 })).toThrow('must provide an atomic update()')
  })

  it("two concurrent conflicting decisions on one output: exactly one is signed (the mutant store signs both)", async () => {
    const { op } = await operatorOn(memStore())
    expect(statuses(await Promise.allSettled([op.sign(release), op.sign(refund)]))).toEqual(['fulfilled', 'rejected'])
    const store = racyStore()
    const racy = await operatorOn(store)
    store.arm()
    expect(statuses(await Promise.allSettled([racy.op.sign(release), racy.op.sign(refund)]))).toEqual(['fulfilled', 'fulfilled'])
  })

  it("a deposit recorded or a recovery file restored at the same time as a signature keeps the decision (the mutant store loses it)", async () => {
    for (const write of ['recordDeposit', 'restore'] as const) {
      const run = async (store: Gen2RegistryStore & { arm?: () => void }) => {
        const { op, policy, tx } = await operatorOn(store)
        const file = gen2RecoveryFile(policy, 'regtest', 'ARBITER_1', { txid: tx.getId(), vout: 0, amountSats: 100_000n }, ESCROW)
        store.arm?.()
        // The record write starts first and reads the record before the signature's claim lands.
        await Promise.all([write === 'recordDeposit' ? op.recordDeposit(ESCROW, tx.toHex()) : op.restore(file, tx.toHex(), 'regtest'), op.sign(release)])
        return (await Promise.allSettled([op.sign(refund)]))[0].status
      }
      expect([write, await run(memStore())]).toEqual([write, 'rejected'])
      expect([write, await run(racyStore())]).toEqual([write, 'fulfilled'])
    }
  })

  it("a deposit write whose earlier read is older than the claim keeps the claim: the write starts from the stored record", async () => {
    // memStore, with the next get() answered from a read made now but delivered only when released: the deposit reads
    // the record before the signature's claim lands, and writes after it.
    const base = memStore()
    let hold: Promise<void> | null = null
    const store: Gen2RegistryStore = { ...base, get: async (id) => { const h = hold; hold = null; const read = await base.get(id); if (h) await h; return read } }
    const { op, tx } = await operatorOn(store)
    let resume!: () => void
    hold = new Promise<void>((r) => { resume = r })
    const deposit = op.recordDeposit(ESCROW, tx.toHex())
    await op.sign(release)
    resume()
    await deposit
    await expect(op.sign(refund)).rejects.toThrow('another decision was already signed')
  })

  it("restoring the recovery file after a signature keeps the decision: the restore starts from the stored record", async () => {
    const { op, policy, tx } = await operatorOn(memStore())
    await op.sign(release)
    const file = gen2RecoveryFile(policy, 'regtest', 'ARBITER_1', { txid: tx.getId(), vout: 0, amountSats: 100_000n }, ESCROW)
    await op.restore(file, tx.toHex(), 'regtest')
    await expect(op.sign(refund)).rejects.toThrow('another decision was already signed')
    await expect(op.sign(release)).resolves.toEqual(expect.any(String))
  })

  it("a signer built again on the same store (a new fee cap, a reload) keeps the decision: nothing lives in the instance", async () => {
    const store = memStore()
    const { op, seed } = await operatorOn(store)
    await op.sign(release)
    const again = new Gen2Signer(seed, store, { maxFeeRateSatPerVb: 20 })
    await expect(again.sign(refund)).rejects.toThrow('another decision was already signed')
    await expect(again.sign(release)).resolves.toEqual(expect.any(String))
  })
})

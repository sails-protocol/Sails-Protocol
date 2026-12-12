import { HDKey } from '@scure/bip32'
import * as bitcoin from 'bitcoinjs-lib'
import * as ecc from '@bitcoinerlab/secp256k1'
import { buildGen2Policy, gen2PublicPolicy, gen2TapleafHash } from '../src/modules/gen2-escrow'
import { gen2SpendPsbt, gen2SpendSummary, type Gen2SpendRequest } from '../src/modules/gen2-spend'
import { registerBitcoinEscrowChain, gen2SpendRequestSummary, type Gen2SpendPayloadV1 } from '../src/modules/gen2-escrow-verifier'
import {
  checkEscrowSigningRequest, verifyEscrowSigningResponse, escrowSigningRequestDigest, cancelEscrowSigningRequest, registerEscrowChain,
  type EscrowSigningRequest,
} from '../src/modules/escrow-signing'

const TPUB = { private: 0x04358394, public: 0x043587cf }
// Test keys only: per-escrow accounts m/86'/1'/0' of five fixed test seeds.
const accounts = [0, 1, 2, 3, 4].map((i) => HDKey.fromMasterSeed(new Uint8Array(32).fill(i + 31), TPUB).derive("m/86'/1'/0'"))
const policy = buildGen2Policy({ buyer: accounts[0].publicExtendedKey, seller: accounts[1].publicExtendedKey, arbiters: [accounts[2].publicExtendedKey, accounts[3].publicExtendedKey, accounts[4].publicExtendedKey] }, 'regtest')
const pub = gen2PublicPolicy(policy, 'regtest')
const FUNDED = { txid: 'ab'.repeat(32), vout: 1, amountSats: 100000n }
const PAYOUT = 'bcrt1qw508d6qejxtdg4y5r3zarvary0c5xw7kygt080'
const spend = (over: Partial<Gen2SpendRequest> = {}): Gen2SpendRequest => ({ funded: FUNDED, path: 'BILATERAL', outputs: [{ address: PAYOUT, valueSats: 99500n }], maxFeeRateSatPerVb: 25, ...over })

function request(over: Partial<EscrowSigningRequest<Gen2SpendPayloadV1>> = {}, payload: Partial<Gen2SpendPayloadV1> = {}): EscrowSigningRequest<Gen2SpendPayloadV1> {
  return {
    envelope: 1, chain: 'bitcoin', network: 'regtest', escrowId: 'e-1', roundId: 'r-1', operation: 'RELEASE', payloadVersion: 1,
    payload: { psbt: gen2SpendPsbt(policy, 'regtest', spend()), policy: pub, path: 'BILATERAL', funded: { txid: FUNDED.txid, vout: FUNDED.vout, amountSats: '100000' }, ...payload },
    expiresAt: new Date(Date.now() + 600_000).toISOString(),
    ...over,
  }
}

/** Adds a script-path signature by an account's key (branch/0) for the given leaf. */
function sign(b64: string, account: number, branch: 0 | 2, leafHex: string): string {
  const psbt = bitcoin.Psbt.fromBase64(b64, { network: bitcoin.networks.regtest })
  const tx = bitcoin.Transaction.fromBuffer(psbt.data.getTransaction())
  const leafHash = gen2TapleafHash(Buffer.from(leafHex, 'hex'))
  const sighash = tx.hashForWitnessV1(0, [Buffer.from(pub.outputScript, 'hex')], [FUNDED.amountSats], bitcoin.Transaction.SIGHASH_DEFAULT, leafHash)
  const key = accounts[account].deriveChild(branch).deriveChild(0)
  psbt.updateInput(0, { tapScriptSig: [{ pubkey: key.publicKey!.subarray(1), signature: ecc.signSchnorr(sighash, key.privateKey!), leafHash }] })
  return psbt.toBase64()
}

beforeAll(() => registerBitcoinEscrowChain())

describe("bitcoin escrow verifier: spend requests", () => {
  it("accepts a release request and shows the signer's own summary from the PSBT and the public policy", () => {
    const r = request()
    expect(checkEscrowSigningRequest(r)).toEqual({ ok: true })
    const s = gen2SpendRequestSummary(r)
    expect(s).toMatchObject({ grossSats: 100000n, feeSats: 500n, netSats: 99500n, outputs: [{ address: PAYOUT, valueSats: 99500n }], path: 'BILATERAL' })
    expect(s.feeSats).toBe(gen2SpendSummary(r.payload.psbt, policy, 'regtest', spend()).feeSats)
  })

  it.each([
    ["a split", () => request({ operation: 'SPLIT' }), /RELEASE or REFUND only/],
    ["another network", () => request({ network: 'mainnet' }), /unknown network/],
    ["a PSBT for another path", () => request({}, { psbt: gen2SpendPsbt(policy, 'regtest', spend({ path: 'BUYER_WITH_QUORUM' })) }), /another leaf/],
    ["another funded outpoint", () => request({}, { funded: { txid: 'cd'.repeat(32), vout: 1, amountSats: '100000' } }), /funded outpoint/],
    ["another amount", () => request({}, { funded: { txid: FUNDED.txid, vout: 1, amountSats: '200000' } }), /funded output/],
    ["a tampered internal key", () => request({}, { policy: { ...pub, internalKey: pub.derivedKeys.buyer[0] } }), /internalKey/],
    ["a miner fee above the pilot cap", () => request({}, { psbt: gen2SpendPsbt(policy, 'regtest', spend({ outputs: [{ address: PAYOUT, valueSats: 90000n }], maxFeeRateSatPerVb: 1000 })) }), /miner fee/],
  ])("refuses %s", (_what, make, reason) => {
    const check = checkEscrowSigningRequest(make())
    expect(check.ok).toBe(false)
    expect(check.reason).toMatch(reason)
  })

  it("the 'bitcoin' chain is registered once, and by nobody else", () => {
    expect(() => registerBitcoinEscrowChain()).not.toThrow()
    expect(() => registerEscrowChain('bitcoin', { networks: [], payloadVersions: [], checkPayload: () => ({ ok: true }), payloadDigest: () => '', verifySigned: () => ({ ok: true }) })).toThrow(/reserved/)
  })
})

describe("bitcoin escrow verifier: signed responses", () => {
  const r = request()
  const signed = (psbt: string) => ({ envelope: 1 as const, escrowId: r.escrowId, requestDigest: escrowSigningRequestDigest(r), status: 'signed' as const, payload: { psbt } })

  it("accepts the decided path's signatures on the same transaction", () => {
    const both = sign(sign(r.payload.psbt, 0, 0, pub.leaves.buyerSeller), 1, 0, pub.leaves.buyerSeller)
    expect(verifyEscrowSigningResponse(r, signed(both))).toEqual({ ok: true })
  })

  it("refuses a signature on another leaf, even next to a valid one", () => {
    const extra = sign(sign(r.payload.psbt, 0, 0, pub.leaves.buyerSeller), 0, 2, pub.leaves.buyerQuorum)
    expect(verifyEscrowSigningResponse(r, signed(extra))).toEqual({ ok: false, reason: 'a signature for another leaf: only the decided path may be signed' })
  })

  it("refuses another transaction, a key outside the path, a bad signature, a cancellation and another request", () => {
    const other = sign(gen2SpendPsbt(policy, 'regtest', spend({ outputs: [{ address: PAYOUT, valueSats: 99000n }] })), 0, 0, pub.leaves.buyerSeller)
    expect(verifyEscrowSigningResponse(r, signed(other)).reason).toBe('the signed PSBT is another transaction')
    expect(verifyEscrowSigningResponse(r, signed(sign(r.payload.psbt, 2, 0, pub.leaves.buyerSeller))).reason).toBe('a signature from a key outside the decided path')
    const p = bitcoin.Psbt.fromBase64(sign(r.payload.psbt, 0, 0, pub.leaves.buyerSeller))
    const sig = p.data.inputs[0].tapScriptSig![0]
    const bad = bitcoin.Psbt.fromBase64(r.payload.psbt)
    bad.updateInput(0, { tapScriptSig: [{ ...sig, signature: Buffer.from(sig.signature).fill(1, 0, 1) }] })
    expect(verifyEscrowSigningResponse(r, signed(bad.toBase64())).reason).toBe('a signature does not verify')
    expect(verifyEscrowSigningResponse(r, cancelEscrowSigningRequest(r)).ok).toBe(false)
    expect(verifyEscrowSigningResponse(request({ roundId: 'r-2' }), signed(sign(r.payload.psbt, 0, 0, pub.leaves.buyerSeller))).reason).toBe('response answers a different request')
  })
})

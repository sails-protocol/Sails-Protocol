import { HDKey } from '@scure/bip32'
import * as bitcoin from 'bitcoinjs-lib'
import * as ecc from '@bitcoinerlab/secp256k1'
import {
  buildGen2Policy, gen2PublicPolicy, gen2TapleafHash, gen2EscrowFromPolicy, gen2ProofPsbt, gen2PossessionMessage, gen2DestinationMessage, verifyGen2KeyPossession,
  verifyGen2Destination, GEN2_POSSESSION_NOTE,
} from '../src/modules/gen2-escrow'
import { gen2SpendPsbt, gen2SpendSummary, type Gen2SpendRequest } from '../src/modules/gen2-spend'
import { registerBitcoinEscrowChain, gen2SpendRequestSummary, type Gen2SpendPayloadV1, type Gen2ProofPayloadV1 } from '../src/modules/gen2-escrow-verifier'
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
    ["a split", () => request({ operation: 'SPLIT' }), /signs RELEASE, REFUND, KEY_POSSESSION or PAYOUT_DESTINATION only/],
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

describe("bitcoin escrow verifier: key possession and payout destination are separate proofs", () => {
  const escrow = gen2EscrowFromPolicy(policy, 'regtest')
  const ORIGIN = { fingerprint: '00000000', path: "m/86'/1'/0'" }
  const CHALLENGE = '76'.repeat(32)
  const possession = (): EscrowSigningRequest<Gen2ProofPayloadV1> => {
    const f = { network: 'regtest' as const, escrowId: 'e-1', role: 'BUYER' as const, challenge: CHALLENGE }
    const message = gen2PossessionMessage(f, escrow)
    return {
      envelope: 1, chain: 'bitcoin', network: 'regtest', escrowId: 'e-1', roundId: CHALLENGE, operation: 'KEY_POSSESSION', payloadVersion: 1,
      payload: { psbt: gen2ProofPsbt(pub, 'regtest', 'BUYER', { message, opReturnNote: GEN2_POSSESSION_NOTE }, ORIGIN), policy: pub, role: 'BUYER', message, opReturnNote: GEN2_POSSESSION_NOTE, challenge: CHALLENGE },
      expiresAt: new Date(Date.now() + 600_000).toISOString(),
    }
  }
  const D = { network: 'regtest' as const, escrowId: 'e-1', role: 'SELLER' as const, funded: { txid: FUNDED.txid, vout: FUNDED.vout }, address: PAYOUT }
  const destination = (): EscrowSigningRequest<Gen2ProofPayloadV1> => {
    const message = gen2DestinationMessage(D, escrow)
    const opReturnNote = `Sails payout to ${PAYOUT}`
    return {
      envelope: 1, chain: 'bitcoin', network: 'regtest', escrowId: 'e-1', roundId: `${FUNDED.txid}:${FUNDED.vout}`, operation: 'PAYOUT_DESTINATION', payloadVersion: 1,
      payload: { psbt: gen2ProofPsbt(pub, 'regtest', 'SELLER', { message, opReturnNote }, ORIGIN), policy: pub, role: 'SELLER', message, opReturnNote, funded: D.funded, address: PAYOUT },
      expiresAt: new Date(Date.now() + 600_000).toISOString(),
    }
  }
  /** Signs a proof PSBT with the account's /0/0 key in the bilateral leaf (the parties' proof leaf). */
  const signProof = (b64: string, account: number) => {
    const psbt = bitcoin.Psbt.fromBase64(b64, { network: bitcoin.networks.regtest })
    const tx = bitcoin.Transaction.fromBuffer(psbt.data.getTransaction())
    const leafHash = gen2TapleafHash(Buffer.from(pub.leaves.buyerSeller, 'hex'))
    const key = accounts[account].deriveChild(0).deriveChild(0)
    const sig = ecc.signSchnorr(tx.hashForWitnessV1(0, [Buffer.from(pub.outputScript, 'hex')], [1n], bitcoin.Transaction.SIGHASH_DEFAULT, leafHash), key.privateKey!)
    psbt.updateInput(0, { tapScriptSig: [{ pubkey: key.publicKey!.subarray(1), signature: sig, leafHash }] })
    return { psbt: psbt.toBase64(), sigHex: Buffer.from(sig).toString('hex') }
  }
  const answer = (r: EscrowSigningRequest, psbt: string) => ({ envelope: 1 as const, escrowId: r.escrowId, requestDigest: escrowSigningRequestDigest(r), status: 'signed' as const, payload: { psbt } })

  it("accepts a key possession proof that the node also accepts", async () => {
    const r = possession()
    expect(checkEscrowSigningRequest(r)).toEqual({ ok: true })
    const s = signProof(r.payload.psbt, 0)
    expect(verifyEscrowSigningResponse(r, answer(r, s.psbt))).toEqual({ ok: true })
    expect(await verifyGen2KeyPossession({ network: 'regtest', escrowId: 'e-1', role: 'BUYER', challenge: CHALLENGE }, s.sigHex, escrow, () => true)).toBe(true)
  })

  it("accepts a payout destination proof that the node also accepts", () => {
    const r = destination()
    expect(checkEscrowSigningRequest(r)).toEqual({ ok: true })
    const s = signProof(r.payload.psbt, 1)
    expect(verifyEscrowSigningResponse(r, answer(r, s.psbt))).toEqual({ ok: true })
    expect(verifyGen2Destination(D, s.sigHex, escrow)).toBe(true)
  })

  it("a possession proof never counts as a destination, and neither proof counts as a spend", () => {
    const pos = possession(), dest = destination()
    const possessionSigned = signProof(pos.payload.psbt, 0).psbt
    const destinationSigned = signProof(dest.payload.psbt, 1).psbt
    expect(verifyEscrowSigningResponse(dest, answer(dest, possessionSigned)).reason).toBe('the signed PSBT is another transaction')
    expect(verifyEscrowSigningResponse(pos, answer(pos, destinationSigned)).reason).toBe('the signed PSBT is another transaction')
    const release = request()
    for (const proof of [possessionSigned, destinationSigned]) expect(verifyEscrowSigningResponse(release, answer(release, proof)).reason).toBe('the signed PSBT is another transaction')
    // The same payload under another operation is refused before any signature.
    expect(checkEscrowSigningRequest({ ...possession(), operation: 'PAYOUT_DESTINATION' }).ok).toBe(false)
    expect(checkEscrowSigningRequest({ ...destination(), operation: 'KEY_POSSESSION' }).ok).toBe(false)
    expect(checkEscrowSigningRequest({ ...possession(), operation: 'RELEASE' }).ok).toBe(false)
  })

  it("refuses another round, another role's text, an operator destination and a second signature", () => {
    expect(checkEscrowSigningRequest({ ...possession(), roundId: 'ab'.repeat(32) }).reason).toMatch(/round/)
    const p = possession()
    expect(checkEscrowSigningRequest({ ...p, payload: { ...p.payload, role: 'SELLER' } }).reason).toMatch(/proof text|transaction/)
    const d = destination()
    expect(checkEscrowSigningRequest({ ...d, payload: { ...d.payload, role: 'ARBITER_1' } }).reason).toMatch(/only a party/)
    const twice = bitcoin.Psbt.fromBase64(signProof(p.payload.psbt, 0).psbt)
    const extra = twice.data.inputs[0].tapScriptSig![0]
    twice.updateInput(0, { tapScriptSig: [{ ...extra, pubkey: Buffer.from(pub.derivedKeys.seller[0], 'hex') }] })
    expect(verifyEscrowSigningResponse(p, answer(p, twice.toBase64())).reason).toBe('a proof carries exactly one signature')
  })
})

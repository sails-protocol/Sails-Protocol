import { HDKey } from '@scure/bip32'
import * as bitcoin from 'bitcoinjs-lib'
import * as ecc from '@bitcoinerlab/secp256k1'
import {
  buildGen2Policy, gen2PublicPolicy, gen2TapleafHash, gen2EscrowFromPolicy, gen2ProofPsbt, gen2PossessionMessage, gen2DestinationMessage, verifyGen2KeyPossession,
  verifyGen2Destination, GEN2_POSSESSION_NOTE, gen2DestinationRequest, verifyGen2PublicDestination,
  GEN2_KEY_PROOF_NOTE, gen2KeyProofMessage, gen2KeyProofPsbt, verifyGen2KeyProof, verifyGen2PublicPolicy, type Gen2KeyProofFields,
  gen2KeyProofSighash, gen2PublicPolicyV2,
} from '../src/modules/gen2-escrow'
import { gen2SpendPsbt, gen2SpendSummary, type Gen2SpendRequest } from '../src/modules/gen2-spend'
import {
  gen2DepositOutpoint, gen2DepositRecordSigningRequest, gen2DestinationSigningRequest, gen2KeyRoundSigningRequest, gen2PolicyConfirmationSigningRequest, gen2PossessionSigningRequest,
} from '../src/modules/gen2-escrow-verifier'
import { GEN2_SIGNING_NETWORKS, bitcoinEscrowVerifier, registerBitcoinEscrowChain, gen2SpendRequestSummary, gen2SpendSigningRequest, type Gen2SpendPayloadV1, type Gen2ProofPayloadV1, type Gen2KeyProofPayloadV2 } from '../src/modules/gen2-escrow-verifier'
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
const SELLER_PAYOUT = bitcoin.payments.p2wpkh({ pubkey: Buffer.from(accounts[1].deriveChild(9).deriveChild(0).publicKey!), network: bitcoin.networks.regtest }).address!
/** A party's signed payout address for a deposit, FUNDED by default (its account's /0/0 key on the bilateral leaf). */
function destinationSig(role: 'BUYER' | 'SELLER', address: string, funded: { txid: string; vout: number } = FUNDED): string {
  const toSign = gen2DestinationRequest({ network: 'regtest', escrowId: 'e-1', role, funded: { txid: funded.txid, vout: funded.vout }, address }, gen2EscrowFromPolicy(policy, 'regtest')).toSign
  const leafHash = gen2TapleafHash(Buffer.from(pub.leaves.buyerSeller, 'hex'))
  const sighash = toSign.hashForWitnessV1(0, [Buffer.from(pub.outputScript, 'hex')], [1n], bitcoin.Transaction.SIGHASH_DEFAULT, leafHash)
  return Buffer.from(ecc.signSchnorr(sighash, accounts[role === 'BUYER' ? 0 : 1].deriveChild(0).deriveChild(0).privateKey!)).toString('hex')
}
const BUYER_PAYEE = { role: 'BUYER' as const, address: PAYOUT, signature: destinationSig('BUYER', PAYOUT) }
const spend = (over: Partial<Gen2SpendRequest> = {}): Gen2SpendRequest => ({ funded: FUNDED, path: 'BILATERAL', outputs: [{ address: PAYOUT, valueSats: 99500n }], maxFeeRateSatPerVb: 25, ...over })

function request(over: Partial<EscrowSigningRequest<Gen2SpendPayloadV1>> = {}, payload: Partial<Gen2SpendPayloadV1> = {}): EscrowSigningRequest<Gen2SpendPayloadV1> {
  return {
    envelope: 1, chain: 'bitcoin', network: 'regtest', escrowId: 'e-1', roundId: 'r-1', operation: 'RELEASE', payloadVersion: 1,
    payload: { psbt: gen2SpendPsbt(policy, 'regtest', spend()), policy: pub, path: 'BILATERAL', funded: { txid: FUNDED.txid, vout: FUNDED.vout, amountSats: '100000' }, payee: BUYER_PAYEE, ...payload },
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
    ["a split", () => request({ operation: 'SPLIT' }), /signs RELEASE, REFUND, KEY_POSSESSION, PAYOUT_DESTINATION, POLICY_CONFIRMATION or DEPOSIT_RECORD only/],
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

  it("the operation must match who the spend pays: a label alone never gets a confirmation", () => {
    const refundPsbt = gen2SpendPsbt(policy, 'regtest', spend({ outputs: [{ address: SELLER_PAYOUT, valueSats: 99500n }] }))
    const sellerPayee = { role: 'SELLER' as const, address: SELLER_PAYOUT, signature: destinationSig('SELLER', SELLER_PAYOUT) }
    // The honest refund: pays the seller at the address the seller signed.
    expect(checkEscrowSigningRequest(request({ operation: 'REFUND' }, { psbt: refundPsbt, payee: sellerPayee }))).toEqual({ ok: true })
    const refused: [string, EscrowSigningRequest<Gen2SpendPayloadV1>, RegExp][] = [
      ["a release relabeled as a refund", request({ operation: 'REFUND' }), /a REFUND pays the seller, not the buyer/],
      ["a refund relabeled as a release", request({}, { psbt: refundPsbt, payee: sellerPayee }), /a RELEASE pays the buyer, not the seller/],
      ["a payee role swapped without the payee's signature", request({ operation: 'REFUND' }, { payee: { ...BUYER_PAYEE, role: 'SELLER' } }), /not authorized by the seller/],
      ["an address the buyer never signed", request({}, { payee: { ...BUYER_PAYEE, address: SELLER_PAYOUT } }), /not authorized by the buyer/],
      ["a buyer-signed address the PSBT does not pay", request({}, { psbt: refundPsbt }), /pays someone other than the buyer's authorized address/],
      ["no payee at all", request({}, { payee: undefined as never }), /pays the buyer, not the undefined/],
    ]
    for (const [what, r, reason] of refused) {
      const check = checkEscrowSigningRequest(r)
      expect([what, check.ok]).toEqual([what, false])
      expect(check.reason).toMatch(reason)
    }
  })

  it("a payee's valid signature for another deposit of the same escrow is refused for this one", () => {
    for (const other of [{ txid: FUNDED.txid, vout: 0 }, { txid: 'cd'.repeat(32), vout: FUNDED.vout }]) {
      const signature = destinationSig('BUYER', PAYOUT, other)
      // Genuine: the buyer's own signature, valid for the deposit it was made for.
      expect(verifyGen2PublicDestination({ network: 'regtest', escrowId: 'e-1', role: 'BUYER', funded: other, address: PAYOUT }, signature, pub)).toBe(true)
      expect(verifyGen2PublicDestination({ network: 'regtest', escrowId: 'e-1', role: 'BUYER', funded: { txid: FUNDED.txid, vout: FUNDED.vout }, address: PAYOUT }, signature, pub)).toBe(false)
      const check = checkEscrowSigningRequest(request({}, { payee: { ...BUYER_PAYEE, signature } }))
      expect(check).toEqual({ ok: false, reason: 'the payout address was not authorized by the buyer for this deposit' })
    }
  })

  it("builds the signing request from the node's spend request; no payee signature, no request", () => {
    const r0 = request()
    const node = { escrowId: 'e-1', kind: 'RELEASE' as const, path: 'BILATERAL' as const, txid: gen2SpendRequestSummary(r0).txid, psbt: r0.payload.psbt,
      funded: { txid: FUNDED.txid, vout: FUNDED.vout, amountSats: '100000' }, destination: { role: 'BUYER' as const, address: PAYOUT, signature: BUYER_PAYEE.signature } }
    const r = gen2SpendSigningRequest(node, pub, 'regtest', { expiresAt: r0.expiresAt, returnTo: 'https://market.example/trade/t-1' })
    expect(r).toMatchObject({ chain: 'bitcoin', escrowId: 'e-1', roundId: node.txid, operation: 'RELEASE', returnTo: 'https://market.example/trade/t-1', payload: { payee: BUYER_PAYEE } })
    expect(checkEscrowSigningRequest(r)).toEqual({ ok: true })
    expect(() => gen2SpendSigningRequest({ ...node, destination: { ...node.destination, signature: null } }, pub, 'regtest', { expiresAt: r0.expiresAt })).toThrow(/has not signed its payout address/)
    expect(verifyGen2PublicDestination({ network: 'regtest', escrowId: 'e-1', role: 'BUYER', funded: { txid: FUNDED.txid, vout: FUNDED.vout }, address: PAYOUT }, BUYER_PAYEE.signature, pub)).toBe(true)
  })

  it("networks: only the listed ones (regtest, and signet for the rehearsal), with no fallback; a request whose network diverges from its policy is refused", () => {
    expect(GEN2_SIGNING_NETWORKS).toEqual(['regtest', 'signet'])
    const r0 = request()
    for (const n of ['testnet', 'mainnet', 'Signet', 'Regtest', '', undefined]) {
      const r = { ...r0, network: n } as unknown as EscrowSigningRequest<Gen2SpendPayloadV1>
      expect(checkEscrowSigningRequest(r)).toEqual({ ok: false, reason: 'unknown network for this chain' })
      // The payload check alone refuses it too, when called without the envelope check.
      expect(bitcoinEscrowVerifier.checkPayload(r)).toEqual({ ok: false, reason: 'unknown network for this chain' })
    }
    const node = { escrowId: 'e-1', kind: 'RELEASE' as const, path: 'BILATERAL' as const, txid: gen2SpendRequestSummary(r0).txid, psbt: r0.payload.psbt,
      funded: { txid: FUNDED.txid, vout: FUNDED.vout, amountSats: '100000' }, destination: { role: 'BUYER' as const, address: PAYOUT, signature: BUYER_PAYEE.signature } }
    expect(() => gen2SpendSigningRequest(node, pub, 'testnet', { expiresAt: r0.expiresAt })).toThrow('unknown network for this chain')
    // Divergence: the regtest policy does not verify as another network's, so listing a network never reuses a policy across networks.
    expect(verifyGen2PublicPolicy(pub, 'testnet').ok).toBe(false)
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
    const flipped = Buffer.from(sig.signature)
    flipped[0]! ^= 1 // always a change; setting the byte to 01 left it unchanged when it already was 01 (1 in 256)
    bad.updateInput(0, { tapScriptSig: [{ ...sig, signature: flipped }] })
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

describe("bitcoin escrow verifier: key registration requests (payload version 2, no policy yet)", () => {
  const CH = '5a'.repeat(32)
  const key = (slot: 0 | 2) => accounts[1].deriveChild(slot).deriveChild(0)
  const F = (over: Partial<Gen2KeyProofFields> = {}): Gen2KeyProofFields =>
    ({ network: 'regtest', escrowId: 'e-1', role: 'SELLER', slot: 2, key: Buffer.from(key(2).publicKey!.subarray(1)).toString('hex'), challenge: CH, ...over })
  const reg = (f = F(), over: Partial<EscrowSigningRequest<Gen2KeyProofPayloadV2>> = {}, payload: Partial<Gen2KeyProofPayloadV2> = {}): EscrowSigningRequest<Gen2KeyProofPayloadV2> => ({
    envelope: 1, chain: 'bitcoin', network: 'regtest', escrowId: f.escrowId, roundId: f.challenge, operation: 'KEY_POSSESSION', payloadVersion: 2,
    payload: { psbt: gen2KeyProofPsbt(f, { fingerprint: '00000000', path: "m/86'/1'/0'" }), role: f.role, slot: f.slot, key: f.key, message: gen2KeyProofMessage(f), opReturnNote: GEN2_KEY_PROOF_NOTE, challenge: f.challenge, ...payload },
    expiresAt: new Date(Date.now() + 600_000).toISOString(),
    ...over,
  })
  const signReg = (r: EscrowSigningRequest<Gen2KeyProofPayloadV2>, slot: 0 | 2 = 2) => {
    const psbt = bitcoin.Psbt.fromBase64(r.payload.psbt, { network: bitcoin.networks.regtest })
    const tx = bitcoin.Transaction.fromBuffer(psbt.data.getTransaction())
    const leaf = psbt.data.inputs[0].tapLeafScript![0].script
    const leafHash = gen2TapleafHash(leaf)
    const sig = ecc.signSchnorr(tx.hashForWitnessV1(0, [psbt.data.inputs[0].witnessUtxo!.script], [1n], bitcoin.Transaction.SIGHASH_DEFAULT, leafHash), key(slot).privateKey!)
    psbt.updateInput(0, { tapScriptSig: [{ pubkey: key(slot).publicKey!.subarray(1), signature: sig, leafHash }] })
    return { psbt: psbt.toBase64(), sigHex: Buffer.from(sig).toString('hex') }
  }
  const answer = (r: EscrowSigningRequest, psbt: string) => ({ envelope: 1 as const, escrowId: r.escrowId, requestDigest: escrowSigningRequestDigest(r), status: 'signed' as const, payload: { psbt } })

  it("accepts a registration proof the node also accepts, rebuilt from the fields", async () => {
    const r = reg()
    expect(checkEscrowSigningRequest(r)).toEqual({ ok: true })
    const { psbt, sigHex } = signReg(r)
    expect(verifyEscrowSigningResponse(r, answer(r, psbt))).toEqual({ ok: true })
    expect(await verifyGen2KeyProof(F(), sigHex, () => true)).toBe(true)
    expect(bitcoin.Psbt.fromBase64(r.payload.psbt).data.inputs[0].tapBip32Derivation![0].path).toBe("m/86'/1'/0'/2/0")
  })

  it("refuses another slot's, role's or escrow's text, another round, another PSBT, and version 2 for anything but key registration", () => {
    const r = reg()
    expect(checkEscrowSigningRequest(reg(F(), {}, { slot: 0 }))).toMatchObject({ ok: false, reason: expect.stringContaining('the proof text is not the one') })
    expect(checkEscrowSigningRequest(reg(F(), {}, { role: 'BUYER' }))).toMatchObject({ ok: false, reason: expect.stringContaining('the proof text is not the one') })
    expect(checkEscrowSigningRequest(reg(F(), { escrowId: 'e-2' }))).toMatchObject({ ok: false, reason: expect.stringContaining('the proof text is not the one') })
    expect(checkEscrowSigningRequest(reg(F(), { roundId: 'r-other' }))).toMatchObject({ ok: false, reason: expect.stringContaining('the round is not') })
    expect(checkEscrowSigningRequest(reg(F(), {}, { psbt: reg(F({ slot: 0, key: Buffer.from(key(0).publicKey!.subarray(1)).toString('hex') })).payload.psbt }))).toMatchObject({ ok: false })
    expect(checkEscrowSigningRequest({ ...r, operation: 'PAYOUT_DESTINATION' })).toMatchObject({ ok: false, reason: expect.stringContaining('payload version 2 is for key registration only') })
    expect(checkEscrowSigningRequest({ ...r, operation: 'RELEASE' })).toMatchObject({ ok: false, reason: expect.stringContaining('payload version 2 is for key registration only') })
  })

  it("a signed answer by another key or with two signatures is refused", () => {
    const r = reg()
    const other = signReg(r, 0)
    expect(verifyEscrowSigningResponse(r, answer(r, other.psbt))).toMatchObject({ ok: false })
    const one = bitcoin.Psbt.fromBase64(signReg(r).psbt)
    const extra = bitcoin.Psbt.fromBase64(other.psbt).data.inputs[0].tapScriptSig![0]
    one.data.inputs[0].tapScriptSig!.push(extra)
    expect(verifyEscrowSigningResponse(r, answer(r, one.toBase64()))).toMatchObject({ ok: false, reason: expect.stringContaining('exactly one signature') })
  })
})

describe("bitcoin escrow verifier: key round, policy confirmation and deposit record (the Market round trip)", () => {
  const leaf = (i: number, slot: 0 | 2) => accounts[i].deriveChild(slot).deriveChild(0)
  const x = (i: number, slot: 0 | 2) => Buffer.from(leaf(i, slot).publicKey!.subarray(1)).toString('hex')
  const pubV2 = gen2PublicPolicyV2('regtest', { buyer: [x(0, 0), x(0, 2)], seller: [x(1, 0), x(1, 2)], arbiters: [[x(2, 0), x(2, 2)], [x(3, 0), x(3, 2)], [x(4, 0), x(4, 2)]] })
  const opts = { expiresAt: new Date(Date.now() + 600_000).toISOString() }
  const C: [string, string] = ['5a'.repeat(32), '5b'.repeat(32)]
  const round = gen2KeyRoundSigningRequest({ network: 'regtest', escrowId: 'e-1', role: 'SELLER', challenges: C }, opts)
  const roundAnswer = (fields: { network?: 'regtest' | 'signet'; escrowId?: string; role?: 'SELLER' | 'BUYER'; challenges?: [string, string] } = {}) => ({
    envelope: 1 as const, escrowId: 'e-1', requestDigest: escrowSigningRequestDigest(round), status: 'signed' as const,
    payload: {
      keys: [x(1, 0), x(1, 2)],
      signatures: ([0, 2] as const).map((slot, i) => Buffer.from(ecc.signSchnorr(gen2KeyProofSighash({ network: fields.network ?? 'regtest', escrowId: fields.escrowId ?? 'e-1', role: fields.role ?? 'SELLER', slot, key: x(1, slot), challenge: (fields.challenges ?? C)[i] }), leaf(1, slot).privateKey!)).toString('hex')),
    },
  })

  it("a key round names the role and two challenges, never a key; the round is the slot-0 challenge; only listed networks", () => {
    expect(checkEscrowSigningRequest(round)).toEqual({ ok: true })
    expect(round).not.toHaveProperty('returnTo')
    for (const [label, bad] of [
      ['a key in the request', { ...round, payload: { ...round.payload, key: x(1, 0) } }],
      ['keys in the request', { ...round, payload: { ...round.payload, keys: [x(1, 0), x(1, 2)] } }],
      ['another round id', { ...round, roundId: C[1] }],
      ['one challenge', { ...round, payload: { ...round.payload, challenges: [C[0]] } }],
      ['the same challenge twice', { ...round, payload: { ...round.payload, challenges: [C[0], C[0]] } }],
      ['testnet', { ...round, network: 'testnet' }],
      ['a round as a destination', { ...round, operation: 'PAYOUT_DESTINATION' }],
    ] as const) expect([label, checkEscrowSigningRequest(bad as never).ok]).toEqual([label, false])
  })

  it("a round answer verifies only with both proofs for this network, escrow, role and round", () => {
    expect(verifyEscrowSigningResponse(round, roundAnswer())).toEqual({ ok: true })
    for (const bad of [roundAnswer({ network: 'signet' }), roundAnswer({ escrowId: 'e-2' }), roundAnswer({ role: 'BUYER' }), roundAnswer({ challenges: [C[1], C[0]] })]) {
      expect(verifyEscrowSigningResponse(round, bad).ok).toBe(false)
    }
    const a = roundAnswer()
    expect(verifyEscrowSigningResponse(round, { ...a, payload: { ...a.payload, xpub: accounts[1].publicExtendedKey } }).ok).toBe(false)
    expect(verifyEscrowSigningResponse(round, { ...a, payload: { keys: [a.payload.keys[0], a.payload.keys[0]], signatures: a.payload.signatures } }).ok).toBe(false)
  })

  it("policy confirmation: version-2 policies only, a party only; the answer must be this policy's checksum", () => {
    const req = gen2PolicyConfirmationSigningRequest('e-1', pubV2, 'regtest', 'BUYER', opts)
    expect(checkEscrowSigningRequest(req)).toEqual({ ok: true })
    expect(req.roundId).toBe(pubV2.publicDescriptorChecksum)
    expect(checkEscrowSigningRequest(gen2PolicyConfirmationSigningRequest('e-1', pub, 'regtest', 'BUYER', opts)).ok).toBe(false)
    expect(checkEscrowSigningRequest({ ...req, payload: { ...req.payload, role: 'ARBITER_2' as never } }).ok).toBe(false)
    expect(checkEscrowSigningRequest({ ...req, payload: { ...req.payload, policy: { ...pubV2, address: PAYOUT } } }).ok).toBe(false)
    expect(checkEscrowSigningRequest({ ...req, payloadVersion: 2 }).ok).toBe(false)
    const answer = (c: string) => ({ envelope: 1 as const, escrowId: 'e-1', requestDigest: escrowSigningRequestDigest(req), status: 'signed' as const, payload: { publicDescriptorChecksum: c } })
    expect(verifyEscrowSigningResponse(req, answer(pubV2.publicDescriptorChecksum))).toEqual({ ok: true })
    expect(verifyEscrowSigningResponse(req, answer('aaaaaaaa')).ok).toBe(false)
  })

  it("deposit record: one output paying the escrow's script; the round is that outpoint; nothing in it claims a confirmation", () => {
    const tx = new bitcoin.Transaction()
    tx.addInput(Buffer.alloc(32, 3), 0)
    tx.addOutput(Buffer.from(pubV2.outputScript, 'hex'), 70_000n)
    expect(gen2DepositOutpoint(tx.toHex(), pubV2.outputScript)).toEqual({ txid: tx.getId(), vout: 0, amountSats: 70_000n })
    const req = gen2DepositRecordSigningRequest('e-1', pubV2, 'regtest', 'SELLER', tx.toHex(), opts)
    expect(checkEscrowSigningRequest(req)).toEqual({ ok: true })
    expect(Object.keys(req.payload).sort()).toEqual(['policy', 'role', 'txHex'])
    expect(checkEscrowSigningRequest({ ...req, roundId: `${tx.getId()}:1` }).ok).toBe(false)
    expect(checkEscrowSigningRequest({ ...req, payload: { ...req.payload, confirmed: true } as never }).ok).toBe(false)
    expect(checkEscrowSigningRequest({ ...req, payload: { ...req.payload, txHex: 'zz' } }).ok).toBe(false)
    const answer = (vout: number) => ({ envelope: 1 as const, escrowId: 'e-1', requestDigest: escrowSigningRequestDigest(req), status: 'signed' as const, payload: { txid: tx.getId(), vout } })
    expect(verifyEscrowSigningResponse(req, answer(0))).toEqual({ ok: true })
    expect(verifyEscrowSigningResponse(req, answer(1)).ok).toBe(false)
  })

  it("possession and destination builders give requests the verifier accepts as their own kind", () => {
    const possession = gen2PossessionSigningRequest({ network: 'regtest', escrowId: 'e-1', role: 'ARBITER_1', challenge: '6c'.repeat(32) }, pubV2, opts)
    expect(checkEscrowSigningRequest(possession)).toEqual({ ok: true })
    const destination = gen2DestinationSigningRequest({ network: 'regtest', escrowId: 'e-1', role: 'BUYER', funded: { txid: FUNDED.txid, vout: 1 }, address: PAYOUT }, pubV2, opts)
    expect(checkEscrowSigningRequest(destination)).toEqual({ ok: true })
    expect(destination.roundId).toBe(`${FUNDED.txid}:1`)
  })
})

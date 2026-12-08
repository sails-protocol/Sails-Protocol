import * as bitcoin from 'bitcoinjs-lib'
import * as ecc from '@bitcoinerlab/secp256k1'
import { ECPairFactory } from 'ecpair'
import {
  bip322MessageHash,
  bip322ToSign,
  bip322ToSpend,
  escrowKeyPossessionAddress,
  escrowKeyPossessionMessage,
  escrowSigningRequestDigest,
  payoutDestinationBip322Message,
  verifyEscrowKeyPossession,
  verifyBip322,
  verifyEscrowSigningResponse,
  type EscrowSigningRequest,
} from '../src/modules/external-signing'
import { bytesToHex } from '../src/encoding'

bitcoin.initEccLib(ecc)
const ECPair = ECPairFactory(ecc)

// Official BIP-322 vectors: github.com/bitcoin/bips bip-0322/basic-test-vectors.json
const P2WPKH = 'bc1q9vza2e8x573nczrlzms0wvx3gsqjx7vavgkx0l'
const P2WSH = 'bc1qp0ahvfh83088w49k405szqgg4f3pptr7p2g06tdxfjcd40z4lh4q95lsz9'
const SIG_EMPTY = 'smpAkcwRAIgM2gBAQqvZX15ZiysmKmQpDrG83avLIT492QBzLnQIxYCIBaTpOaD20qRlEylyxFSeEA2ba9YOixpX8z46TSDtS40ASECx/EgAxlkQpQ9hYjgGu6EBCPMVPwVIVJqO4XCsMvViHI='

describe("BIP-322 simple verification", () => {
  test("message hash and virtual transactions match the BIP vectors", () => {
    expect(bytesToHex(bip322MessageHash(''))).toBe('c90c269c4f8fcbe6880f72a721ddfbf1914268a794cbb21cfafee13770ae19f1')
    expect(bytesToHex(bip322MessageHash('Hello World'))).toBe('f0eb03b1a75ac6d9847f55c624a99169b5dccba2a31f5b23bea77ba270de0a7a')
    const toSpend = bip322ToSpend('Hello World', bitcoin.address.toOutputScript(P2WPKH, bitcoin.networks.bitcoin))
    expect(toSpend.getId()).toBe('b79d196740ad5217771c1098fc4a4b51e0535c32236c71f1ea4d61a2d603352b')
    expect(bip322ToSign(toSpend).getId()).toBe('88737ae86f2077145f93cc4b153ae9a1cb8d56afa511988c149c5c8c9d93bddf')
  })

  test.each([
    ['', SIG_EMPTY],
    ['', 'smpAkgwRQIhAPkJ1Q4oYS0htvyuSFHLxRQpFAY56b70UvE7Dxazen0ZAiAtZfFz1S6T6I23MWI2lK/pcNTWncuyL8UL+oMdydVgzAEhAsfxIAMZZEKUPYWI4BruhAQjzFT8FSFSajuFwrDL1Yhy'],
    ['Hello World', 'smpAkcwRAIgZRfIY3p7/DoVTty6YZbWS71bc5Vct9p9Fia83eRmw2QCICK/ENGfwLtptFluMGs2KsqoNSk89pO7F29zJLUx9a/sASECx/EgAxlkQpQ9hYjgGu6EBCPMVPwVIVJqO4XCsMvViHI='],
    ['Hello World', 'AkcwRAIgZRfIY3p7/DoVTty6YZbWS71bc5Vct9p9Fia83eRmw2QCICK/ENGfwLtptFluMGs2KsqoNSk89pO7F29zJLUx9a/sASECx/EgAxlkQpQ9hYjgGu6EBCPMVPwVIVJqO4XCsMvViHI='],
  ])("accepts the P2WPKH vector for message %j", (message, signature) => {
    expect(verifyBip322(P2WPKH, message, signature, 'mainnet')).toEqual({ ok: true })
  })

  test("refuses a 65-byte P2TR signature whose sighash byte is 0x00", () => {
    const sig = Buffer.from('AUCJYOwOjxYAvatTAGYaVlNXBVyFuc4MwNQkOuK2tl8xhfKDONd0NjfYyNSYcRqeCp8hsAnCEPHAVEkO9h6vbQ/R', 'base64')
    const padded = Buffer.concat([Buffer.from([1, 65]), sig.subarray(2), Buffer.from([0])])
    expect(verifyBip322('bc1pss0zhytly75awhm6x2hhvd5lnzv3vssgrf9axfheq8ldyzn88ges79fler', 'No prefix fallback', padded.toString('base64'), 'mainnet')).toEqual({ ok: false, reason: 'unsupported sighash' })
  })

  test("accepts the P2TR key-path vector", () => {
    expect(verifyBip322('bc1pss0zhytly75awhm6x2hhvd5lnzv3vssgrf9axfheq8ldyzn88ges79fler', 'No prefix fallback', 'AUCJYOwOjxYAvatTAGYaVlNXBVyFuc4MwNQkOuK2tl8xhfKDONd0NjfYyNSYcRqeCp8hsAnCEPHAVEkO9h6vbQ/R', 'mainnet')).toEqual({ ok: true })
  })

  test.each([
    ['wrong message', P2WPKH, 'Wrong message that was not signed', SIG_EMPTY],
    ['wrong address', P2WSH, '', SIG_EMPTY],
    ['invalid base64', P2WPKH, '', 'not-valid-base64!!!'],
    ['empty signature', P2WPKH, '', ''],
    ['empty witness stack', P2WPKH, '', 'smpAA=='],
    ['full variant', 'bc1pyrgrm6cu6n54jrvkdjd9rvyd3xfyu84s2623awu2srn6mxhscwpsm5644w', 'incorrect prefix', 'fulAUDZwFXUp+adN+/UZj5dVrGAbB3zKs1Vcalz5fCF9srxS63eSWNGvH1NYbrBkPt1BJDUyWUz9zgUxfc63/QheT6M'],
    ['address on another network', P2WPKH, '', SIG_EMPTY, 'regtest'],
  ])("refuses %s", (_label, address, message, signature, network = 'mainnet') => {
    expect(verifyBip322(address, message, signature, network as 'mainnet').ok).toBe(false)
  })
})

describe("payout destination BIP-322 message", () => {
  const fields = { commitmentDigest: 'ab'.repeat(32), escrowId: 'esc-1', role: 'BUYER' as const, destination: 'bcrt1qexample', network: 'regtest' as const }

  test("binds network, escrow, role, destination and commitment under a versioned header", () => {
    expect(payoutDestinationBip322Message(fields)).toBe(['Sails payout destination (BIP-322) v1', 'network: regtest', 'escrow: esc-1', 'role: BUYER', 'destination: bcrt1qexample', `commitment: ${'ab'.repeat(32)}`].join('\n'))
  })

  test("refuses a malformed field", () => {
    expect(() => payoutDestinationBip322Message({ ...fields, destination: 'a\nb' })).toThrow('malformed')
  })
})

describe("escrow signing response", () => {
  const net = bitcoin.networks.regtest
  const NUMS = Buffer.from('50929b74c1a04954b78b4b6035e97a5e078a5a0f28ec96d547bfee9ace803ac0', 'hex')
  const buyer = ECPair.makeRandom({ network: net })
  const seller = ECPair.makeRandom({ network: net })
  const xonly = (k: { publicKey: Uint8Array }) => Buffer.from(k.publicKey.subarray(1))
  const leaf = bitcoin.script.compile([xonly(buyer), bitcoin.opcodes.OP_CHECKSIG, xonly(seller), bitcoin.opcodes.OP_CHECKSIGADD, bitcoin.opcodes.OP_2, bitcoin.opcodes.OP_NUMEQUAL])
  const scriptTree = { output: leaf }
  const p2tr = bitcoin.payments.p2tr({ internalPubkey: NUMS, scriptTree, redeem: { output: leaf, redeemVersion: 0xc0 }, network: net })
  const controlBlock = p2tr.witness![p2tr.witness!.length - 1]
  const unsigned = (opts: { witnessUtxo?: boolean } = {}): bitcoin.Psbt => new bitcoin.Psbt({ network: net })
    .addInput({
      hash: '11'.repeat(32), index: 0, tapInternalKey: NUMS,
      ...(opts.witnessUtxo === false ? {} : { witnessUtxo: { script: p2tr.output!, value: 10_000n } }),
      tapLeafScript: [{ leafVersion: 0xc0, script: leaf, controlBlock }],
    })
    .addOutput({ address: p2tr.address!, value: 9_000n })
  // The seller already signed; the buyer's wallet is asked for its signature.
  const sellerSigned = (): bitcoin.Psbt => unsigned().signTaprootInput(0, seller)
  const request: EscrowSigningRequest = { version: 1, asset: 'BTC', network: 'regtest', escrowId: 'esc-1', roundId: 'round-1', operation: 'RELEASE', psbtBase64: sellerSigned().toBase64(), signerPublicKey: xonly(buyer).toString('hex') }
  const digest = escrowSigningRequestDigest(request)
  const answer = (psbt: bitcoin.Psbt) => verifyEscrowSigningResponse(request, { requestDigest: digest, psbtBase64: psbt.toBase64() })
  const walletSigned = (): bitcoin.Psbt => bitcoin.Psbt.fromBase64(request.psbtBase64, { network: net }).signTaprootInput(0, buyer)

  test("accepts a valid new signature by the requesting key", () => {
    expect(answer(walletSigned())).toEqual({ ok: true })
  })

  test("binds the digest to the round, the signer and the context", () => {
    expect(escrowSigningRequestDigest({ ...request, roundId: 'round-2' })).not.toBe(digest)
    expect(escrowSigningRequestDigest({ ...request, signerPublicKey: xonly(seller).toString('hex') })).not.toBe(digest)
    expect(escrowSigningRequestDigest({ ...request, context: { commitmentDigest: 'ab'.repeat(32), payoutRecords: [] } })).not.toBe(digest)
    expect(verifyEscrowSigningResponse({ ...request, roundId: 'round-2' }, { requestDigest: digest, psbtBase64: walletSigned().toBase64() }).ok).toBe(false)
  })

  test("refuses an answer without a new signature", () => {
    expect(answer(bitcoin.Psbt.fromBase64(request.psbtBase64, { network: net }))).toEqual({ ok: false, reason: 'no new signature' })
  })

  test("refuses a signature by a key other than the requesting party's", () => {
    const other = ECPair.makeRandom({ network: net })
    const psbt = bitcoin.Psbt.fromBase64(request.psbtBase64, { network: net })
    psbt.data.inputs[0].tapScriptSig!.push({ pubkey: xonly(other), leafHash: psbt.data.inputs[0].tapScriptSig![0].leafHash, signature: new Uint8Array(64) })
    expect(answer(psbt)).toEqual({ ok: false, reason: 'input 0 signature by another key' })
  })

  test("refuses an invalid signature by the requesting key", () => {
    const psbt = walletSigned()
    const mine = psbt.data.inputs[0].tapScriptSig!.find((s) => Buffer.from(s.pubkey).equals(xonly(buyer)))!
    mine.signature = Uint8Array.from(mine.signature, (b, i) => (i === 10 ? b ^ 1 : b))
    expect(answer(psbt)).toEqual({ ok: false, reason: 'input 0 invalid signature' })
  })

  test("refuses removing the signature already present", () => {
    const psbt = walletSigned()
    psbt.data.inputs[0].tapScriptSig = psbt.data.inputs[0].tapScriptSig!.filter((s) => Buffer.from(s.pubkey).equals(xonly(buyer)))
    expect(answer(psbt)).toEqual({ ok: false, reason: 'input 0 existing signature removed or changed' })
  })

  test("refuses a changed leaf script", () => {
    const psbt = walletSigned()
    psbt.data.inputs[0].tapLeafScript![0].controlBlock = Uint8Array.from(controlBlock, (b, i) => (i === 1 ? b ^ 1 : b))
    expect(answer(psbt)).toEqual({ ok: false, reason: 'input 0 scripts, keys or spent output changed' })
  })

  test("refuses a finalized answer", () => {
    const psbt = walletSigned().finalizeAllInputs()
    expect(answer(psbt)).toEqual({ ok: false, reason: 'input 0 finalized by the wallet' })
  })

  test("refuses a request whose inputs lack witnessUtxo", () => {
    const bare: EscrowSigningRequest = { ...request, psbtBase64: unsigned({ witnessUtxo: false }).toBase64() }
    expect(verifyEscrowSigningResponse(bare, { requestDigest: escrowSigningRequestDigest(bare), psbtBase64: bare.psbtBase64 })).toEqual({ ok: false, reason: 'request input lacks witnessUtxo' })
  })

  test("refuses a rewritten transaction", () => {
    const other = new bitcoin.Psbt({ network: net })
      .addInput({ hash: '11'.repeat(32), index: 0, witnessUtxo: { script: p2tr.output!, value: 10_000n }, tapInternalKey: NUMS, tapLeafScript: [{ leafVersion: 0xc0, script: leaf, controlBlock }] })
      .addOutput({ address: p2tr.address!, value: 8_000n })
      .signTaprootInput(0, buyer)
    expect(answer(other)).toEqual({ ok: false, reason: 'unsigned transaction changed' })
  })

  test("accepts a P2WSH partial signature by the requesting key and refuses another sighash", () => {
    const ms = bitcoin.payments.p2wsh({ redeem: bitcoin.payments.p2ms({ m: 2, pubkeys: [buyer.publicKey, seller.publicKey].sort(Buffer.compare as never), network: net }), network: net })
    const base = new bitcoin.Psbt({ network: net })
      .addInput({ hash: '22'.repeat(32), index: 0, witnessUtxo: { script: ms.output!, value: 10_000n }, witnessScript: ms.redeem!.output! })
      .addOutput({ address: p2tr.address!, value: 9_000n })
    const req: EscrowSigningRequest = { ...request, psbtBase64: base.toBase64(), signerPublicKey: Buffer.from(buyer.publicKey).toString('hex') }
    const d = escrowSigningRequestDigest(req)
    expect(verifyEscrowSigningResponse(req, { requestDigest: d, psbtBase64: bitcoin.Psbt.fromBase64(req.psbtBase64, { network: net }).signInput(0, buyer).toBase64() })).toEqual({ ok: true })
    const none = bitcoin.Psbt.fromBase64(req.psbtBase64, { network: net }).updateInput(0, { sighashType: bitcoin.Transaction.SIGHASH_NONE }).signInput(0, buyer, [bitcoin.Transaction.SIGHASH_NONE])
    expect(verifyEscrowSigningResponse(req, { requestDigest: d, psbtBase64: none.toBase64() })).toEqual({ ok: false, reason: 'input 0 unsupported sighash' })
  })

  test("refuses an answer that signs only one of two inputs holding the signer key", () => {
    const two = new bitcoin.Psbt({ network: net })
    for (const h of ['11', '33']) two.addInput({ hash: h.repeat(32), index: 0, witnessUtxo: { script: p2tr.output!, value: 10_000n }, tapInternalKey: NUMS, tapLeafScript: [{ leafVersion: 0xc0, script: leaf, controlBlock }] })
    two.addOutput({ address: p2tr.address!, value: 19_000n })
    const req: EscrowSigningRequest = { ...request, psbtBase64: two.toBase64() }
    const d = escrowSigningRequestDigest(req)
    const one = bitcoin.Psbt.fromBase64(req.psbtBase64, { network: net }).signTaprootInput(0, buyer)
    expect(verifyEscrowSigningResponse(req, { requestDigest: d, psbtBase64: one.toBase64() })).toEqual({ ok: false, reason: 'input 1 not signed' })
    const both = bitcoin.Psbt.fromBase64(req.psbtBase64, { network: net }).signTaprootInput(0, buyer).signTaprootInput(1, buyer)
    expect(verifyEscrowSigningResponse(req, { requestDigest: d, psbtBase64: both.toBase64() })).toEqual({ ok: true })
  })

  test("refuses garbage", () => {
    expect(verifyEscrowSigningResponse(request, { requestDigest: digest, psbtBase64: 'nope' })).toEqual({ ok: false, reason: 'PSBT does not decode' })
  })
})

// Signature produced by Sparrow 2.5.7 (regtest test seed, m/86'/1'/0'/0/7) in its own BIP322 (Simple) signer.
describe("escrow key possession (BIP-322)", () => {
  const proof = { network: 'regtest' as const, escrowId: 'c0ffee00-0000-4000-8000-000000000001', role: 'BUYER' as const, key: '8cb17723fe17f746503abca6f620f7dbebd828873381dd176f7a602ca59b9f73' }
  const sparrowSig = 'smpAUFHWO49CM293Ocd7jCwbQJx8HSCV4VutH65Oa8zhbkUmtGm5eRm1UjPmYPHXFay/vOZ09EYhrUmXVr+1qmTLjjJAQ=='

  it("derives the key's own BIP-86 address", () => {
    expect(escrowKeyPossessionAddress(proof.key, 'regtest')).toBe('bcrt1p7pf5fzxuyyvf0mf9jlxs0rdx87s96h5n6naa7vhndqhaqem6w63q86xftr')
  })

  it("accepts a third-party wallet's signature over the bound message", () => {
    expect(verifyEscrowKeyPossession(proof, sparrowSig)).toEqual({ ok: true })
  })

  it("refuses the same signature for another role, escrow or network", () => {
    expect(verifyEscrowKeyPossession({ ...proof, role: 'SELLER' }, sparrowSig).ok).toBe(false)
    expect(verifyEscrowKeyPossession({ ...proof, escrowId: 'c0ffee00-0000-4000-8000-000000000002' }, sparrowSig).ok).toBe(false)
    expect(verifyEscrowKeyPossession({ ...proof, network: 'testnet' }, sparrowSig).ok).toBe(false)
  })

  it("refuses a malformed or invalid key without throwing", () => {
    expect(verifyEscrowKeyPossession({ ...proof, key: proof.key.toUpperCase() }, sparrowSig)).toEqual({ ok: false, reason: 'key possession: key must be a valid x-only key' })
    expect(verifyEscrowKeyPossession({ ...proof, key: 'ff'.repeat(32) }, sparrowSig).ok).toBe(false)
    expect(() => escrowKeyPossessionMessage({ ...proof, escrowId: 'a\nb' })).toThrow('malformed')
  })
})

import * as bitcoin from 'bitcoinjs-lib'
import * as ecc from '@bitcoinerlab/secp256k1'
import { ECPairFactory } from 'ecpair'
import {
  bip322MessageHash,
  bip322ToSign,
  bip322ToSpend,
  escrowSigningRequestDigest,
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

describe("escrow signing response", () => {
  const key = ECPair.makeRandom()
  const payment = bitcoin.payments.p2wpkh({ pubkey: key.publicKey, network: bitcoin.networks.regtest })
  const unsigned = (): bitcoin.Psbt => new bitcoin.Psbt({ network: bitcoin.networks.regtest })
    .addInput({ hash: '11'.repeat(32), index: 0, witnessUtxo: { script: payment.output!, value: 10_000n } })
    .addOutput({ address: payment.address!, value: 9_000n })
  const request: EscrowSigningRequest = { version: 1, asset: 'BTC', network: 'regtest', escrowId: 'esc-1', roundId: 'round-1', operation: 'RELEASE', psbtBase64: unsigned().toBase64() }
  const digest = escrowSigningRequestDigest(request)
  const signed = (): string => unsigned().signInput(0, key).toBase64()

  test("accepts the same transaction with a new signature", () => {
    expect(verifyEscrowSigningResponse(request, { requestDigest: digest, psbtBase64: signed() })).toEqual({ ok: true })
  })

  test("binds the digest to the round", () => {
    expect(escrowSigningRequestDigest({ ...request, roundId: 'round-2' })).not.toBe(digest)
    expect(verifyEscrowSigningResponse({ ...request, roundId: 'round-2' }, { requestDigest: digest, psbtBase64: signed() }).ok).toBe(false)
  })

  test("refuses an answer without a new signature", () => {
    expect(verifyEscrowSigningResponse(request, { requestDigest: digest, psbtBase64: request.psbtBase64 })).toEqual({ ok: false, reason: 'no new signature' })
  })

  test("refuses a rewritten transaction", () => {
    const other = new bitcoin.Psbt({ network: bitcoin.networks.regtest })
      .addInput({ hash: '11'.repeat(32), index: 0, witnessUtxo: { script: payment.output!, value: 10_000n } })
      .addOutput({ address: payment.address!, value: 8_000n })
      .signInput(0, key)
    expect(verifyEscrowSigningResponse(request, { requestDigest: digest, psbtBase64: other.toBase64() })).toEqual({ ok: false, reason: 'unsigned transaction changed' })
  })

  test("refuses garbage", () => {
    expect(verifyEscrowSigningResponse(request, { requestDigest: digest, psbtBase64: 'nope' })).toEqual({ ok: false, reason: 'PSBT does not decode' })
  })
})

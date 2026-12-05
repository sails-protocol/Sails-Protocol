// tests/participantPubkey.test.ts
//
// DEP-065 - a participant public key is only usable if it is a real compressed secp256k1 curve point, and a key that is
// not a point is never able to abort a check made for the other keys. Real keys and the real tiny-secp256k1; no mocks.
import { createHash } from 'crypto'
import * as productionEcc from 'tiny-secp256k1'
import { EscrowError } from '../src/common/errors'
import {
  PUBKEY_HEX_PATTERN,
  isValidCompressedPubkey,
  assertValidCompressedPubkey,
  verifyEcdsaNoThrow,
} from '../src/modules/open-settlement/participant-pubkey'
import { NOT_BELOW_PRIME_PUBKEY_HEX, offCurvePubkeyHex } from './helpers/offCurvePubkey'

const hex = (b: Uint8Array) => Buffer.from(b).toString('hex')
const scalar = (label: string) => createHash('sha256').update(`dep065-${label}`).digest()
const VALID = hex(productionEcc.pointFromScalar(scalar('valid'), true)!)
const VALID_ODD = (() => { for (let i = 0; ; i++) { const k = hex(productionEcc.pointFromScalar(scalar(`odd-${i}`), true)!); if (k.startsWith('03')) return k } })()
const NOT_BELOW_P = NOT_BELOW_PRIME_PUBKEY_HEX
const OFF_CURVE = offCurvePubkeyHex()

describe("participant public key validity", () => {
  it("accepts real compressed keys of both parities, as hex and as bytes", () => {
    for (const k of [VALID, VALID_ODD, VALID.toUpperCase()]) {
      expect(isValidCompressedPubkey(k)).toBe(true)
      expect(() => assertValidCompressedPubkey(k, 'buyer')).not.toThrow()
    }
    expect(isValidCompressedPubkey(Uint8Array.from(Buffer.from(VALID, 'hex')))).toBe(true)
  })

  it("rejects a well-shaped key that is not a curve point (both x >= p and x < p without a point)", () => {
    for (const k of [NOT_BELOW_P, OFF_CURVE]) {
      expect(PUBKEY_HEX_PATTERN.test(k)).toBe(true) // the shape check alone lets it through
      expect(productionEcc.isPoint(Buffer.from(k, 'hex'))).toBe(false)
      expect(isValidCompressedPubkey(k)).toBe(false)
      expect(() => assertValidCompressedPubkey(k, 'seller')).toThrow(EscrowError)
      expect(() => assertValidCompressedPubkey(k, 'seller')).toThrow('seller pubkey must be a valid compressed secp256k1 public key')
    }
  })

  it("rejects wrong shapes without throwing out of the predicate", () => {
    const uncompressed = hex(productionEcc.pointFromScalar(scalar('valid'), false)!)
    for (const k of ['', 'zz', VALID.slice(2), '04' + VALID.slice(2), uncompressed, VALID + '00']) {
      expect(isValidCompressedPubkey(k)).toBe(false)
    }
    expect(isValidCompressedPubkey(new Uint8Array(33))).toBe(false)
    expect(isValidCompressedPubkey(new Uint8Array(0))).toBe(false)
  })

  it("verifies a real signature with a valid key and never throws for an invalid key", () => {
    const d = scalar('signer')
    const pub = productionEcc.pointFromScalar(d, true)!
    const digest = scalar('digest')
    const sig = productionEcc.sign(digest, d)
    expect(verifyEcdsaNoThrow(digest, pub, sig)).toBe(true)
    expect(verifyEcdsaNoThrow(scalar('other digest'), pub, sig)).toBe(false)
    for (const k of [NOT_BELOW_P, OFF_CURVE]) {
      const bad = Uint8Array.from(Buffer.from(k, 'hex'))
      expect(() => verifyEcdsaNoThrow(digest, bad, sig)).not.toThrow()
      expect(verifyEcdsaNoThrow(digest, bad, sig)).toBe(false)
    }
    // the matcher keeps working for the valid key after many invalid ones (no state left behind)
    for (let i = 0; i < 5000; i++) verifyEcdsaNoThrow(digest, Uint8Array.from(Buffer.from(OFF_CURVE, 'hex')), sig)
    expect(verifyEcdsaNoThrow(digest, pub, sig)).toBe(true)
  })
})

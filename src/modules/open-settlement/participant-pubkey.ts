/**
 * Participant public-key validity (DEP-065).
 *
 * The registration regex only checks the SHAPE of a compressed secp256k1 key (33 bytes, 02/03 prefix). A well-shaped
 * key can still be a point that is not on the curve, which no signature can ever match. Two rules follow:
 *   - a NEW registration (and a new deposit address / funding) must be a real curve point: assertValidCompressedPubkey();
 *   - when a key is only being MATCHED against a signature (verification, recovery), an invalid key simply does not
 *     match: it must never abort the check for the other keys of a 2-of-3 script. verifyEcdsaNoThrow() is that matcher.
 * The primitive is tiny-secp256k1's own isPoint(), the library the server already verifies with.
 */
import * as ecc from 'tiny-secp256k1'
import { EscrowError } from '../../common/errors'

// 33-byte compressed secp256k1 pubkey, hex: the canonical client-submitted format (shape only; see isValidCompressedPubkey).
export const PUBKEY_HEX_PATTERN = /^0[23][0-9a-fA-F]{64}$/

/** True only for a 33-byte compressed key (02/03 prefix) that is a point on the curve. Never throws. */
export function isValidCompressedPubkey(key: string | Uint8Array): boolean {
  try {
    const bytes = typeof key === 'string' ? (PUBKEY_HEX_PATTERN.test(key) ? Uint8Array.from(Buffer.from(key, 'hex')) : null) : key
    if (!bytes || bytes.length !== 33 || (bytes[0] !== 2 && bytes[0] !== 3)) return false
    return ecc.isPoint(bytes)
  } catch {
    return false
  }
}

/** Registration and new-script boundary: rejects a key that is not a valid curve point, with a stable client error. */
export function assertValidCompressedPubkey(key: string | Uint8Array, role?: string): void {
  if (!isValidCompressedPubkey(key)) {
    throw new EscrowError(`${role ? `${role} ` : ''}pubkey must be a valid compressed secp256k1 public key`)
  }
}

/** Signature check where an invalid key means "does not match": returns false instead of throwing. */
export function verifyEcdsaNoThrow(hash: Uint8Array, pubkey: Uint8Array, signature: Uint8Array): boolean {
  if (!isValidCompressedPubkey(pubkey)) return false
  try {
    return ecc.verify(hash, pubkey, signature)
  } catch {
    return false
  }
}

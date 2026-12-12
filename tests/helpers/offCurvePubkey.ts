// A compressed secp256k1 key that is well shaped (66 hex chars, 02 prefix, x below the field prime) but is NOT a curve point.
// Procedure: x^3 + 7 must have no square root mod p; Euler's criterion says that is the case exactly when (x^3 + 7)^((p-1)/2) = p - 1.
// The smallest such x is found by trial, so the vector is derived here and not pasted as an opaque constant.
const P = 0xfffffffffffffffffffffffffffffffffffffffffffffffffffffffefffffc2fn

function powMod(base: bigint, exponent: bigint): bigint {
  let result = 1n
  let b = base % P
  let e = exponent
  while (e > 0n) {
    if (e & 1n) result = (result * b) % P
    b = (b * b) % P
    e >>= 1n
  }
  return result
}

export function offCurvePubkeyHex(): string {
  for (let x = 1n; ; x++) {
    if (powMod((x * x * x + 7n) % P, (P - 1n) / 2n) === P - 1n) return '02' + x.toString(16).padStart(64, '0')
  }
}

/** The other malformed class: x is not below the field prime, so the shape check passes but no point has that x. */
export const NOT_BELOW_PRIME_PUBKEY_HEX = '02' + 'ff'.repeat(32)

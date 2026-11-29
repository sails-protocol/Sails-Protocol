// tests/tinySecpGhsaRegression.test.ts
//
// DEP-043 - tiny-secp256k1 >= 2.2.5 behaviour that the server relies on, tested against the REAL installed module:
//   (1) malformed compressed points are rejected cleanly, over and over, and the shared WASM instance keeps working afterwards;
//   (2) recover() with an out-of-range recovery id is rejected cleanly;
//   (3) a tweak that sums to the point at infinity is reported as false even after a previous valid result;
//   (4) the legitimate operations agree with an independent implementation (@noble/curves), byte for byte where deterministic.
// The first group runs in a CHILD process: the module keeps one WASM instance per process, so a process that misbehaves must
// never be able to affect the other suites of this Jest worker.
import { spawnSync } from 'child_process'
import * as productionEcc from 'tiny-secp256k1' // the library the server verifies with
import { secp256k1, schnorr } from '@noble/curves/secp256k1'

const MODULE = require.resolve('tiny-secp256k1')
const hex = (b: Uint8Array) => Buffer.from(b).toString('hex')
const unhex = (h: string) => Uint8Array.from(Buffer.from(h, 'hex'))
const filled = (n: number, v: number) => new Uint8Array(n).fill(v)
const scalar = (n: bigint) => unhex(n.toString(16).padStart(64, '0'))
const N = secp256k1.CURVE.n
const P = secp256k1.CURVE.Fp.ORDER

/** A compressed key whose x coordinate is below p but has no curve point (x^3 + 7 is a non-residue mod p), found by Euler's criterion. */
function offCurveBelowP(): Uint8Array {
  const pow = (b: bigint, e: bigint) => { let r = 1n; b %= P; while (e > 0n) { if (e & 1n) r = (r * b) % P; b = (b * b) % P; e >>= 1n } return r }
  for (let x = 1n; ; x++) {
    const rhs = (x * x * x + 7n) % P
    if (pow(rhs, (P - 1n) / 2n) === P - 1n) return Uint8Array.from([2, ...scalar(x)])
  }
}
const VECTORS: Array<[string, Uint8Array]> = [
  ["x not below the field prime", Uint8Array.from([2, ...filled(32, 0xff)])],
  ["x below the field prime, no curve point", offCurveBelowP()]
]

// Worker run by the child process: many invalid calls per operation, with a valid and a negative control every 1000 calls.
const WORKER = `
const ecc = require(${JSON.stringify(MODULE)})
const [vector] = process.argv.slice(1)
const BAD = Uint8Array.from(Buffer.from(vector, 'hex'))
const d = new Uint8Array(32); d[31] = 1
const h = new Uint8Array(32).fill(0x11), h2 = new Uint8Array(32).fill(0x22)
const Q = ecc.pointFromScalar(d, true), sig = ecc.sign(h, d)
const control = () => ecc.verify(h, Q, sig) === true && ecc.verify(h2, Q, sig) === false
const ops = {
  verify: () => ecc.verify(h, BAD, sig),
  pointAdd: () => ecc.pointAdd(Q, BAD),
  pointCompress: () => ecc.pointCompress(BAD, true),
  pointMultiply: () => ecc.pointMultiply(BAD, d),
  pointAddScalar: () => ecc.pointAddScalar(BAD, d)
}
const result = {}
for (const [name, call] of Object.entries(ops)) {
  const types = {}; let accepted = 0, controlOk; try { controlOk = control() } catch { controlOk = false }
  for (let i = 1; i <= 12000 && controlOk; i++) {
    try { if (call()) accepted++ } catch (e) { const t = (e && e.constructor && e.constructor.name) || 'unknown'; types[t] = (types[t] || 0) + 1 }
    if (i % 1000 === 0) { try { controlOk = control() } catch { controlOk = false } }
  }
  result[name] = { types, accepted, controlOk }
}
console.log(JSON.stringify(result))
`

describe("tiny-secp256k1 behaviour under malformed input", () => {
  for (const [label, vector] of VECTORS) {
    it(`rejects malformed compressed keys without poisoning the module (${label})`, () => {
      expect(vector.length).toBe(33)
      const run = spawnSync(process.execPath, ['-e', WORKER, hex(vector)], { encoding: 'utf8', timeout: 120_000 })
      expect(run.status).toBe(0)
      const result = JSON.parse(run.stdout.trim().split('\n').pop()!)
      for (const [op, r] of Object.entries<{ types: Record<string, number>; accepted: number; controlOk: boolean }>(result)) {
        expect({ op, controlOk: r.controlOk }).toEqual({ op, controlOk: true })
        expect({ op, accepted: r.accepted }).toEqual({ op, accepted: 0 })
        expect({ op, wasmTraps: r.types.RuntimeError ?? 0 }).toEqual({ op, wasmTraps: 0 })
      }
    }, 150_000)
  }

  it("rejects out-of-range recovery ids cleanly and keeps working", () => {
    const d = scalar(1n), h = filled(32, 0x11)
    const sig = productionEcc.sign(h, d)
    for (const id of [4, -1, 1.5, NaN, 255]) {
      for (let i = 0; i < 2000; i++) expect(() => productionEcc.recover(h, sig, id as unknown as 0)).toThrow(TypeError)
    }
    expect(productionEcc.verify(h, productionEcc.pointFromScalar(d, true)!, sig)).toBe(true)
  })

  it("reports a tweak that sums to infinity as false, with or without a parity, even after a valid result", () => {
    const x = productionEcc.xOnlyPointFromScalar(scalar(1n))
    const ok = productionEcc.xOnlyPointAddTweak(x, scalar(1n))!
    expect(productionEcc.xOnlyPointAddTweakCheck(x, scalar(1n), ok.xOnlyPubkey, ok.parity)).toBe(true) // leaves a result behind
    for (const parity of [undefined, 0, 1] as const) {
      expect(productionEcc.xOnlyPointAddTweakCheck(x, scalar(N - 1n), x, parity)).toBe(false)
      expect(productionEcc.xOnlyPointAddTweakCheck(x, scalar(N - 1n), ok.xOnlyPubkey, parity)).toBe(false)
    }
  })
})

describe("tiny-secp256k1 legitimate operations agree with an independent implementation", () => {
  const privs = [1n, 2n, 7n, N - 1n, 0x1234567890abcdef1234567890abcdef1234567890abcdef1234567890abcdefn % N]
  const msgs = [filled(32, 0x00), filled(32, 0x11), filled(32, 0xff)]

  it("derives the same public keys and sums", () => {
    for (const p of privs) {
      const ours = productionEcc.pointFromScalar(scalar(p), true)!
      expect(hex(ours)).toBe(hex(secp256k1.getPublicKey(scalar(p), true)))
      expect(hex(productionEcc.pointCompress(productionEcc.pointFromScalar(scalar(p), false)!, true))).toBe(hex(ours))
      const one = productionEcc.pointFromScalar(scalar(1n), true)!
      if (p === N - 1n) expect(productionEcc.pointAdd(ours, one, true)).toBeNull() // (n-1)G + G is the point at infinity
      else expect(hex(productionEcc.pointAdd(ours, one, true)!)).toBe(hex(secp256k1.ProjectivePoint.fromHex(ours).add(secp256k1.ProjectivePoint.BASE).toRawBytes(true)))
      const mul = secp256k1.ProjectivePoint.fromHex(ours).multiply(3n).toRawBytes(true)
      expect(hex(productionEcc.pointMultiply(ours, scalar(3n), true)!)).toBe(hex(mul))
    }
  })

  it("signs ECDSA deterministically like RFC 6979 low-S, verifies both ways, and recovers the signer", () => {
    for (const p of privs) for (const m of msgs) {
      const sig = productionEcc.sign(m, scalar(p))
      const theirs = secp256k1.sign(m, scalar(p), { lowS: true })
      expect(hex(sig)).toBe(hex(theirs.toCompactRawBytes()))
      const pub = productionEcc.pointFromScalar(scalar(p), true)!
      expect(productionEcc.verify(m, pub, sig)).toBe(true)
      expect(secp256k1.verify(sig, m, pub)).toBe(true)
      const recovered = [0, 1].map((id) => productionEcc.recover(m, sig, id as 0 | 1, true)).filter(Boolean).map((k) => hex(k!))
      expect(recovered).toContain(hex(pub))
    }
  })

  it("signs and verifies Schnorr across both implementations", () => {
    for (const p of privs) for (const m of msgs) {
      const xonly = productionEcc.xOnlyPointFromScalar(scalar(p))
      expect(hex(xonly)).toBe(hex(schnorr.getPublicKey(scalar(p))))
      const ours = productionEcc.signSchnorr(m, scalar(p))
      expect(productionEcc.verifySchnorr(m, xonly, ours)).toBe(true)
      expect(schnorr.verify(ours, m, xonly)).toBe(true)
      expect(productionEcc.verifySchnorr(m, xonly, schnorr.sign(m, scalar(p)))).toBe(true)
    }
  })
})

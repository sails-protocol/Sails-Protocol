// 12 or 24 words. Written BEFORE the vault change: it states what must hold.
import { validateMnemonic } from '@scure/bip39'
import { wordlist } from '@scure/bip39/wordlists/english.js'
import { entropyFromPhrase, fingerprintOf, isSealed, newEntropy, open, phraseCheckPositions, phraseOf, seal, seedOf } from '../src/escrow-signer/vault'

const hex = (u: Uint8Array) => Array.from(u, (b) => b.toString(16).padStart(2, '0')).join('')
const ZERO32 = new Uint8Array(32)
const ZERO16 = new Uint8Array(16)


describe("escrow signer: 12 or 24 words", () => {
  it("creation: the person picks 12 or 24; the secret is 16 or 32 bytes and nothing else", () => {
    expect(newEntropy(12)).toHaveLength(16)
    expect(newEntropy(24)).toHaveLength(32)
    expect(phraseOf(newEntropy(12))).toHaveLength(12)
    expect(phraseOf(newEntropy(24))).toHaveLength(24)
    expect(() => newEntropy(18 as 12)).toThrow()
  })

  it("restore accepts a valid 12 or 24 word phrase and refuses every other count, a bad checksum or a bad word", () => {
    const w12 = phraseOf(ZERO16), w24 = phraseOf(ZERO32)
    expect(w12.join(' ')).toBe('abandon '.repeat(11) + 'about') // standard BIP-39 vector
    expect(entropyFromPhrase(w12.join(' '))).toEqual(ZERO16)
    expect(entropyFromPhrase(w24.join(' '))).toEqual(ZERO32)
    for (const n of [11, 13, 15, 18, 21, 23, 25]) expect(entropyFromPhrase(phraseOf(new Uint8Array(32)).concat(w24).slice(0, n).join(' '))).toBeNull()
    expect(entropyFromPhrase([...w12.slice(0, 11), 'abandon'].join(' '))).toBeNull() // checksum
    expect(entropyFromPhrase([...w12.slice(0, 11), 'notaword'].join(' '))).toBeNull()
  })

  it("the keys of existing wallets do not change: fixed BIP-39 seeds and fingerprints for both sizes", () => {
    expect(hex(seedOf(ZERO32)).startsWith('408b285c123836004f4b8842c89324c1')).toBe(true)
    expect(fingerprintOf(ZERO32)).toBe('5436d724')
    expect(hex(seedOf(ZERO16)).startsWith('5eb00bbddcf069084889a8ab91555681')).toBe(true)
    expect(fingerprintOf(ZERO16)).toBe('73c5da0a')
    expect(seedOf(ZERO16)).toHaveLength(64)
  })

  it("the three-word check draws from the phrase the person has (12 or 24 positions)", () => {
    const seen: number[] = []
    const seq = [11, 3, 3, 7]
    expect(phraseCheckPositions((n) => { seen.push(n); return seq.shift()! }, 12)).toEqual([3, 7, 11])
    expect(new Set(seen)).toEqual(new Set([12]))
  })

  it.each([12, 24] as const)("the draw for %i words gives three different valid positions and reaches every word", (count) => {
    const reached = new Set<number>()
    for (let i = 0; i < 2000; i++) {
      const drawn = phraseCheckPositions(undefined, count)
      expect(new Set(drawn).size).toBe(3)
      for (const p of drawn) { expect(Number.isInteger(p) && p >= 0 && p < count).toBe(true); reached.add(p) }
    }
    expect(reached.size).toBe(count)
  })

  it.each([
    [12, [12, 31, 0, 0x20, 11, 0xec, 5], [0, 5, 11]],
    [24, [24, 31, 0, 0x40, 23, 0xf8, 9], [0, 9, 23]],
  ] as const)("the draw for %i words discards a value out of range, and a repeated one does not count twice", (count, bytes, expected) => {
    const queue: number[] = [...bytes]
    const spy = jest.spyOn(globalThis.crypto, 'getRandomValues').mockImplementation((array) => {
      if (queue.length === 0) throw new Error('more draws than expected')
      ;(array as unknown as Uint8Array)[0] = queue.shift()!
      return array
    })
    try {
      expect(phraseCheckPositions(undefined, count)).toEqual(expected)
    } finally {
      spy.mockRestore()
    }
    expect(queue).toEqual([])
  })

  it("backup: both sizes seal and open, the file is 64 or 96 hex, and a wrong size is refused", async () => {
    const e12 = new Uint8Array(16).fill(5), e24 = new Uint8Array(32).fill(6)
    const s12 = await seal(e12, 'correct horse battery'), s24 = await seal(e24, 'correct horse battery')
    expect(s12.ciphertext).toMatch(/^[0-9a-f]{64}$/)
    expect(s24.ciphertext).toMatch(/^[0-9a-f]{96}$/)
    expect(isSealed(s12)).toBe(true)
    expect(isSealed(s24)).toBe(true)
    await expect(open(s12, 'correct horse battery')).resolves.toEqual(e12)
    await expect(open(s24, 'correct horse battery')).resolves.toEqual(e24)
    await expect(open(s12, 'wrong password!')).rejects.toThrow('wrong password')
    await expect(seal(new Uint8Array(24), 'correct horse battery')).rejects.toThrow('the secret is 16 or 32 bytes')
    expect(isSealed({ ...s12, ciphertext: s12.ciphertext.slice(0, 60) })).toBe(false) // neither 64 nor 96
  }, 60_000)

  it("P1: VALID 15, 18 and 21 word phrases (right checksum, made by the reference library) are refused by count", () => {
    const valid = [
      'before slab path face tennis argue various cotton profit marble educate learn embrace student excess',
      'blouse twelve peanut fluid buyer asset account rally quit pond elegant man match sunny garment loud edit front',
      'brisk arctic pepper giant garden autumn balance crack record side embrace mom simple swarm hire again engine lake common rose crawl',
    ]
    for (const [i, phrase] of valid.entries()) {
      expect(phrase.split(' ')).toHaveLength([15, 18, 21][i]!)
      expect(validateMnemonic(phrase, wordlist)).toBe(true) // valid for BIP-39, so only the count can be the reason
      expect(entropyFromPhrase(phrase)).toBeNull()
    }
  })

  it("P5: a version 1 backup of 12 words (64 hex ciphertext, no new field) opens, same fingerprint", async () => {
    const backup = {
      format: 'sails-escrow-signer-backup', version: 1,
      kdf: { name: 'PBKDF2-SHA256', iterations: 600000, salt: '03030303030303030303030303030303' },
      iv: '040404040404040404040404',
      ciphertext: '9f553932d2b2bd277f07929bba02305026a423aef318711e35c8ca08407e23b0',
      fingerprint: 'dbe8ea92',
    }
    expect(isSealed(backup)).toBe(true)
    const entropy = await open(backup as never, 'correct horse battery')
    expect(entropy).toEqual(new Uint8Array(16).fill(5))
    expect(fingerprintOf(entropy)).toBe(backup.fingerprint)
  }, 60_000)
})

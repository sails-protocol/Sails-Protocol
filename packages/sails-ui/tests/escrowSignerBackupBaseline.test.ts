// Baseline for the 12/24-word change. These cases use ONLY what the CURRENT vault.ts exports, so they run
// (and must pass) before any change; run alone with: jest tests/escrowSignerBackupBaseline.test.ts --runInBand.
import { encryptedRegistry, fingerprintOf, isSealed, loadSealed, open, phraseOf, seal, storeSealed, type KeyValue } from '../src/escrow-signer/vault'

const kv = (): KeyValue & { raw: Map<string, string> } => {
  const raw = new Map<string, string>()
  return {
    raw, get: async (k) => raw.get(k), put: async (k, v) => { raw.set(k, v) }, keys: async (p) => [...raw.keys()].filter((k) => k.startsWith(p)),
    putIf: async (k, expected, v) => { if (raw.get(k) !== expected) return false; raw.set(k, v); return true },
  }
}
const hex = (u: Uint8Array) => Array.from(u, (b) => b.toString(16).padStart(2, '0')).join('')
const PW = 'correct horse battery'
const ENTROPY = new Uint8Array(32).fill(7)

// P2: written by the 24-word-only code (PBKDF2-SHA256 600000, AES-GCM, 32 bytes of 7, fixed salt/iv).
const OLD_BACKUP = {
  format: 'sails-escrow-signer-backup', version: 1,
  kdf: { name: 'PBKDF2-SHA256', iterations: 600000, salt: '01010101010101010101010101010101' },
  iv: '020202020202020202020202',
  ciphertext: '4aa1add248649b93db9057a4c7296c3fad2e19bcb60b0a510a1ba61e5ee8a4eff8460191d854ad1b43b45d06d7eecbd3',
  fingerprint: 'bb2b6050',
}

describe("escrow signer backup: baseline on the current vault", () => {
  it("P2: the old 24-word backup opens with the same fingerprint", async () => {
    expect(isSealed(OLD_BACKUP)).toBe(true)
    const entropy = await open(OLD_BACKUP as never, PW)
    expect(entropy).toEqual(ENTROPY)
    expect(fingerprintOf(entropy)).toBe(OLD_BACKUP.fingerprint)
  }, 60_000)

  it("P3: one changed byte in the ciphertext, the iv or the salt is refused; a changed fingerprint is refused (not recalculated)", async () => {
    const flip = (h: string, at: number) => h.slice(0, at) + (h[at] === '0' ? '1' : '0') + h.slice(at + 1)
    const s = await seal(ENTROPY, PW)
    await expect(open({ ...s, ciphertext: flip(s.ciphertext, 10) }, PW)).rejects.toThrow('wrong password')
    await expect(open({ ...s, ciphertext: flip(s.ciphertext, s.ciphertext.length - 1) }, PW)).rejects.toThrow('wrong password') // the GCM tag
    await expect(open({ ...s, iv: flip(s.iv, 3) }, PW)).rejects.toThrow('wrong password')
    await expect(open({ ...s, kdf: { ...s.kdf, salt: flip(s.kdf.salt, 3) } }, PW)).rejects.toThrow('wrong password')
    // The fingerprint is checked AFTER decrypting, against the keys of the opened secret: a different one refuses, it never rewrites it.
    const swapped = { ...s, fingerprint: s.fingerprint === 'deadbeef' ? 'cafebabe' : 'deadbeef' }
    expect(isSealed(swapped)).toBe(true)
    await expect(open(swapped, PW)).rejects.toThrow('does not match its fingerprint')
  }, 120_000)

  it("P4: nothing in clear: neither the backup JSON nor what the browser stores holds the entropy hex or the words", async () => {
    const s = await seal(ENTROPY, PW)
    const words = phraseOf(ENTROPY).join(' ')
    const store = kv()
    await storeSealed(store, s)
    await encryptedRegistry(store, ENTROPY) // opens the registry store; entries are written encrypted
    const stored = [...store.raw.values()].join('\n')
    for (const text of [JSON.stringify(s), stored]) {
      expect(text).not.toContain(hex(ENTROPY))
      expect(text).not.toContain(words)
      expect(text).not.toContain(words.split(' ')[0] + ' ' + words.split(' ')[1]) // not even two words in a row
    }
    await expect(loadSealed(store)).resolves.toEqual(s)
  }, 60_000)
})

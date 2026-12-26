/**
 * Escrow signer vault. The secret is the entropy (16 or 32 bytes) of a 12 or 24 word BIP-39 phrase, created and typed only in this
 * signer. The phrase recovers the keys; the encrypted backup file (the same entropy, PBKDF2-SHA256 600k + AES-256-GCM
 * with the person's password) is the alternative. Neither recovers the escrows' policies: those are in each escrow's
 * recovery file. Registered escrows are kept in this origin's storage, encrypted with a key derived from the secret.
 * Imports nothing from the Market.
 */
import { entropyToMnemonic, mnemonicToEntropy, mnemonicToSeedSync, validateMnemonic } from '@scure/bip39'
import { wordlist } from '@scure/bip39/wordlists/english.js'
import { HDKey } from '@scure/bip32'
import type { Gen2Registration, Gen2RegistryStore } from '../../../sails-sdk/src/modules/gen2-signer'

export const BACKUP_FORMAT = 'sails-escrow-signer-backup'
const PBKDF2_ITERATIONS = 600_000
const PBKDF2_MAX_ITERATIONS = 10_000_000 // a file cannot make the page hang
export const MIN_PASSWORD_LENGTH = 8

/** What is stored locally and what the backup file contains. Never the secret in clear. */
export interface SealedSecret {
  format: typeof BACKUP_FORMAT
  version: 1
  kdf: { name: 'PBKDF2-SHA256'; iterations: number; salt: string }
  iv: string
  ciphertext: string
  /** Master key fingerprint, shown to confirm a restore gave the same keys. Not secret. */
  fingerprint: string
}

const hex = (b: Uint8Array) => Array.from(b, (x) => x.toString(16).padStart(2, '0')).join('')
const unhex = (h: string) => Uint8Array.from(String(h).match(/../g) ?? [], (x) => parseInt(x, 16))
const utf8 = (s: string) => new TextEncoder().encode(s)

/** 12 words = 16 bytes, 24 words = 32 bytes: the person chooses; nothing else is accepted. */
export const newEntropy = (words: 12 | 24 = 24): Uint8Array => {
  if (words !== 12 && words !== 24) throw new Error('the phrase has 12 or 24 words')
  return crypto.getRandomValues(new Uint8Array(words === 12 ? 16 : 32))
}
export const phraseOf = (entropy: Uint8Array): string[] => entropyToMnemonic(entropy, wordlist).split(' ')
/** Normalized words, or null when they are not a valid 12 or 24 word phrase (checksum included; 15, 18 and 21 words are refused). */
export function entropyFromPhrase(text: string): Uint8Array | null {
  const words = String(text).normalize('NFKD').toLowerCase().trim().split(/\s+/)
  if ((words.length !== 12 && words.length !== 24) || !validateMnemonic(words.join(' '), wordlist)) return null
  return mnemonicToEntropy(words.join(' '), wordlist)
}
/** The BIP-32 master seed of the phrase (no BIP-39 passphrase). */
export const seedOf = (entropy: Uint8Array): Uint8Array => mnemonicToSeedSync(phraseOf(entropy).join(' '))
export const fingerprintOf = (entropy: Uint8Array): string => HDKey.fromMasterSeed(seedOf(entropy)).fingerprint.toString(16).padStart(8, '0')

/** Positions (0-based) the person must type back to show the phrase was written down. A value past the last word is drawn again, never adjusted, so every word is equally likely. */
export function phraseCheckPositions(random: (n: number) => number = (n) => {
  let position: number
  do position = crypto.getRandomValues(new Uint8Array(1))[0]! & 31
  while (position >= n)
  return position
}, wordCount: 12 | 24 = 24): number[] {
  const set = new Set<number>()
  while (set.size < 3) set.add(random(wordCount))
  return [...set].sort((a, b) => a - b)
}
export function phraseCheckPasses(entropy: Uint8Array, answers: Record<number, string>): boolean {
  const words = phraseOf(entropy)
  const keys = Object.keys(answers)
  return keys.length === 3 && keys.every((k) => words[Number(k)] === String(answers[Number(k)]).normalize('NFKD').trim().toLowerCase())
}

async function aesKey(password: string, salt: Uint8Array, iterations: number): Promise<CryptoKey> {
  const base = await crypto.subtle.importKey('raw', utf8(password.normalize('NFC')), 'PBKDF2', false, ['deriveKey'])
  return crypto.subtle.deriveKey({ name: 'PBKDF2', hash: 'SHA-256', salt: salt as BufferSource, iterations }, base, { name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt'])
}

export async function seal(entropy: Uint8Array, password: string): Promise<SealedSecret> {
  if (entropy.length !== 16 && entropy.length !== 32) throw new Error('the secret is 16 or 32 bytes')
  if (Array.from(password.normalize('NFC')).length < MIN_PASSWORD_LENGTH) throw new Error('password too short')
  const salt = crypto.getRandomValues(new Uint8Array(16))
  const iv = crypto.getRandomValues(new Uint8Array(12))
  const ct = await crypto.subtle.encrypt({ name: 'AES-GCM', iv: iv as BufferSource }, await aesKey(password, salt, PBKDF2_ITERATIONS), entropy as BufferSource)
  return { format: BACKUP_FORMAT, version: 1, kdf: { name: 'PBKDF2-SHA256', iterations: PBKDF2_ITERATIONS, salt: hex(salt) }, iv: hex(iv), ciphertext: hex(new Uint8Array(ct)), fingerprint: fingerprintOf(entropy) }
}

export function isSealed(x: unknown): x is SealedSecret {
  const r = x as SealedSecret
  return typeof r === 'object' && r !== null && r.format === BACKUP_FORMAT && r.version === 1 && r.kdf?.name === 'PBKDF2-SHA256'
    && Number.isInteger(r.kdf.iterations) && /^[0-9a-f]{32}$/.test(r.kdf.salt) && /^[0-9a-f]{24}$/.test(r.iv) && /^[0-9a-f]{64}$|^[0-9a-f]{96}$/.test(r.ciphertext) && /^[0-9a-f]{8}$/.test(r.fingerprint)
}

/** Opens a sealed secret. A wrong password, a tampered file, or keys that do not give the recorded fingerprint are refused. */
export async function open(sealed: SealedSecret, password: string): Promise<Uint8Array> {
  if (!isSealed(sealed)) throw new Error('not a signer backup file')
  if (sealed.kdf.iterations < PBKDF2_ITERATIONS) throw new Error('backup key derivation too weak')
  if (sealed.kdf.iterations > PBKDF2_MAX_ITERATIONS) throw new Error('backup key derivation out of range')
  let entropy: Uint8Array
  try {
    entropy = new Uint8Array(await crypto.subtle.decrypt({ name: 'AES-GCM', iv: unhex(sealed.iv) as BufferSource }, await aesKey(password, unhex(sealed.kdf.salt), sealed.kdf.iterations), unhex(sealed.ciphertext) as BufferSource))
  } catch {
    throw new Error('wrong password')
  }
  if ((entropy.length !== 16 && entropy.length !== 32) || fingerprintOf(entropy) !== sealed.fingerprint) throw new Error('the backup does not match its fingerprint')
  return entropy
}

/** Minimal key-value storage of this origin; IndexedDB in the browser, a Map in tests. */
export interface KeyValue {
  get(key: string): Promise<string | undefined>
  put(key: string, value: string): Promise<void>
  keys(prefix: string): Promise<string[]>
  /**
   * Compare-and-set, atomic for every tab and worker on this origin: stores `value` only if the key still holds
   * `expected` (undefined: absent), and says whether it did.
   */
  putIf(key: string, expected: string | undefined, value: string): Promise<boolean>
}

export const SECRET_KEY = 'secret'
function parseSealed(raw: string | undefined): SealedSecret | undefined {
  if (raw === undefined) return undefined
  const parsed: unknown = JSON.parse(raw)
  if (!isSealed(parsed)) throw new Error('the stored secret is corrupt')
  return parsed
}
export async function loadSealed(kv: KeyValue): Promise<SealedSecret | undefined> {
  return parseSealed(await kv.get(SECRET_KEY))
}
/**
 * Stores the sealed secret; never replaces a different one already stored. The write is a compare-and-set on what was
 * read, so two tabs creating a signer at once cannot both store: the second reads again and is refused. The same
 * secret (a backup file opened again, maybe with a new password) replaces itself.
 */
export async function storeSealed(kv: KeyValue, sealed: SealedSecret): Promise<void> {
  for (let attempt = 0; attempt < 50; attempt++) {
    const raw = await kv.get(SECRET_KEY)
    const existing = parseSealed(raw)
    if (existing && existing.fingerprint !== sealed.fingerprint) throw new Error('another signer is already stored in this browser')
    if (await kv.putIf(SECRET_KEY, raw, JSON.stringify(sealed))) return
  }
  throw new Error('the stored signer keeps changing in another tab; try again')
}

/** A registered escrow as kept here: the SDK's registration plus when the person confirmed keeping its recovery file (or restored it from that file). */
export interface EscrowRecord { registration: Gen2Registration; recoverySavedAt?: string; recoveryRestored?: boolean }

/**
 * The SDK's registry store over this origin's storage, each escrow encrypted (AES-GCM) with a key derived (HKDF) from
 * the secret, so the escrows' keys are unreadable without the phrase or the password.
 */
export async function encryptedRegistry(kv: KeyValue, entropy: Uint8Array): Promise<Gen2RegistryStore & { records(): Promise<EscrowRecord[]>; markSaved(id: string, at: string, restored?: boolean): Promise<void> }> {
  const base = await crypto.subtle.importKey('raw', entropy as BufferSource, 'HKDF', false, ['deriveKey'])
  const key = await crypto.subtle.deriveKey({ name: 'HKDF', hash: 'SHA-256', salt: new Uint8Array(0), info: utf8('sails-escrow-signer-registry') }, base, { name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt'])
  const read = async (id: string): Promise<EscrowRecord | undefined> => {
    const raw = await kv.get('escrow:' + id)
    return raw === undefined ? undefined : decrypt(raw)
  }
  const decrypt = async (raw: string): Promise<EscrowRecord> => {
    const { iv, ct } = JSON.parse(raw) as { iv: string; ct: string }
    return JSON.parse(new TextDecoder().decode(await crypto.subtle.decrypt({ name: 'AES-GCM', iv: unhex(iv) as BufferSource }, key, unhex(ct) as BufferSource)))
  }
  const encrypt = async (rec: EscrowRecord): Promise<string> => {
    const iv = crypto.getRandomValues(new Uint8Array(12))
    const ct = new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-GCM', iv: iv as BufferSource }, key, utf8(JSON.stringify(rec)) as BufferSource))
    return JSON.stringify({ iv: hex(iv), ct: hex(ct) })
  }
  /**
   * The only write to an escrow's record: a compare-and-set on the stored ciphertext, which is new on every write (fresh
   * IV), so it serves as the record's version. If another tab or call wrote in between, `change` runs again on the
   * record now stored. `change` returns null to write nothing.
   */
  const rmw = async <R>(id: string, change: (rec: EscrowRecord | undefined) => { rec: EscrowRecord; out: R } | null): Promise<R | undefined> => {
    for (let attempt = 0; attempt < 50; attempt++) {
      const raw = await kv.get('escrow:' + id)
      const next = change(raw === undefined ? undefined : await decrypt(raw))
      if (!next) return undefined
      if (await kv.putIf('escrow:' + id, raw, await encrypt(next.rec))) return next.out
    }
    throw new Error('this escrow record keeps changing in another tab; try again')
  }
  const records = async () => Promise.all((await kv.keys('escrow:')).map((k) => read(k.slice(7)))).then((l) => l.filter((x): x is EscrowRecord => !!x))
  return {
    get: async (id) => (await read(id))?.registration,
    // Keeps the recovery-file mark across updates (deposit, operator decisions).
    update: async (id, f) => (await rmw(id, (old) => {
      const registration = f(old?.registration)
      return { rec: { registration, recoverySavedAt: old?.recoverySavedAt, recoveryRestored: old?.recoveryRestored }, out: registration }
    }))!,
    list: async () => (await records()).map((x) => x.registration),
    records,
    // restored: the escrow came from a recovery file the person already holds; nothing was downloaded.
    markSaved: async (id, at, restored = false) => { await rmw(id, (rec) => (rec ? { rec: { ...rec, recoverySavedAt: at, recoveryRestored: restored }, out: undefined } : null)) },
  }
}

const FEE_CAP_KEY = 'feeCap'
export const DEFAULT_FEE_CAP = 25
export async function loadFeeCap(kv: KeyValue): Promise<number> {
  const v = Number(await kv.get(FEE_CAP_KEY))
  return Number.isFinite(v) && v > 0 ? v : DEFAULT_FEE_CAP
}
export async function storeFeeCap(kv: KeyValue, cap: number): Promise<void> {
  if (!Number.isFinite(cap) || cap <= 0 || cap > 10_000) throw new Error('fee cap out of range')
  await kv.put(FEE_CAP_KEY, String(cap))
}

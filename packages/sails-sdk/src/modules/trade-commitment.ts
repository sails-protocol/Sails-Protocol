/**
 * E25 F1 - `TradeCommitmentV1` / `FeePolicyDigestV1`, client side, pure (no I/O).
 *
 * Independent implementation of the server's `src/modules/open-p2p/trade-commitment.ts` (this
 * package never imports `src/`). Both are checked against the same vectors,
 * `conformance/vectors/sails-trade-commitment-v1.vectors.json`: 18 canonical fields joined by
 * `\x1f` (domain tag first), sha256, Ed25519 over the digest with the RFC 8032 canonical
 * encoding enforced (S < L, y < P) before tweetnacl. A wallet signs locally with
 * `signTradeCommitment` and can check a counterparty's signature with `evaluateTradeCommitment`.
 */
import nacl from 'tweetnacl'
import { sha256 } from '@noble/hashes/sha2.js'
import { bytesToHex, hexToBytes, utf8ToBytes } from '@noble/hashes/utils.js'

export const TRADE_COMMITMENT_DOMAIN_TAG = 'sails-trade-commitment-v1'
export const TRADE_COMMITMENT_V2_DOMAIN_TAG = 'sails-trade-commitment-v2'
export const TRADE_COMMITMENT_V3_DOMAIN_TAG = 'sails-trade-commitment-v3'
export const PAYMENT_DESTINATION_DOMAIN_TAG = 'sails-payment-destination-v1'
export const FEE_POLICY_DOMAIN_TAG = 'sails-fee-policy-v1'
const FIELD_SEPARATOR = '\x1f'

export type E25RefusalCode =
  | 'E25_NONCANONICAL_FIELD' | 'E25_SAME_PARTY' | 'E25_DIGEST_MISMATCH' | 'E25_OFFER_ENVELOPE_INVALID'
  | 'E25_OFFER_LIMITS_VIOLATED' | 'E25_RAIL_NOT_ENABLED' | 'E25_FEE_POLICY_DIGEST_MISMATCH'
  | 'E25_SIGNATURE_INVALID' | 'E25_EXPIRED' | 'E25_COMMITMENT_VERSION_REQUIRED' | 'E25_PAYMENT_DESTINATION_MISMATCH'
export type E25Refusal = { ok: false; code: E25RefusalCode; field?: string }

export interface TradeCommitmentV1 {
  anchorRef: string
  offerEnvelopeDigest: string
  offerLogicalId: string
  offerRevision: number
  makerPublicKey: string
  takerPublicKey: string
  side: string
  asset: string
  rail: string
  network: string
  /** The offer envelope's canonical decimal: exactly 8 fractional digits. */
  amount: string
  priceUsd: string
  paymentMethod: string
  feePolicyVersionId: string
  feePolicyDigest: string
  proposedAt: string
  expiresAt: string
}

/**
 * `TradeCommitmentV2` (docs/TRADE_COMMITMENT_V2.md): the V1 fields plus the salted digest of the seller's payment
 * instruction. Every function here that takes a `TradeCommitmentV1` chooses the rule by `commitmentVersion`: absent is
 * V1, 2 is V2, anything else is refused. A V2 field is never read as part of V1.
 */
export interface TradeCommitmentV2 extends TradeCommitmentV1 {
  commitmentVersion: 2
  paymentDestinationDigest: string
}

/**
 * `TradeCommitmentV3` (docs/TRADE_COMMITMENT_V3.md): the V2 fields plus `paymentWindowMinutes`, the payment window both
 * parties sign (an integer, 15 to 120). Its own domain tag; the window is the last canonical field. A V2 commitment has
 * no window and keeps the V2 rule, byte for byte. `isTradeCommitmentV2` is true for V3 too (it carries the destination
 * digest); `isTradeCommitmentV3` tells them apart.
 */
export interface TradeCommitmentV3 extends Omit<TradeCommitmentV2, 'commitmentVersion'> {
  commitmentVersion: 3
  paymentWindowMinutes: number
}

/** The payment window's signed range and the value a new V3 pair carries unless both parties sign another. */
export const PAYMENT_WINDOW_MIN_MINUTES = 15
export const PAYMENT_WINDOW_MAX_MINUTES = 120
export const DEFAULT_PAYMENT_WINDOW_MINUTES = 30
/** Rails whose new commitments must be V3 (the payment window applies to them): never downgraded to V2. */
export const PAYMENT_WINDOW_RAILS: readonly string[] = ['MULTISIG_TAPROOT']

/** A seller's payment instruction, exchanged between the parties only. */
export interface PaymentInstruction { method: string; fields: Record<string, string> }

export interface FeePolicyV1 {
  protocolFeeRate: string
  payerModel: string
  economicBasis: string
  requiredConfirmations: number
  smallTradeRule: unknown
}

/** The accepted offer envelope, already verified by the caller. */
export interface AcceptedOffer {
  digest: string
  logicalOfferId: string
  revision: number
  ownerPublicKey: string
  side: string
  asset: string
  priceUsd: string
  paymentMethod: string
  minAmount: string
  maxAmount: string
  expiresAt: string
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/
const HEX64 = /^[0-9a-f]{64}$/
const HEX128 = /^[0-9a-f]{128}$/
const IDENT = /^[A-Z][A-Z0-9_]*$/
const NETWORK = /^[a-z0-9]+(-[a-z0-9]+)*$/
const DECIMAL8 = /^(0|[1-9]\d{0,15})\.\d{8}$/
const RATE = /^(0|[1-9]\d*)(\.\d{0,7}[1-9])?$/
const TIMESTAMP = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/
// eslint-disable-next-line no-control-regex
const CONTROL = /[\x00-\x1f\x7f]/
const MAX_INT4 = 2147483647
const ED25519_L = 2n ** 252n + 27742317777372353535851937790883648493n
const ED25519_P = 2n ** 255n - 19n
const TRADE_COMMITMENT_KEYS = ['anchorRef', 'offerEnvelopeDigest', 'offerLogicalId', 'offerRevision', 'makerPublicKey', 'takerPublicKey', 'side', 'asset', 'rail', 'network', 'amount', 'priceUsd', 'paymentMethod', 'feePolicyVersionId', 'feePolicyDigest', 'proposedAt', 'expiresAt']

const isTimestamp = (s: unknown): s is string => typeof s === 'string' && TIMESTAMP.test(s) && new Date(s).toISOString() === s
const isPositiveDecimal8 = (s: unknown): s is string => typeof s === 'string' && DECIMAL8.test(s) && !/^0\.0{8}$/.test(s)
const isInt = (n: unknown, min: number): n is number => typeof n === 'number' && Number.isInteger(n) && n >= min && n <= MAX_INT4
const units = (d: string): bigint => BigInt(d.replace('.', ''))
const refuse = (code: E25RefusalCode, field?: string): E25Refusal => (field ? { ok: false, code, field } : { ok: false, code })
/** Exactly these keys: an unknown (unsigned) field is refused, never ignored. */
export const hasExactKeys = (o: object, keys: readonly string[]): boolean => { const k = Object.keys(o).sort(); const e = [...keys].sort(); return k.length === e.length && k.every((x, i) => x === e[i]) }
export const sha256Hex = (text: string): string => bytesToHex(sha256(utf8ToBytes(text)))
const TRADE_COMMITMENT_V2_KEYS = [...TRADE_COMMITMENT_KEYS, 'commitmentVersion', 'paymentDestinationDigest']
const TRADE_COMMITMENT_V3_KEYS = [...TRADE_COMMITMENT_V2_KEYS, 'paymentWindowMinutes']

/** The version is the presence of `commitmentVersion`, never a guess from the other keys. */
export const isTradeCommitmentV2 = (c: TradeCommitmentV1): c is TradeCommitmentV2 => 'commitmentVersion' in c
/** V3 only when `commitmentVersion` is exactly 3. */
export const isTradeCommitmentV3 = (c: TradeCommitmentV1): c is TradeCommitmentV1 & TradeCommitmentV3 => (c as { commitmentVersion?: unknown }).commitmentVersion === 3
/** The trade's domain tag, which its arbitration commitment must carry: chosen by the trade's version. */
export const tradeCommitmentDomainTag = (c: TradeCommitmentV1): string =>
  (isTradeCommitmentV3(c) ? TRADE_COMMITMENT_V3_DOMAIN_TAG : isTradeCommitmentV2(c) ? TRADE_COMMITMENT_V2_DOMAIN_TAG : TRADE_COMMITMENT_DOMAIN_TAG)

export function validateTradeCommitmentFields(c: TradeCommitmentV1): { ok: true } | E25Refusal {
  const v2 = isTradeCommitmentV2(c)
  const v3 = isTradeCommitmentV3(c)
  if (v2 && !v3 && c.commitmentVersion !== 2) return refuse('E25_NONCANONICAL_FIELD', 'commitmentVersion')
  if (!hasExactKeys(c, v3 ? TRADE_COMMITMENT_V3_KEYS : v2 ? TRADE_COMMITMENT_V2_KEYS : TRADE_COMMITMENT_KEYS)) return refuse('E25_NONCANONICAL_FIELD', 'keys')
  if (v3 && !(Number.isInteger(c.paymentWindowMinutes) && c.paymentWindowMinutes >= PAYMENT_WINDOW_MIN_MINUTES && c.paymentWindowMinutes <= PAYMENT_WINDOW_MAX_MINUTES)) return refuse('E25_NONCANONICAL_FIELD', 'paymentWindowMinutes')
  if (v2 && !(typeof c.paymentDestinationDigest === 'string' && HEX64.test(c.paymentDestinationDigest))) return refuse('E25_NONCANONICAL_FIELD', 'paymentDestinationDigest')
  const checks: Array<[keyof TradeCommitmentV1, boolean]> = [
    ['anchorRef', typeof c.anchorRef === 'string' && UUID.test(c.anchorRef)],
    ['offerEnvelopeDigest', typeof c.offerEnvelopeDigest === 'string' && HEX64.test(c.offerEnvelopeDigest)],
    ['offerLogicalId', typeof c.offerLogicalId === 'string' && c.offerLogicalId.length >= 1 && c.offerLogicalId.length <= 200 && !CONTROL.test(c.offerLogicalId)],
    ['offerRevision', isInt(c.offerRevision, 0)],
    ['makerPublicKey', typeof c.makerPublicKey === 'string' && HEX64.test(c.makerPublicKey)],
    ['takerPublicKey', typeof c.takerPublicKey === 'string' && HEX64.test(c.takerPublicKey)],
    ['side', c.side === 'BUY' || c.side === 'SELL'],
    ['asset', typeof c.asset === 'string' && IDENT.test(c.asset)],
    ['rail', typeof c.rail === 'string' && IDENT.test(c.rail)],
    ['network', typeof c.network === 'string' && NETWORK.test(c.network)],
    ['amount', isPositiveDecimal8(c.amount)],
    ['priceUsd', isPositiveDecimal8(c.priceUsd)],
    ['paymentMethod', typeof c.paymentMethod === 'string' && IDENT.test(c.paymentMethod)],
    ['feePolicyVersionId', typeof c.feePolicyVersionId === 'string' && UUID.test(c.feePolicyVersionId)],
    ['feePolicyDigest', typeof c.feePolicyDigest === 'string' && HEX64.test(c.feePolicyDigest)],
    ['proposedAt', isTimestamp(c.proposedAt)],
    ['expiresAt', isTimestamp(c.expiresAt) && isTimestamp(c.proposedAt) && Date.parse(c.proposedAt) < Date.parse(c.expiresAt)],
  ]
  const bad = checks.find(([, ok]) => !ok)
  if (bad) return refuse('E25_NONCANONICAL_FIELD', bad[0])
  // CASH and OTHER have no destination schema yet: refused in V2 until one is decided (spec section 4).
  if (v2 && !hasOwn(DESTINATION_SCHEMAS, c.paymentMethod)) return refuse('E25_NONCANONICAL_FIELD', 'paymentMethod')
  if (c.makerPublicKey === c.takerPublicKey) return refuse('E25_SAME_PARTY')
  return { ok: true }
}

/** Canonical text of already-validated fields (validate first; this function does not). */
export function canonicalizeTradeCommitment(c: TradeCommitmentV1): string {
  const v2 = isTradeCommitmentV2(c)
  return [
    tradeCommitmentDomainTag(c), c.anchorRef, c.offerEnvelopeDigest, c.offerLogicalId, String(c.offerRevision),
    c.makerPublicKey, c.takerPublicKey, c.side, c.asset, c.rail, c.network, c.amount, c.priceUsd, c.paymentMethod,
    c.feePolicyVersionId, c.feePolicyDigest, c.proposedAt, c.expiresAt, ...(v2 ? [c.paymentDestinationDigest] : []),
    ...(isTradeCommitmentV3(c) ? [String(c.paymentWindowMinutes)] : []),
  ].join(FIELD_SEPARATOR)
}

export const hashTradeCommitment = (c: TradeCommitmentV1): string => sha256Hex(canonicalizeTradeCommitment(c))

/** Payment methods with a remote destination: a new commitment with one of them must be V2 (no downgrade). */
export const REMOTE_DESTINATION_METHODS: readonly string[] = ['PIX', 'TED', 'BANK_TRANSFER', 'CRYPTO_DIRECT', 'LIGHTNING_DIRECT']

/** The buyer's check before signing a NEW commitment: a remote-destination method must be V2. */
export function checkCommitmentVersionPolicy(c: TradeCommitmentV1): { ok: true } | E25Refusal {
  if (!isTradeCommitmentV2(c) && REMOTE_DESTINATION_METHODS.includes(c.paymentMethod)) return refuse('E25_COMMITMENT_VERSION_REQUIRED', 'commitmentVersion')
  // A rail with a payment window takes V3 only: a V2 (or V1) commitment is refused, never accepted without a window.
  if (PAYMENT_WINDOW_RAILS.includes(c.rail) && !isTradeCommitmentV3(c)) return refuse('E25_COMMITMENT_VERSION_REQUIRED', 'commitmentVersion')
  return { ok: true }
}

const hasOwn = (o: object, k: unknown): boolean => typeof k === 'string' && Object.prototype.hasOwnProperty.call(o, k)
const LOWER_ADDRESS = /^[a-z0-9._%+-]+@[a-z0-9-]+(\.[a-z0-9-]+)+$/
const PIX_KEY: Record<string, RegExp> = {
  CPF: /^\d{11}$/,
  CNPJ: /^\d{14}$/,
  EMAIL: LOWER_ADDRESS,
  PHONE: /^\+[1-9]\d{7,14}$/,
  EVP: /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/,
}
const BANK = { bankCode: /^\d{3,8}$/, branch: /^\d{1,10}$/, account: /^\d{1,20}$/, holderTaxId: /^(\d{11}|\d{14})$/ }
// shortcut: address shape only, no checksum and no network list; the digest still binds the exact string. Upgrade when
// the per-network canonical forms are decided (spec section 9).
const BECH32 = /^[a-z]{1,10}1[02-9ac-hj-np-z]{6,87}$/
const CRYPTO_ADDRESS = [BECH32, /^[1-9A-HJ-NP-Za-km-z]{25,62}$/, /^0x[0-9a-f]{40}$/]
// A bech32 address is accepted only lowercase, so its uppercase form never passes as base58: one destination, one digest.
const cryptoAddress = (a: string) => CRYPTO_ADDRESS.some((r) => r.test(a)) && !(BECH32.test(a.toLowerCase()) && a !== a.toLowerCase())
const bankRule = (f: Record<string, string>) => BANK.bankCode.test(f.bankCode) && BANK.branch.test(f.branch) && BANK.account.test(f.account)
  && BANK.holderTaxId.test(f.holderTaxId) && ['CHECKING', 'SAVINGS', 'PAYMENT'].includes(f.accountType)
const DESTINATION_SCHEMAS: Record<string, { keys: readonly string[]; valid: (f: Record<string, string>) => boolean }> = {
  PIX: { keys: ['keyType', 'key'], valid: (f) => hasOwn(PIX_KEY, f.keyType) && PIX_KEY[f.keyType].test(f.key) },
  TED: { keys: ['bankCode', 'branch', 'account', 'accountType', 'holderTaxId'], valid: bankRule },
  BANK_TRANSFER: { keys: ['bankCode', 'branch', 'account', 'accountType', 'holderTaxId'], valid: bankRule },
  CRYPTO_DIRECT: { keys: ['network', 'address'], valid: (f) => NETWORK.test(f.network) && cryptoAddress(f.address) },
  LIGHTNING_DIRECT: { keys: ['lightningAddress'], valid: (f) => LOWER_ADDRESS.test(f.lightningAddress) },
}

/** The instruction's schema for its method; refused, never normalized. Returns only the failing field name. */
export function validatePaymentInstruction(i: unknown): { ok: true } | { ok: false; field: string } {
  if (typeof i !== 'object' || i === null || !hasExactKeys(i, ['method', 'fields'])) return { ok: false, field: 'instruction' }
  const { method, fields } = i as { method: unknown; fields: unknown }
  if (typeof method !== 'string' || !hasOwn(DESTINATION_SCHEMAS, method)) return { ok: false, field: 'method' }
  const schema = DESTINATION_SCHEMAS[method]
  if (typeof fields !== 'object' || fields === null || Array.isArray(fields) || !hasExactKeys(fields, schema.keys)) return { ok: false, field: 'fields' }
  if (!Object.values(fields).every((v) => typeof v === 'string')) return { ok: false, field: 'fields' }
  return schema.valid(fields as Record<string, string>) ? { ok: true } : { ok: false, field: 'fields' }
}

const lengthPrefixed = (b: Uint8Array): Uint8Array => { const out = new Uint8Array(4 + b.length); new DataView(out.buffer).setUint32(0, b.length, false); out.set(b, 4); return out }

/** `PaymentDestinationDigestV1` preimage: four u32-BE length-prefixed elements. No schema check here. */
export function paymentDestinationPreimage(saltHex: string, i: PaymentInstruction): Uint8Array {
  if (!HEX64.test(saltHex)) throw new Error('paymentDestinationPreimage: salt must be 64 lowercase hex characters')
  const parts = [utf8ToBytes(PAYMENT_DESTINATION_DOMAIN_TAG), hexToBytes(saltHex), utf8ToBytes(i.method), utf8ToBytes(canonicalJson(i.fields))].map(lengthPrefixed)
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0))
  parts.reduce((at, p) => { out.set(p, at); return at + p.length }, 0)
  return out
}

export const paymentDestinationDigestV1 = (saltHex: string, i: PaymentInstruction): string => bytesToHex(sha256(paymentDestinationPreimage(saltHex, i)))

/** The seller's salt: 32 bytes from the platform CSPRNG, as 64 lowercase hex characters. */
export const newPaymentDestinationSalt = (): string => bytesToHex(nacl.randomBytes(32))

/**
 * The buyer's check before the instruction is shown as the destination to pay: the received `(salt, instruction)` must
 * match the signed `paymentDestinationDigest`. The answer carries only a code and a field name, never the values. `c`
 * must already be validated (`validateTradeCommitmentFields` / `evaluateTradeCommitment`); this checks the destination only.
 */
export function verifyPaymentDestination(c: TradeCommitmentV1, saltHex: unknown, instruction: unknown): { ok: true } | E25Refusal {
  if (!isTradeCommitmentV2(c)) return refuse('E25_COMMITMENT_VERSION_REQUIRED', 'commitmentVersion')
  if (typeof saltHex !== 'string' || !HEX64.test(saltHex)) return refuse('E25_NONCANONICAL_FIELD', 'salt')
  const shape = validatePaymentInstruction(instruction)
  if (!shape.ok) return refuse('E25_NONCANONICAL_FIELD', shape.field)
  const i = instruction as PaymentInstruction
  if (i.method !== c.paymentMethod || paymentDestinationDigestV1(saltHex, i) !== c.paymentDestinationDigest) return refuse('E25_PAYMENT_DESTINATION_MISMATCH')
  return { ok: true }
}

/** JSON with sorted keys and no whitespace; `{}` when there is no rule. */
export function canonicalJson(value: unknown): string {
  if (value === null || value === undefined) return '{}'
  const enc = (v: unknown): string => {
    if (v === null || typeof v === 'boolean' || typeof v === 'string') return JSON.stringify(v)
    if (typeof v === 'number') { if (!Number.isFinite(v)) throw new Error('canonicalJson: non-finite number'); return JSON.stringify(v) }
    if (Array.isArray(v)) return `[${v.map(enc).join(',')}]`
    if (typeof v === 'object') return `{${Object.keys(v as object).sort().map((k) => `${JSON.stringify(k)}:${enc((v as Record<string, unknown>)[k])}`).join(',')}}`
    throw new Error(`canonicalJson: unsupported ${typeof v}`)
  }
  return enc(value)
}

export const FEE_POLICY_V2_DOMAIN_TAG = 'sails-fee-policy-v2'

/** `FeePolicyDigestV2`: sha256 over the V2 domain tag, a newline and the canonical JSON of the whole policy. */
export function feePolicyDigestV2(p: object): string {
  return bytesToHex(sha256(utf8ToBytes(FEE_POLICY_V2_DOMAIN_TAG + '\n' + canonicalJson(p))))
}

/** The digest chosen by the policy's explicit version: none = V1, 2 = V2, anything else refused (null). */
export function feePolicyDigest(p: FeePolicyV1 & { version?: unknown }): string | null {
  if (!('version' in p) || p.version === undefined) return feePolicyDigestV1(p)
  if (p.version === 2) { try { return feePolicyDigestV2(p) } catch { return null } }
  return null
}

export function feePolicyDigestV1(p: FeePolicyV1): string | null {
  if (!RATE.test(p.protocolFeeRate) || !IDENT.test(p.payerModel) || !IDENT.test(p.economicBasis) || !isInt(p.requiredConfirmations, 0)) return null
  let rule: string
  try { rule = canonicalJson(p.smallTradeRule) } catch { return null }
  return sha256Hex([FEE_POLICY_DOMAIN_TAG, p.protocolFeeRate, p.payerModel, p.economicBasis, String(p.requiredConfirmations), rule].join(FIELD_SEPARATOR))
}

/** Signs the commitment digest with the party's own 64-byte Ed25519 secret key (hex), locally. */
export function signTradeCommitment(c: TradeCommitmentV1, secretKeyHex: string): string {
  return bytesToHex(nacl.sign.detached(hexToBytes(hashTradeCommitment(c)), hexToBytes(secretKeyHex)))
}

const le = (b: Uint8Array): bigint => { let n = 0n; for (let i = b.length - 1; i >= 0; i--) n = (n << 8n) | BigInt(b[i]); return n }
const Y_MASK = (1n << 255n) - 1n

export function verifyDigestSignature(digestHex: string, signatureHex: string, publicKeyHex: string): boolean {
  if (!HEX64.test(digestHex) || !HEX128.test(signatureHex) || !HEX64.test(publicKeyHex)) return false
  const sig = hexToBytes(signatureHex); const pk = hexToBytes(publicKeyHex)
  if (le(sig.subarray(32)) >= ED25519_L || (le(sig.subarray(0, 32)) & Y_MASK) >= ED25519_P || (le(pk) & Y_MASK) >= ED25519_P) return false
  try { return nacl.sign.detached.verify(hexToBytes(digestHex), sig, pk) } catch { return false }
}

export interface PartySignature { signature: string; receivedAt: string }
export interface TradeCommitmentEvaluation {
  commitment: TradeCommitmentV1
  declaredDigest: string
  offer: AcceptedOffer
  feePolicy: FeePolicyV1
  /** B5: the rails proven for the new flow; empty while B5 is on HOLD. */
  enabledRails: ReadonlySet<string>
  maker?: PartySignature
  taker?: PartySignature
}
export type TradeCommitmentState = 'PROPOSED' | 'PARTIALLY_SIGNED' | 'COMMITTED'
export type TradeCommitmentVerdict = { ok: true; state: TradeCommitmentState; digest: string } | E25Refusal

/** COMMITTED only when both roles signed the same recomputed digest, each with its own key, before `expiresAt`. */
export function evaluateTradeCommitment(e: TradeCommitmentEvaluation): TradeCommitmentVerdict {
  const c = e.commitment
  const shape = validateTradeCommitmentFields(c)
  if (!shape.ok) return shape
  const digest = hashTradeCommitment(c)
  if (e.declaredDigest !== digest) return refuse('E25_DIGEST_MISMATCH')
  const o = e.offer
  const offerChecks: Array<[string, boolean]> = [
    ['offerEnvelopeDigest', o.digest === c.offerEnvelopeDigest], ['offerLogicalId', o.logicalOfferId === c.offerLogicalId],
    ['offerRevision', o.revision === c.offerRevision], ['makerPublicKey', o.ownerPublicKey === c.makerPublicKey],
    ['side', o.side === c.side], ['asset', o.asset === c.asset], ['priceUsd', o.priceUsd === c.priceUsd],
    ['paymentMethod', o.paymentMethod === c.paymentMethod], ['expiresAt', isTimestamp(o.expiresAt) && Date.parse(c.expiresAt) <= Date.parse(o.expiresAt)],
  ]
  const offerBad = offerChecks.find(([, ok]) => !ok)
  if (offerBad) return refuse('E25_OFFER_ENVELOPE_INVALID', offerBad[0])
  if (!isPositiveDecimal8(o.minAmount) || !isPositiveDecimal8(o.maxAmount)) return refuse('E25_OFFER_ENVELOPE_INVALID', 'limits')
  if (units(c.amount) < units(o.minAmount) || units(c.amount) > units(o.maxAmount)) return refuse('E25_OFFER_LIMITS_VIOLATED')
  if (!e.enabledRails.has(c.rail)) return refuse('E25_RAIL_NOT_ENABLED')
  if (feePolicyDigest(e.feePolicy) !== c.feePolicyDigest) return refuse('E25_FEE_POLICY_DIGEST_MISMATCH')
  for (const [role, sig, key] of [['maker', e.maker, c.makerPublicKey], ['taker', e.taker, c.takerPublicKey]] as const) {
    if (!sig) continue
    if (!verifyDigestSignature(digest, sig.signature, key)) return refuse('E25_SIGNATURE_INVALID', role)
    if (!isTimestamp(sig.receivedAt)) return refuse('E25_NONCANONICAL_FIELD', `${role}.receivedAt`)
    if (Date.parse(sig.receivedAt) >= Date.parse(c.expiresAt)) return refuse('E25_EXPIRED', role)
  }
  const state: TradeCommitmentState = e.maker && e.taker ? 'COMMITTED' : e.maker || e.taker ? 'PARTIALLY_SIGNED' : 'PROPOSED'
  return { ok: true, state, digest }
}

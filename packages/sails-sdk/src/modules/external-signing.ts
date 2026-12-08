/**
 * @satsails/p2p-trading-sdk — external escrow signing contract.
 *
 * The Market prepares a signing request; a wallet the person already owns
 * verifies and signs it outside the page and hands back a standard signed
 * PSBT (BIP-174). Nothing here holds or derives a private key. The wallet's
 * own checks come first; `verifyEscrowSigningResponse` is the Market's check
 * that what came back answers exactly the request it sent: same digest, same
 * unsigned transaction and spent outputs, the same scripts and keys, every
 * signature already present kept, and at least one new signature, each valid
 * for its input and made by the requesting party's key in this escrow.
 *
 * `verifyBip322` checks a BIP-322 "simple" signed message (standard format, no
 * Sails-specific encoding) for P2WPKH and P2TR key-path addresses. Every other
 * address type, the "full" variant and any non-default sighash are refused:
 * a failed or unsupported check is a refusal, never a retry in another format.
 * `payoutDestinationBip322Message` is the one message both node and UI sign
 * and check for a payout destination record.
 */
import * as bitcoin from 'bitcoinjs-lib'
import * as ecc from '@bitcoinerlab/secp256k1'
import nacl from 'tweetnacl'
import { sha256 } from '@noble/hashes/sha2.js'
import { normalizeBitcoinNetwork } from '@satsails/p2p-schemas'
import { bytesToHex, hexToBytes } from '../encoding'
import type { EscrowKeyNetwork } from './escrow-key-derivation'
import type { EscrowOperation } from './wallet-verification'
import { canonicalizePayoutDestination, type PayoutDestinationFields, type PayoutRole } from './payout-destination'

bitcoin.initEccLib(ecc)

export interface EscrowSigningRequest {
  version: 1
  asset: 'BTC'
  network: EscrowKeyNetwork
  escrowId: string
  /** The node's pending-transaction id: a response is only valid for this round. */
  roundId: string
  operation: EscrowOperation
  /** Every input carries its witnessUtxo (Taproot signs over all spent outputs). */
  psbtBase64: string
  /** The requesting party's key in this escrow, hex: 32-byte x-only (Taproot leaf) or 33-byte compressed (P2WSH). Only its signatures count. */
  signerPublicKey: string
  /** What a wallet can check beyond the PSBT: the escrow's commitment digest and the parties' signed payout destination records. */
  context?: {
    commitmentDigest: string
    payoutRecords: Array<{ role: PayoutRole; destination: string; signature: string }>
  }
}

export interface EscrowSigningResponse {
  requestDigest: string
  psbtBase64: string
}

export interface ExternalSigningCheck {
  ok: boolean
  reason?: string
}

/** Hex SHA-256 over the request's fields in a fixed order; binds a response to one request. */
export function escrowSigningRequestDigest(request: EscrowSigningRequest): string {
  const context = request.context ? [request.context.commitmentDigest, request.context.payoutRecords.map((r) => [r.role, r.destination, r.signature])] : null
  const canonical = JSON.stringify([request.version, request.asset, normalizeBitcoinNetwork(request.network), request.escrowId, request.roundId, request.operation, request.psbtBase64, request.signerPublicKey.toLowerCase(), context])
  return bytesToHex(sha256(new TextEncoder().encode(canonical)))
}

type PsbtInput = bitcoin.Psbt['data']['inputs'][number]
const hex = (b?: Uint8Array): string => (b ? bytesToHex(b) : '')

function compactSize(n: number): Uint8Array {
  if (n < 0xfd) return Uint8Array.of(n)
  // shortcut: encodes leaf scripts below 2^16 bytes only (escrow leaves are ~70 bytes), extend if leaves ever grow past that.
  if (n > 0xffff) throw new Error('leaf script too large')
  return Uint8Array.of(0xfd, n & 0xff, n >> 8)
}

function tapleafHash(leafVersion: number, script: Uint8Array): Uint8Array {
  const size = compactSize(script.length)
  const buf = new Uint8Array(1 + size.length + script.length)
  buf.set([leafVersion], 0)
  buf.set(size, 1)
  buf.set(script, 1 + size.length)
  return bitcoin.crypto.taggedHash('TapLeaf', buf)
}

// The fields a signer must not touch, serialized for comparison.
function frozenFields(input: PsbtInput): string {
  return JSON.stringify([
    hex(input.witnessUtxo?.script), String(input.witnessUtxo?.value ?? ''), hex(input.witnessScript), hex(input.redeemScript), hex(input.tapInternalKey), hex(input.tapMerkleRoot),
    (input.tapLeafScript ?? []).map((l) => [l.leafVersion, hex(l.script), hex(l.controlBlock)]),
  ])
}

const partialKey = (p: { pubkey: Uint8Array; signature: Uint8Array }): string => hex(p.pubkey) + ':' + hex(p.signature)
const tapKey = (p: { pubkey: Uint8Array; leafHash: Uint8Array; signature: Uint8Array }): string => hex(p.pubkey) + ':' + hex(p.leafHash) + ':' + hex(p.signature)

export function verifyEscrowSigningResponse(request: EscrowSigningRequest, response: EscrowSigningResponse): ExternalSigningCheck {
  if (response.requestDigest !== escrowSigningRequestDigest(request)) return { ok: false, reason: 'response answers a different request' }
  let sent: bitcoin.Psbt
  let back: bitcoin.Psbt
  try {
    sent = bitcoin.Psbt.fromBase64(request.psbtBase64)
    back = bitcoin.Psbt.fromBase64(response.psbtBase64)
  } catch {
    return { ok: false, reason: 'PSBT does not decode' }
  }
  if (bytesToHex(sent.data.getTransaction()) !== bytesToHex(back.data.getTransaction())) return { ok: false, reason: 'unsigned transaction changed' }
  const signer = request.signerPublicKey.toLowerCase()
  const tx = bitcoin.Transaction.fromBuffer(sent.data.getTransaction())
  const prevouts = sent.data.inputs.map((input) => input.witnessUtxo)
  if (prevouts.some((u) => !u)) return { ok: false, reason: 'request input lacks witnessUtxo' }
  const scripts = prevouts.map((u) => u!.script)
  const values = prevouts.map((u) => u!.value)
  let added = 0
  for (let i = 0; i < sent.data.inputs.length; i++) {
    const addedBefore = added
    const a = sent.data.inputs[i]
    const b = back.data.inputs[i]
    if (b.finalScriptWitness || b.finalScriptSig) return { ok: false, reason: `input ${i} finalized by the wallet` }
    if (hex(b.tapKeySig) !== hex(a.tapKeySig)) return { ok: false, reason: `input ${i} key-path signature not allowed` }
    if (frozenFields(a) !== frozenFields(b)) return { ok: false, reason: `input ${i} scripts, keys or spent output changed` }
    const keptPartial = new Set((b.partialSig ?? []).map(partialKey))
    const keptTap = new Set((b.tapScriptSig ?? []).map(tapKey))
    if (!(a.partialSig ?? []).every((p) => keptPartial.has(partialKey(p))) || !(a.tapScriptSig ?? []).every((p) => keptTap.has(tapKey(p)))) {
      return { ok: false, reason: `input ${i} existing signature removed or changed` }
    }
    const before = new Set([...(a.partialSig ?? []).map(partialKey), ...(a.tapScriptSig ?? []).map(tapKey)])
    for (const p of b.partialSig ?? []) {
      if (before.has(partialKey(p))) continue
      if (hex(p.pubkey) !== signer || !b.witnessScript) return { ok: false, reason: `input ${i} signature by another key` }
      let decoded: { signature: Uint8Array; hashType: number }
      try { decoded = bitcoin.script.signature.decode(p.signature) } catch { return { ok: false, reason: `input ${i} invalid signature` } }
      if (decoded.hashType !== bitcoin.Transaction.SIGHASH_ALL) return { ok: false, reason: `input ${i} unsupported sighash` }
      const hash = tx.hashForWitnessV0(i, b.witnessScript, values[i], decoded.hashType)
      if (!ecc.verify(hash, p.pubkey, decoded.signature)) return { ok: false, reason: `input ${i} invalid signature` }
      added++
    }
    for (const p of b.tapScriptSig ?? []) {
      if (before.has(tapKey(p))) continue
      if (hex(p.pubkey) !== signer) return { ok: false, reason: `input ${i} signature by another key` }
      if (!(b.tapLeafScript ?? []).some((l) => hex(tapleafHash(l.leafVersion, l.script)) === hex(p.leafHash))) return { ok: false, reason: `input ${i} signature for an unknown leaf` }
      const sig = p.signature
      if (sig.length !== 64 && !(sig.length === 65 && sig[64] === bitcoin.Transaction.SIGHASH_ALL)) return { ok: false, reason: `input ${i} unsupported sighash` }
      const hashType = sig.length === 65 ? bitcoin.Transaction.SIGHASH_ALL : bitcoin.Transaction.SIGHASH_DEFAULT
      const hash = tx.hashForWitnessV1(i, scripts, values, hashType, p.leafHash)
      if (!ecc.verifySchnorr(hash, p.pubkey, sig.subarray(0, 64))) return { ok: false, reason: `input ${i} invalid signature` }
      added++
    }
    // Every input whose script holds the signer's key must come back signed by it, not just one of them.
    const signerHex = signer
    const involvesSigner = hex(b.witnessScript).includes(signerHex) || (b.tapLeafScript ?? []).some((l) => hex(l.script).includes(signerHex))
    if (involvesSigner && added === addedBefore) return { ok: false, reason: added > 0 ? `input ${i} not signed` : 'no new signature' }
  }
  return added > 0 ? { ok: true } : { ok: false, reason: 'no new signature' }
}

/**
 * The BIP-322 message a party signs for its payout destination: the same fields as the
 * `sails-payout-destination-v1` record (commitment, escrow, role, destination, network), one per line
 * under a versioned header of its own. A different message is a different record, never a fallback.
 */
export function payoutDestinationBip322Message(f: PayoutDestinationFields): string {
  canonicalizePayoutDestination(f) // same field validation as the record
  return ['Sails payout destination (BIP-322) v1', `network: ${f.network}`, `escrow: ${f.escrowId}`, `role: ${f.role}`, `destination: ${f.destination}`, `commitment: ${f.commitmentDigest}`].join('\n')
}

export interface EscrowKeyPossessionFields {
  network: 'mainnet' | 'testnet' | 'regtest'
  escrowId: string
  role: PayoutRole
  /** The party's x-only escrow key (32 bytes, lowercase hex). */
  key: string
  /** Single-use challenge the node issued for this escrow and role (32 bytes, lowercase hex). */
  challenge: string
}

/**
 * Called once the signature is valid. The store keeps, for each challenge it issued, the escrow and role it was issued
 * for and a short expiry; it must atomically mark the challenge used and return true only if it issued that challenge
 * for exactly this escrow and role, it has not expired and it was still unused. Any other answer refuses the proof.
 * Possession is not uniqueness: the node must also refuse a party key already registered in any other escrow.
 */
export type ConsumeKeyPossessionChallenge = (f: EscrowKeyPossessionFields) => boolean | Promise<boolean>

/** A fresh single-use challenge (32 random bytes, hex) for the node to issue and store. */
export function newEscrowKeyPossessionChallenge(): string {
  return bytesToHex(nacl.randomBytes(32))
}

/**
 * Proof that a party holds the private key of the x-only key it registers for one escrow: a BIP-322 simple signature
 * by the key's own BIP-86 address (`p2tr(key)`, key path) over this message, bound to its purpose, network, escrow,
 * role, key and a single-use challenge. A wallet that signs BIP-322 for its Taproot addresses can produce it without
 * knowing anything about escrows. That address is reserved: it must never be shown as a deposit or payout address.
 */
export function escrowKeyPossessionMessage(f: EscrowKeyPossessionFields): string {
  const fields = [f.network, f.escrowId, f.role, f.key, f.challenge]
  // eslint-disable-next-line no-control-regex
  if (!fields.every((p) => typeof p === 'string' && p.length > 0 && !/[\x00-\x1f\x7f]/.test(p))) throw new Error('key possession: malformed field')
  if (f.role !== 'BUYER' && f.role !== 'SELLER') throw new Error('key possession: role must be BUYER or SELLER')
  if (!['mainnet', 'testnet', 'regtest'].includes(f.network)) throw new Error('key possession: unknown network')
  if (!/^[0-9a-f]{64}$/.test(f.key) || !ecc.isXOnlyPoint(hexToBytes(f.key))) throw new Error('key possession: key must be a valid x-only key')
  if (!/^[0-9a-f]{64}$/.test(f.challenge)) throw new Error('key possession: challenge must be 32 bytes of hex')
  return [
    'Sails escrow key possession (BIP-322) v1',
    'purpose: register this key for this escrow only',
    `network: ${f.network}`,
    `escrow: ${f.escrowId}`,
    `role: ${f.role}`,
    `key: ${f.key}`,
    `challenge: ${f.challenge}`,
  ].join('\n')
}

/** The address whose BIP-322 signature proves possession of `key`: its BIP-86 key-path address. */
export function escrowKeyPossessionAddress(key: string, network: EscrowKeyNetwork): string {
  return bitcoin.payments.p2tr({ internalPubkey: hexToBytes(key), network: bitcoinNetwork(network) }).address!
}

/** True when `address` is the reserved possession address of `key`; such an address is refused as deposit or payout. */
export function isEscrowKeyPossessionAddress(address: string, key: string, network: EscrowKeyNetwork): boolean {
  try {
    return escrowKeyPossessionAddress(key, network) === address
  } catch {
    return false
  }
}

/**
 * Verifies a key-possession proof against the registered key (the address is recomputed from it, never taken from the
 * caller), then consumes the challenge. Never throws; a malformed field, a bad signature or a reused or unknown
 * challenge is a refusal.
 */
export async function verifyEscrowKeyPossession(f: EscrowKeyPossessionFields, signature: string, consumeChallenge: ConsumeKeyPossessionChallenge): Promise<ExternalSigningCheck> {
  let message: string
  try {
    message = escrowKeyPossessionMessage(f)
  } catch (err) {
    return { ok: false, reason: (err as Error).message }
  }
  const check = verifyBip322(escrowKeyPossessionAddress(f.key, f.network), message, signature, f.network)
  if (!check.ok) return check
  try {
    return (await consumeChallenge(f)) === true ? { ok: true } : { ok: false, reason: 'challenge unknown or already used' }
  } catch {
    return { ok: false, reason: 'challenge unknown or already used' }
  }
}

// ── BIP-322 simple ──────────────────────────────────────────────────────────

const TAG = sha256(new TextEncoder().encode('BIP0322-signed-message'))

export function bip322MessageHash(message: string): Uint8Array {
  const msg = new TextEncoder().encode(message)
  const buf = new Uint8Array(64 + msg.length)
  buf.set(TAG, 0)
  buf.set(TAG, 32)
  buf.set(msg, 64)
  return sha256(buf)
}

export function bip322ToSpend(message: string, outputScript: Uint8Array): bitcoin.Transaction {
  const tx = new bitcoin.Transaction()
  tx.version = 0
  tx.locktime = 0
  tx.addInput(new Uint8Array(32), 0xffffffff, 0, bitcoin.script.compile([bitcoin.opcodes.OP_0, bip322MessageHash(message)]))
  tx.addOutput(outputScript, 0n)
  return tx
}

export function bip322ToSign(toSpend: bitcoin.Transaction, witness: Uint8Array[] = []): bitcoin.Transaction {
  const tx = new bitcoin.Transaction()
  tx.version = 0
  tx.locktime = 0
  tx.addInput(toSpend.getHash(), 0, 0)
  tx.addOutput(bitcoin.script.compile([bitcoin.opcodes.OP_RETURN]), 0n)
  tx.setWitness(0, witness)
  return tx
}

function readWitness(bytes: Uint8Array): Uint8Array[] {
  let pos = 0
  const varint = (): number => {
    const first = bytes[pos++]
    if (first === undefined) throw new Error('truncated')
    if (first < 0xfd) return first
    const size = first === 0xfd ? 2 : first === 0xfe ? 4 : 8
    if (size === 8 || pos + size > bytes.length) throw new Error('truncated')
    let n = 0
    for (let i = 0; i < size; i++) n += bytes[pos + i] * 2 ** (8 * i)
    pos += size
    return n
  }
  const count = varint()
  const stack: Uint8Array[] = []
  for (let i = 0; i < count; i++) {
    const len = varint()
    if (pos + len > bytes.length) throw new Error('truncated')
    stack.push(bytes.slice(pos, pos + len))
    pos += len
  }
  if (pos !== bytes.length) throw new Error('trailing bytes')
  return stack
}

function bitcoinNetwork(network: EscrowKeyNetwork): bitcoin.Network {
  const normalized = normalizeBitcoinNetwork(network)
  return normalized === 'mainnet' ? bitcoin.networks.bitcoin : normalized === 'regtest' ? bitcoin.networks.regtest : bitcoin.networks.testnet
}

function decodeSimple(signature: string): Uint8Array {
  if (signature.startsWith('ful')) throw new Error('BIP-322 full variant is not supported')
  const body = signature.startsWith('smp') ? signature.slice(3) : signature
  if (!/^[A-Za-z0-9+/]+={0,2}$/.test(body) || body.length % 4 !== 0) throw new Error('signature is not valid base64')
  return Uint8Array.from(atob(body), (c) => c.charCodeAt(0))
}

/** BIP-322 simple verification for P2WPKH and P2TR key-path addresses. */
export function verifyBip322(address: string, message: string, signature: string, network: EscrowKeyNetwork): ExternalSigningCheck {
  let script: Uint8Array
  let witness: Uint8Array[]
  try {
    script = bitcoin.address.toOutputScript(address, bitcoinNetwork(network))
    witness = readWitness(decodeSimple(signature))
  } catch (err) {
    return { ok: false, reason: (err as Error).message }
  }
  const toSpend = bip322ToSpend(message, script)
  const toSign = bip322ToSign(toSpend, witness)
  const isP2wpkh = script.length === 22 && script[0] === 0x00 && script[1] === 0x14
  const isP2tr = script.length === 34 && script[0] === 0x51 && script[1] === 0x20
  if (isP2wpkh) {
    if (witness.length !== 2 || witness[1].length !== 33) return { ok: false, reason: 'invalid signature' }
    const [sig, pubkey] = witness
    if (bytesToHex(bitcoin.crypto.hash160(pubkey)) !== bytesToHex(script.subarray(2))) return { ok: false, reason: 'invalid signature' }
    let decoded: { signature: Uint8Array; hashType: number }
    try { decoded = bitcoin.script.signature.decode(sig) } catch { return { ok: false, reason: 'invalid signature' } }
    if (decoded.hashType !== bitcoin.Transaction.SIGHASH_ALL) return { ok: false, reason: 'unsupported sighash' }
    const scriptCode = bitcoin.payments.p2pkh({ hash: script.subarray(2) }).output!
    const hash = toSign.hashForWitnessV0(0, scriptCode, 0n, decoded.hashType)
    return ecc.verify(hash, pubkey, decoded.signature) ? { ok: true } : { ok: false, reason: 'invalid signature' }
  }
  if (isP2tr) {
    if (witness.length !== 1 || (witness[0].length !== 64 && witness[0].length !== 65)) return { ok: false, reason: 'invalid signature' }
    const sig = witness[0]
    // BIP-341: a 65-byte signature names its sighash explicitly, and 0x00 there is invalid.
    if (sig.length === 65 && sig[64] !== bitcoin.Transaction.SIGHASH_ALL) return { ok: false, reason: 'unsupported sighash' }
    const hashType = sig.length === 65 ? bitcoin.Transaction.SIGHASH_ALL : bitcoin.Transaction.SIGHASH_DEFAULT
    const hash = toSign.hashForWitnessV1(0, [script], [0n], hashType)
    return ecc.verifySchnorr(hash, script.subarray(2), sig.subarray(0, 64)) ? { ok: true } : { ok: false, reason: 'invalid signature' }
  }
  return { ok: false, reason: 'address type not supported (P2WPKH and P2TR key-path only)' }
}

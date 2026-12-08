/**
 * @satsails/p2p-trading-sdk — external escrow signing contract.
 *
 * The Market prepares a signing request; a wallet the person already owns
 * verifies and signs it outside the page and hands back a standard signed
 * PSBT (BIP-174). Nothing here holds or derives a private key. The wallet's
 * own checks come first; `verifyEscrowSigningResponse` is the Market's check
 * that what came back answers exactly the request it sent: same digest, same
 * unsigned transaction, at least one new signature, nothing else rewritten.
 *
 * `verifyBip322` checks a BIP-322 "simple" signed message (standard format, no
 * Sails-specific encoding) for P2WPKH and P2TR key-path addresses. Every other
 * address type, the "full" variant and any non-default sighash are refused:
 * a failed or unsupported check is a refusal, never a retry in another format.
 */
import * as bitcoin from 'bitcoinjs-lib'
import * as ecc from '@bitcoinerlab/secp256k1'
import { sha256 } from '@noble/hashes/sha2.js'
import { normalizeBitcoinNetwork } from '@satsails/p2p-schemas'
import { bytesToHex } from '../encoding'
import type { EscrowKeyNetwork } from './escrow-key-derivation'
import type { EscrowOperation } from './wallet-verification'

bitcoin.initEccLib(ecc)

export interface EscrowSigningRequest {
  version: 1
  asset: 'BTC'
  network: EscrowKeyNetwork
  escrowId: string
  /** The node's pending-transaction id: a response is only valid for this round. */
  roundId: string
  operation: EscrowOperation
  psbtBase64: string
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
  const canonical = JSON.stringify([request.version, request.asset, normalizeBitcoinNetwork(request.network), request.escrowId, request.roundId, request.operation, request.psbtBase64])
  return bytesToHex(sha256(new TextEncoder().encode(canonical)))
}

function signatureCount(input: bitcoin.Psbt['data']['inputs'][number]): number {
  return (input.partialSig?.length ?? 0) + (input.tapScriptSig?.length ?? 0) + (input.tapKeySig ? 1 : 0) + (input.finalScriptWitness ? 1 : 0)
}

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
  for (let i = 0; i < sent.data.inputs.length; i++) {
    const a = sent.data.inputs[i]
    const b = back.data.inputs[i]
    if (a.witnessUtxo && (!b.witnessUtxo || b.witnessUtxo.value !== a.witnessUtxo.value || bytesToHex(b.witnessUtxo.script) !== bytesToHex(a.witnessUtxo.script))) {
      return { ok: false, reason: `input ${i} spent output changed` }
    }
  }
  const added = back.data.inputs.some((input, i) => signatureCount(input) > signatureCount(sent.data.inputs[i]))
  return added ? { ok: true } : { ok: false, reason: 'no new signature' }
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
    const hashType = sig.length === 65 ? sig[64] : bitcoin.Transaction.SIGHASH_DEFAULT
    if (hashType !== bitcoin.Transaction.SIGHASH_DEFAULT && hashType !== bitcoin.Transaction.SIGHASH_ALL) return { ok: false, reason: 'unsupported sighash' }
    const hash = toSign.hashForWitnessV1(0, [script], [0n], hashType)
    return ecc.verifySchnorr(hash, script.subarray(2), sig.subarray(0, 64)) ? { ok: true } : { ok: false, reason: 'invalid signature' }
  }
  return { ok: false, reason: 'address type not supported (P2WPKH and P2TR key-path only)' }
}

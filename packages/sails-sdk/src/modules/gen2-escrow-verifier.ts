/**
 * The 'bitcoin' chain verifier for the escrow signing envelope (Gen-2 escrow, regtest candidate, workspace-internal).
 * Spends only (RELEASE, REFUND). A convenience check on the Market side: the node re-verifies everything, and a signer
 * computes its own summary with gen2PublicSpendSummary() and its own committed escrow output.
 */
import * as bitcoin from 'bitcoinjs-lib'
import * as ecc from '@bitcoinerlab/secp256k1'
import { sha256 } from '@noble/hashes/sha2.js'
import { bytesToHex, hexToBytes } from '../encoding'
import { registerReservedEscrowChain, type EscrowChainVerifier, type EscrowSigningRequest, type EscrowSigningResponse, type ExternalSigningCheck } from './escrow-signing'
import { gen2TapleafHash, type Gen2PublicPolicy } from './gen2-escrow'
import { gen2PublicSpendSummary, type Gen2PublicSpendSummary, type Gen2SpendPath } from './gen2-spend'

/** Request payload v1: the unsigned PSBT of one decision, the escrow's public policy, the path and the funded outpoint. */
export interface Gen2SpendPayloadV1 {
  psbt: string
  policy: Gen2PublicPolicy
  path: Gen2SpendPath
  /** amountSats as a decimal string (JSON has no bigint). */
  funded: { txid: string; vout: number; amountSats: string }
}

/** Signed response payload v1: the same PSBT with the signer's script-path signatures. */
export interface Gen2SignedPayloadV1 {
  psbt: string
}

const SPEND_OPERATIONS = ['RELEASE', 'REFUND']
const fail = (reason: string): ExternalSigningCheck => ({ ok: false, reason })

function leafOf(p: Gen2SpendPayloadV1): { script: string; keys: string[] } {
  const d = p.policy.derivedKeys
  if (p.path === 'BILATERAL') return { script: p.policy.leaves.buyerSeller, keys: [d.buyer[0], d.seller[0]] }
  if (p.path === 'BUYER_WITH_QUORUM') return { script: p.policy.leaves.buyerQuorum, keys: [d.buyer[1], ...d.arbiters.map((a) => a[0])] }
  if (p.path === 'SELLER_WITH_QUORUM') return { script: p.policy.leaves.sellerQuorum, keys: [d.seller[1], ...d.arbiters.map((a) => a[1])] }
  throw new Error('unknown path')
}

/** The summary a screen shows next to the request; the same function a signer runs on its side. Throws on refusal. */
export function gen2SpendRequestSummary(request: EscrowSigningRequest<Gen2SpendPayloadV1>): Gen2PublicSpendSummary {
  const p = request.payload
  if (!/^\d{1,16}$/.test(String(p?.funded?.amountSats))) throw new Error('bad funded amount')
  return gen2PublicSpendSummary(String(p.psbt), p.policy, request.network as 'regtest', p.path, { txid: String(p.funded.txid), vout: p.funded.vout, amountSats: BigInt(p.funded.amountSats) })
}

export const bitcoinEscrowVerifier: EscrowChainVerifier = {
  networks: ['regtest'],
  payloadVersions: [1],
  checkPayload(request) {
    if (!SPEND_OPERATIONS.includes(request.operation)) return fail('the bitcoin escrow signs RELEASE or REFUND only')
    try {
      gen2SpendRequestSummary(request as EscrowSigningRequest<Gen2SpendPayloadV1>)
      return { ok: true }
    } catch (e) {
      return fail(String((e as Error).message).replace(/^gen2 spend: /, ''))
    }
  },
  payloadDigest(request) {
    const p = request.payload as Gen2SpendPayloadV1
    const s = gen2SpendRequestSummary(request as EscrowSigningRequest<Gen2SpendPayloadV1>)
    const canonical = JSON.stringify([s.txid, p.path, p.policy.outputScript, p.policy.publicDescriptorChecksum, p.funded.txid, p.funded.vout, String(p.funded.amountSats)])
    return bytesToHex(sha256(new TextEncoder().encode(canonical)))
  },
  verifySigned(request: EscrowSigningRequest, response: EscrowSigningResponse): ExternalSigningCheck {
    try {
      const p = request.payload as Gen2SpendPayloadV1
      const signed = bitcoin.Psbt.fromBase64(String((response.payload as Gen2SignedPayloadV1)?.psbt))
      const tx = bitcoin.Transaction.fromBuffer(signed.data.getTransaction())
      if (tx.getId() !== gen2SpendRequestSummary(request as EscrowSigningRequest<Gen2SpendPayloadV1>).txid) return fail('the signed PSBT is another transaction')
      const leaf = leafOf(p)
      const leafHash = bytesToHex(gen2TapleafHash(hexToBytes(leaf.script)))
      const sigs = signed.data.inputs[0]?.tapScriptSig ?? []
      if (sigs.length === 0) return fail('no signature')
      const sighash = tx.hashForWitnessV1(0, [hexToBytes(p.policy.outputScript)], [BigInt(p.funded.amountSats)], bitcoin.Transaction.SIGHASH_DEFAULT, hexToBytes(leafHash))
      for (const s of sigs) {
        if (bytesToHex(s.leafHash) !== leafHash) return fail('a signature for another leaf: only the decided path may be signed')
        if (!leaf.keys.includes(bytesToHex(s.pubkey))) return fail('a signature from a key outside the decided path')
        if (s.signature.length !== 64 || !ecc.verifySchnorr(sighash, s.pubkey, s.signature)) return fail('a signature does not verify')
      }
      return { ok: true }
    } catch {
      return fail('malformed signed payload')
    }
  },
}

let registered = false
/** Registers the 'bitcoin' chain once (the Market app calls it at startup from the workspace entry). */
export function registerBitcoinEscrowChain(): void {
  if (registered) return
  registerReservedEscrowChain('bitcoin', bitcoinEscrowVerifier)
  registered = true
}

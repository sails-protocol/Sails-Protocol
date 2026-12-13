/**
 * The 'bitcoin' chain verifier for the escrow signing envelope (Gen-2 escrow, regtest candidate, workspace-internal).
 * Spends (RELEASE, REFUND) and the two setup proofs (KEY_POSSESSION, PAYOUT_DESTINATION), each checked as its own kind:
 * a proof never stands for the other proof or for a spend. A convenience check on the Market side: the node
 * re-verifies everything, and a signer computes its own summary with gen2PublicSpendSummary() and its own committed
 * escrow output.
 */
import * as bitcoin from 'bitcoinjs-lib'
import * as ecc from '@bitcoinerlab/secp256k1'
import { sha256 } from '@noble/hashes/sha2.js'
import { bytesToHex, hexToBytes } from '../encoding'
import { registerReservedEscrowChain, type EscrowChainVerifier, type EscrowSigningRequest, type EscrowSigningResponse, type ExternalSigningCheck } from './escrow-signing'
import {
  gen2TapleafHash, gen2ProofPsbt, gen2PublicDestinationMessage, gen2PublicPossessionMessage, verifyGen2PublicPolicy, verifyGen2PublicDestination, GEN2_POSSESSION_NOTE, GEN2_KEY_PROOF_NOTE, gen2KeyProofMessage, gen2KeyProofRequest,
  type Gen2PublicPolicy, type Gen2Role,
} from './gen2-escrow'
import type { Gen2Net } from './gen2-escrow'
import { gen2PublicSpendSummary, type Gen2PublicSpendSummary, type Gen2SpendPath } from './gen2-spend'

/** Request payload v1: the unsigned PSBT of one decision, the escrow's public policy, the path and the funded outpoint. */
/**
 * The networks a Bitcoin escrow request may name: regtest, and signet for the Gen-2 rehearsal. Naming one acts on
 * nothing by itself: the node runs a network only with its own configuration, and a signer build answers only requests
 * for the network fixed in it. testnet and mainnet are never listed here; another network is a separate decision.
 */
export const GEN2_SIGNING_NETWORKS: readonly Gen2Net[] = ['regtest', 'signet']
/** The request's network when listed; absent, unknown or unlisted is refused, with no fallback (also when a payload check is called directly). */
function listedNetwork(network: unknown): Gen2Net {
  if (!GEN2_SIGNING_NETWORKS.includes(network as Gen2Net)) throw new Error('gen2 verifier: unknown network for this chain')
  return network as Gen2Net
}

export interface Gen2SpendPayloadV1 {
  psbt: string
  policy: Gen2PublicPolicy
  path: Gen2SpendPath
  /** amountSats as a decimal string (JSON has no bigint). */
  funded: { txid: string; vout: number; amountSats: string }
  /** Who the spend pays: the payee's role, its address and its signed destination proof for the funded outpoint. */
  payee: { role: 'BUYER' | 'SELLER'; address: string; signature: string }
}

/** Signed response payload v1: the same PSBT with the signer's script-path signatures. */
export interface Gen2SignedPayloadV1 {
  psbt: string
}

/**
 * Proof request payload v1: the unsigned proof PSBT (gen2ProofPsbt), the public policy, the role, the exact text and
 * OP_RETURN note the node issued, and the proof's own fields: the node's challenge (KEY_POSSESSION), or the funded
 * outpoint and the payout address (PAYOUT_DESTINATION). The round is the challenge, or "txid:vout".
 */
export interface Gen2ProofPayloadV1 {
  psbt: string
  policy: Gen2PublicPolicy
  role: Gen2Role
  message: string
  opReturnNote: string
  challenge?: string
  funded?: { txid: string; vout: number }
  address?: string
}

/**
 * Key registration request payload v2 (KEY_POSSESSION only, version-2 policies): one key proves possession before the
 * policy exists, on its own one-key leaf (gen2KeyProofRequest). No policy travels: everything is rebuilt from the
 * fields. The round is the challenge.
 */
export interface Gen2KeyProofPayloadV2 {
  psbt: string
  role: Gen2Role
  slot: 0 | 2
  key: string
  message: string
  opReturnNote: string
  challenge: string
}

const SPEND_OPERATIONS = ['RELEASE', 'REFUND']
const PROOF_OPERATIONS = ['KEY_POSSESSION', 'PAYOUT_DESTINATION']
const txOf = (p: bitcoin.Psbt) => bitcoin.Transaction.fromBuffer(p.data.getTransaction())

/** The one transaction, leaf and key of a proof request; throws on anything that is not exactly this escrow's proof. */
function proofOf(request: EscrowSigningRequest): { tx: bitcoin.Transaction; leaf: string; key: string; outputScript: string } {
  if (request.payloadVersion === 2) return keyProofOf(request)
  const p = request.payload as Gen2ProofPayloadV1
  const network = listedNetwork(request.network)
  const check = verifyGen2PublicPolicy(p.policy, network)
  if (!check.ok) throw new Error(check.reason)
  let message: string, note: string, round: string
  if (request.operation === 'KEY_POSSESSION') {
    message = gen2PublicPossessionMessage({ network, escrowId: request.escrowId, role: p.role, challenge: String(p.challenge) }, p.policy)
    note = GEN2_POSSESSION_NOTE
    round = String(p.challenge)
  } else if (request.operation === 'PAYOUT_DESTINATION') {
    if (p.role !== 'BUYER' && p.role !== 'SELLER') throw new Error('only a party authorizes a payout destination')
    const funded = { txid: String(p.funded?.txid), vout: Number(p.funded?.vout) }
    message = gen2PublicDestinationMessage({ network, escrowId: request.escrowId, role: p.role, funded, address: String(p.address) }, p.policy)
    note = `Sails payout to ${p.address}`
    round = `${funded.txid}:${funded.vout}`
  } else {
    throw new Error('not a proof operation')
  }
  if (p.message !== message || p.opReturnNote !== note) throw new Error('the proof text is not the one for this escrow and operation')
  if (request.roundId !== round) throw new Error('the round is not this proof\'s')
  const expected = bitcoin.Psbt.fromBase64(gen2ProofPsbt(p.policy, network, p.role, { message, opReturnNote: note }, { fingerprint: '00000000', path: 'm' }))
  const given = bitcoin.Psbt.fromBase64(String(p.psbt))
  if (txOf(given).getId() !== txOf(expected).getId()) throw new Error('the proof PSBT is not this proof\'s transaction')
  const leaf = bytesToHex(expected.data.inputs[0].tapLeafScript![0].script)
  if (given.data.inputs[0]?.tapLeafScript?.length !== 1 || bytesToHex(given.data.inputs[0].tapLeafScript[0].script) !== leaf) throw new Error('the proof PSBT offers another leaf')
  return { tx: txOf(given), leaf, key: bytesToHex(expected.data.inputs[0].tapBip32Derivation![0].pubkey), outputScript: p.policy.outputScript }
}

/** Payload v2: a key registration proof, rebuilt from its fields; the request's own leaf, output or text are only compared. */
function keyProofOf(request: EscrowSigningRequest): { tx: bitcoin.Transaction; leaf: string; key: string; outputScript: string } {
  if (request.operation !== 'KEY_POSSESSION') throw new Error('payload version 2 is for key registration only')
  const p = request.payload as Gen2KeyProofPayloadV2
  const f = { network: listedNetwork(request.network), escrowId: request.escrowId, role: p.role, slot: p.slot, key: String(p.key), challenge: String(p.challenge) }
  const r = gen2KeyProofRequest(f)
  if (p.message !== gen2KeyProofMessage(f) || p.opReturnNote !== GEN2_KEY_PROOF_NOTE) throw new Error('the proof text is not the one for this escrow and operation')
  if (request.roundId !== f.challenge) throw new Error('the round is not this proof\'s')
  const given = bitcoin.Psbt.fromBase64(String(p.psbt))
  if (txOf(given).getId() !== r.toSign.getId()) throw new Error('the proof PSBT is not this proof\'s transaction')
  if (given.data.inputs[0]?.tapLeafScript?.length !== 1 || bytesToHex(given.data.inputs[0].tapLeafScript[0].script) !== r.leaf) throw new Error('the proof PSBT offers another leaf')
  return { tx: txOf(given), leaf: r.leaf, key: f.key, outputScript: r.outputScript }
}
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
  const summary = gen2PublicSpendSummary(String(p.psbt), p.policy, listedNetwork(request.network), p.path, { txid: String(p.funded.txid), vout: p.funded.vout, amountSats: BigInt(p.funded.amountSats) })
  // The operation's label alone proves nothing: RELEASE must pay the buyer and REFUND the seller, at the address that
  // party signed for this deposit. Anything else is refused, so a screen never offers to confirm it.
  const payee = PAYEE_OF[request.operation]
  if (!payee) throw new Error('the bitcoin escrow spends by RELEASE or REFUND only')
  if (p.payee?.role !== payee) throw new Error(`a ${request.operation} pays the ${payee.toLowerCase()}, not the ${String(p.payee?.role).toLowerCase()}`)
  const f = { network: listedNetwork(request.network), escrowId: request.escrowId, role: payee, funded: { txid: String(p.funded.txid), vout: p.funded.vout }, address: String(p.payee.address) }
  if (!verifyGen2PublicDestination(f, String(p.payee.signature), p.policy)) throw new Error(`the payout address was not authorized by the ${payee.toLowerCase()} for this deposit`)
  if (summary.outputs.some((o) => o.address !== f.address)) throw new Error(`the spend pays someone other than the ${payee.toLowerCase()}'s authorized address`)
  return summary
}

const PAYEE_OF: Record<string, 'BUYER' | 'SELLER' | undefined> = { RELEASE: 'BUYER', REFUND: 'SELLER' }

/** The spend request the node returns (POST …/spend-request), as far as a signing request needs it. */
export interface Gen2NodeSpendRequest {
  escrowId: string
  kind: 'RELEASE' | 'REFUND'
  path: Gen2SpendPath
  txid: string
  psbt: string
  funded: { txid: string; vout: number; amountSats: string }
  destination: { role: 'BUYER' | 'SELLER'; address: string; signature: string | null }
}

/**
 * Builds the envelope request for a node spend request: the operation is the spend's kind, the round its transaction
 * id. Throws when the payee's destination proof is missing. The request still has to pass checkEscrowSigningRequest.
 */
export function gen2SpendSigningRequest(spend: Gen2NodeSpendRequest, policy: Gen2PublicPolicy, network: Gen2Net, opts: { expiresAt: string; returnTo?: string }): EscrowSigningRequest<Gen2SpendPayloadV1> {
  if (!spend.destination?.signature) throw new Error('the payee has not signed its payout address')
  return {
    envelope: 1, chain: 'bitcoin', network: listedNetwork(network), escrowId: spend.escrowId, roundId: spend.txid, operation: spend.kind, payloadVersion: 1,
    payload: {
      psbt: spend.psbt, policy, path: spend.path, funded: { txid: spend.funded.txid, vout: spend.funded.vout, amountSats: String(spend.funded.amountSats) },
      payee: { role: spend.destination.role, address: spend.destination.address, signature: spend.destination.signature },
    },
    ...(opts.returnTo !== undefined ? { returnTo: opts.returnTo } : {}),
    expiresAt: opts.expiresAt,
  }
}

export const bitcoinEscrowVerifier: EscrowChainVerifier = {
  networks: GEN2_SIGNING_NETWORKS,
  payloadVersions: [1, 2],
  checkPayload(request) {
    const proof = PROOF_OPERATIONS.includes(request.operation)
    if (!proof && !SPEND_OPERATIONS.includes(request.operation)) return fail('the bitcoin escrow signs RELEASE, REFUND, KEY_POSSESSION or PAYOUT_DESTINATION only')
    try {
      if (request.payloadVersion === 2 && request.operation !== 'KEY_POSSESSION') return fail('payload version 2 is for key registration only')
      if (proof) proofOf(request)
      else gen2SpendRequestSummary(request as EscrowSigningRequest<Gen2SpendPayloadV1>)
      return { ok: true }
    } catch (e) {
      return fail(String((e as Error).message).replace(/^gen2 (spend|verifier): /, ''))
    }
  },
  payloadDigest(request) {
    if (PROOF_OPERATIONS.includes(request.operation)) {
      const pr = proofOf(request)
      const p = request.payload as Gen2ProofPayloadV1
      if (request.payloadVersion === 2) return bytesToHex(sha256(new TextEncoder().encode(JSON.stringify([request.operation, 2, pr.tx.getId(), p.role, pr.key, pr.outputScript]))))
      return bytesToHex(sha256(new TextEncoder().encode(JSON.stringify([request.operation, pr.tx.getId(), p.role, p.policy.publicDescriptorChecksum, pr.outputScript]))))
    }
    const p = request.payload as Gen2SpendPayloadV1
    const s = gen2SpendRequestSummary(request as EscrowSigningRequest<Gen2SpendPayloadV1>)
    const canonical = JSON.stringify([s.txid, p.path, p.policy.outputScript, p.policy.publicDescriptorChecksum, p.funded.txid, p.funded.vout, String(p.funded.amountSats), p.payee.role, p.payee.address, p.payee.signature])
    return bytesToHex(sha256(new TextEncoder().encode(canonical)))
  },
  verifySigned(request: EscrowSigningRequest, response: EscrowSigningResponse): ExternalSigningCheck {
    if (PROOF_OPERATIONS.includes(request.operation)) return verifySignedProof(request, response)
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

/** A proof answer: the same proof transaction with exactly one signature, by the role's proof key, on the proof leaf. */
function verifySignedProof(request: EscrowSigningRequest, response: EscrowSigningResponse): ExternalSigningCheck {
  try {
    const pr = proofOf(request)
    const signed = bitcoin.Psbt.fromBase64(String((response.payload as Gen2SignedPayloadV1)?.psbt))
    const tx = txOf(signed)
    if (tx.getId() !== pr.tx.getId()) return fail('the signed PSBT is another transaction')
    const sigs = signed.data.inputs[0]?.tapScriptSig ?? []
    if (sigs.length !== 1) return fail('a proof carries exactly one signature')
    const leafHash = gen2TapleafHash(hexToBytes(pr.leaf))
    const [s] = sigs
    if (bytesToHex(s.leafHash) !== bytesToHex(leafHash)) return fail('a signature for another leaf')
    if (bytesToHex(s.pubkey) !== pr.key) return fail('not the role\'s proof key')
    const sighash = tx.hashForWitnessV1(0, [hexToBytes(pr.outputScript)], [1n], bitcoin.Transaction.SIGHASH_DEFAULT, leafHash)
    if (s.signature.length !== 64 || !ecc.verifySchnorr(sighash, s.pubkey, s.signature)) return fail('the signature does not verify')
    return { ok: true }
  } catch {
    return fail('malformed signed payload')
  }
}

let registered = false
/** Registers the 'bitcoin' chain once (the Market app calls it at startup from the workspace entry). */
export function registerBitcoinEscrowChain(): void {
  if (registered) return
  registerReservedEscrowChain('bitcoin', bitcoinEscrowVerifier)
  registered = true
}

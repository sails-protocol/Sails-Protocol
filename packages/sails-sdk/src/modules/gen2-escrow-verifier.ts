/**
 * The 'bitcoin' chain verifier for the escrow signing envelope (Gen-2 escrow, regtest candidate, workspace-internal).
 * Spends (RELEASE, REFUND), the two setup proofs (KEY_POSSESSION, PAYOUT_DESTINATION) and the two setup records
 * (POLICY_CONFIRMATION, DEPOSIT_RECORD), each checked as its own kind: none stands for another or for a spend. A convenience check on the Market side: the node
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
  gen2KeyProofSignatureValid, GEN2_PUBLIC_POLICY_V2,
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
  if (!gen2SpendPathFitsOperation(request.operation, p.path)) throw new Error(`a ${request.operation} does not leave by the ${String(p.path)} way out`)
  if (p.payee?.role !== payee) throw new Error(`a ${request.operation} pays the ${payee.toLowerCase()}, not the ${String(p.payee?.role).toLowerCase()}`)
  const f = { network: listedNetwork(request.network), escrowId: request.escrowId, role: payee, funded: { txid: String(p.funded.txid), vout: p.funded.vout }, address: String(p.payee.address) }
  if (!verifyGen2PublicDestination(f, String(p.payee.signature), p.policy)) throw new Error(`the payout address was not authorized by the ${payee.toLowerCase()} for this deposit`)
  if (summary.outputs.some((o) => o.address !== f.address)) throw new Error(`the spend pays someone other than the ${payee.toLowerCase()}'s authorized address`)
  return summary
}

const PAYEE_OF: Record<string, 'BUYER' | 'SELLER' | undefined> = { RELEASE: 'BUYER', REFUND: 'SELLER' }

/**
 * The ways out each spend may take: the parties together, or the payee with the operators' quorum (a dispute decision).
 * A release never leaves by the seller's quorum and a refund never by the buyer's. The screen and the signer both refuse
 * through this one rule (gen2SpendRequestSummary), so a request with the two swapped is never offered.
 */
export function gen2SpendPathFitsOperation(operation: string, path: unknown): boolean {
  if (operation === 'RELEASE') return path === 'BILATERAL' || path === 'BUYER_WITH_QUORUM'
  if (operation === 'REFUND') return path === 'BILATERAL' || path === 'SELLER_WITH_QUORUM'
  return false
}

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


/**
 * Key registration round, payload v3 (KEY_POSSESSION, version-2 policies): the node's single-use round for one role,
 * with one challenge per slot [slot 0, slot 2]. No key travels to the signer: it answers with its own two leaf keys
 * and one registration proof for each, after the person confirms. The round is the slot-0 challenge.
 */
export interface Gen2KeyRoundPayloadV3 {
  role: Gen2Role
  challenges: [string, string]
}

/** The answer to a round: the role's two leaf keys [slot 0, slot 2] and each key's registration proof (Schnorr, hex). */
export interface Gen2KeyRoundAnswerV3 {
  keys: [string, string]
  signatures: [string, string]
}

/**
 * Policy confirmation, payload v1 (POLICY_CONFIRMATION, version-2 policies): the public policy the node built, for a
 * party's signer to check against its own keys at its role. The answer is the public descriptor checksum, which the
 * node compares again. The round is that checksum.
 */
export interface Gen2PolicyConfirmationPayloadV1 {
  role: 'BUYER' | 'SELLER'
  policy: Gen2PublicPolicy
}

export interface Gen2PolicyConfirmationAnswerV1 {
  publicDescriptorChecksum: string
}

/**
 * Deposit record, payload v1 (DEPOSIT_RECORD): the deposit transaction as the node's explorer serves it, for a party's
 * signer to check on its own (the one output paying the escrow's script) before it writes the recovery file. The
 * transaction alone never shows that it is confirmed: confirmations stay the node's own check. The round is the
 * funded outpoint "txid:vout".
 */
export interface Gen2DepositRecordPayloadV1 {
  role: 'BUYER' | 'SELLER'
  policy: Gen2PublicPolicy
  txHex: string
}

export interface Gen2DepositRecordAnswerV1 {
  txid: string
  vout: number
}

const ALL_ROLES: readonly Gen2Role[] = ['BUYER', 'SELLER', 'ARBITER_1', 'ARBITER_2', 'ARBITER_3']
const SETUP_OPERATIONS = ['POLICY_CONFIRMATION', 'DEPOSIT_RECORD']
const HEX32 = /^[0-9a-f]{64}$/
const exactFields = (o: unknown, fields: string[]) => o !== null && typeof o === 'object' && !Array.isArray(o) && Object.keys(o).sort().join() === [...fields].sort().join()
const isParty = (role: unknown): role is 'BUYER' | 'SELLER' => role === 'BUYER' || role === 'SELLER'

/** The one output of `txHex` paying `outputScript`; throws when it is not a transaction or pays it zero or several times. */
export function gen2DepositOutpoint(txHex: string, outputScript: string): { txid: string; vout: number; amountSats: bigint } {
  let tx: bitcoin.Transaction
  try { tx = bitcoin.Transaction.fromHex(String(txHex).trim()) } catch { throw new Error('this is not a transaction') }
  const outs = tx.outs.map((o, vout) => ({ vout, o })).filter(({ o }) => bytesToHex(o.script) === outputScript)
  if (outs.length !== 1) throw new Error(outs.length ? 'the transaction pays this escrow more than once' : 'the transaction does not pay this escrow')
  return { txid: tx.getId(), vout: outs[0].vout, amountSats: BigInt(outs[0].o.value) }
}

function keyRoundOf(request: EscrowSigningRequest): Gen2KeyRoundPayloadV3 & { network: Gen2Net } {
  if (request.operation !== 'KEY_POSSESSION') throw new Error('payload version 3 is for a key registration round only')
  const p = request.payload as Gen2KeyRoundPayloadV3
  if (!exactFields(p, ['role', 'challenges'])) throw new Error('a key registration round carries the role and its challenges only, never a key')
  const network = listedNetwork(request.network)
  if (!ALL_ROLES.includes(p.role)) throw new Error('unknown role')
  const c = p.challenges
  if (!Array.isArray(c) || c.length !== 2 || !c.every((x) => HEX32.test(String(x))) || c[0] === c[1]) throw new Error('a round has two different 32-byte hex challenges')
  if (request.roundId !== c[0]) throw new Error('the round is not this proof\'s')
  return { role: p.role, challenges: [c[0], c[1]], network }
}

function verifyKeyRoundAnswer(request: EscrowSigningRequest, response: EscrowSigningResponse): ExternalSigningCheck {
  try {
    const r = keyRoundOf(request)
    const a = response.payload as Gen2KeyRoundAnswerV3
    if (!exactFields(a, ['keys', 'signatures']) || !Array.isArray(a.keys) || a.keys.length !== 2 || !Array.isArray(a.signatures) || a.signatures.length !== 2) return fail('malformed signed payload')
    if (!a.keys.every((k) => HEX32.test(String(k))) || a.keys[0] === a.keys[1]) return fail('the answer needs two different 32-byte x-only keys')
    for (const [i, slot] of ([0, 2] as const).entries()) {
      const f = { network: r.network, escrowId: request.escrowId, role: r.role, slot, key: a.keys[i], challenge: r.challenges[i] }
      if (!gen2KeyProofSignatureValid(f, String(a.signatures[i]))) return fail(`the slot ${slot} key registration proof does not verify`)
    }
    return { ok: true }
  } catch {
    return fail('malformed signed payload')
  }
}

function policyConfirmationOf(request: EscrowSigningRequest): Gen2PolicyConfirmationPayloadV1 & { network: Gen2Net } {
  const p = request.payload as Gen2PolicyConfirmationPayloadV1
  if (!exactFields(p, ['role', 'policy'])) throw new Error('a policy confirmation carries the role and the policy only')
  const network = listedNetwork(request.network)
  if (!isParty(p.role)) throw new Error('only a party confirms the policy')
  if (!String(p.policy?.policyVersion).startsWith(GEN2_PUBLIC_POLICY_V2)) throw new Error('this policy is not built from leaf keys')
  const check = verifyGen2PublicPolicy(p.policy, network)
  if (!check.ok) throw new Error(String(check.reason))
  if (request.roundId !== p.policy.publicDescriptorChecksum) throw new Error('the round is not for this policy')
  return { role: p.role, policy: p.policy, network }
}

function depositRecordOf(request: EscrowSigningRequest): Gen2DepositRecordPayloadV1 & { network: Gen2Net; funded: { txid: string; vout: number; amountSats: bigint } } {
  const p = request.payload as Gen2DepositRecordPayloadV1
  if (!exactFields(p, ['role', 'policy', 'txHex'])) throw new Error('a deposit record carries the role, the policy and the transaction only')
  const network = listedNetwork(request.network)
  if (!isParty(p.role)) throw new Error('only a party records the deposit')
  const check = verifyGen2PublicPolicy(p.policy, network)
  if (!check.ok) throw new Error(String(check.reason))
  const funded = gen2DepositOutpoint(p.txHex, p.policy.outputScript)
  if (request.roundId !== `${funded.txid}:${funded.vout}`) throw new Error('the round is not for this deposit')
  return { role: p.role, policy: p.policy, txHex: p.txHex, network, funded }
}

function setupOf(request: EscrowSigningRequest) {
  if (request.payloadVersion !== 1) throw new Error('a setup record is payload version 1')
  return request.operation === 'POLICY_CONFIRMATION' ? policyConfirmationOf(request) : depositRecordOf(request)
}

function verifySetupAnswer(request: EscrowSigningRequest, response: EscrowSigningResponse): ExternalSigningCheck {
  try {
    if (request.operation === 'POLICY_CONFIRMATION') {
      const p = policyConfirmationOf(request)
      const a = response.payload as Gen2PolicyConfirmationAnswerV1
      if (!exactFields(a, ['publicDescriptorChecksum'])) return fail('malformed signed payload')
      return a.publicDescriptorChecksum === p.policy.publicDescriptorChecksum ? { ok: true } : fail('the confirmed checksum is not this policy\'s')
    }
    const d = depositRecordOf(request)
    const a = response.payload as Gen2DepositRecordAnswerV1
    if (!exactFields(a, ['txid', 'vout'])) return fail('malformed signed payload')
    return a.txid === d.funded.txid && a.vout === d.funded.vout ? { ok: true } : fail('the recorded deposit is not this one')
  } catch {
    return fail('malformed signed payload')
  }
}

type SetupOptions = { expiresAt: string; returnTo?: string }
const envelope = <P>(network: Gen2Net, escrowId: string, roundId: string, operation: EscrowSigningRequest['operation'], payloadVersion: number, payload: P, opts: SetupOptions): EscrowSigningRequest<P> => ({
  envelope: 1, chain: 'bitcoin', network: listedNetwork(network), escrowId, roundId, operation, payloadVersion, payload,
  ...(opts.returnTo !== undefined ? { returnTo: opts.returnTo } : {}),
  expiresAt: opts.expiresAt,
})

/** The request for a node's key registration round (POST …/leaf-key-round): the role and its two challenges, never a key. */
export function gen2KeyRoundSigningRequest(round: { network: Gen2Net; escrowId: string; role: Gen2Role; challenges: [string, string] }, opts: SetupOptions): EscrowSigningRequest<Gen2KeyRoundPayloadV3> {
  return envelope(round.network, round.escrowId, round.challenges[0], 'KEY_POSSESSION', 3, { role: round.role, challenges: [round.challenges[0], round.challenges[1]] }, opts)
}

/** The request for a role's possession proof on the built policy (POST …/possession-challenge gives the challenge). */
export function gen2PossessionSigningRequest(c: { network: Gen2Net; escrowId: string; role: Gen2Role; challenge: string }, policy: Gen2PublicPolicy, opts: SetupOptions): EscrowSigningRequest<Gen2ProofPayloadV1> {
  const network = listedNetwork(c.network)
  const message = gen2PublicPossessionMessage({ network, escrowId: c.escrowId, role: c.role, challenge: c.challenge }, policy)
  const psbt = gen2ProofPsbt(policy, network, c.role, { message, opReturnNote: GEN2_POSSESSION_NOTE }, { fingerprint: '00000000', path: 'm' })
  return envelope(network, c.escrowId, c.challenge, 'KEY_POSSESSION', 1, { psbt, policy, role: c.role, message, opReturnNote: GEN2_POSSESSION_NOTE, challenge: c.challenge }, opts)
}

/** The request for a party's payout address authorization for the funded outpoint (POST …/destination-request). */
export function gen2DestinationSigningRequest(d: { network: Gen2Net; escrowId: string; role: 'BUYER' | 'SELLER'; funded: { txid: string; vout: number }; address: string }, policy: Gen2PublicPolicy, opts: SetupOptions): EscrowSigningRequest<Gen2ProofPayloadV1> {
  const network = listedNetwork(d.network)
  const funded = { txid: d.funded.txid, vout: d.funded.vout }
  const message = gen2PublicDestinationMessage({ network, escrowId: d.escrowId, role: d.role, funded, address: d.address }, policy)
  const note = `Sails payout to ${d.address}`
  const psbt = gen2ProofPsbt(policy, network, d.role, { message, opReturnNote: note }, { fingerprint: '00000000', path: 'm' })
  return envelope(network, d.escrowId, `${funded.txid}:${funded.vout}`, 'PAYOUT_DESTINATION', 1, { psbt, policy, role: d.role, message, opReturnNote: note, funded, address: d.address }, opts)
}

/** The request for a party's signer to check the built policy against its own keys (GET …/policy gives it). */
export function gen2PolicyConfirmationSigningRequest(escrowId: string, policy: Gen2PublicPolicy, network: Gen2Net, role: 'BUYER' | 'SELLER', opts: SetupOptions): EscrowSigningRequest<Gen2PolicyConfirmationPayloadV1> {
  return envelope(network, escrowId, policy.publicDescriptorChecksum, 'POLICY_CONFIRMATION', 1, { role, policy }, opts)
}

/** The request for a party's signer to record the deposit and write its recovery file (GET …/deposit-tx gives the transaction). */
export function gen2DepositRecordSigningRequest(escrowId: string, policy: Gen2PublicPolicy, network: Gen2Net, role: 'BUYER' | 'SELLER', txHex: string, opts: SetupOptions): EscrowSigningRequest<Gen2DepositRecordPayloadV1> {
  const funded = gen2DepositOutpoint(txHex, policy.outputScript)
  return envelope(network, escrowId, `${funded.txid}:${funded.vout}`, 'DEPOSIT_RECORD', 1, { role, policy, txHex: String(txHex).trim() }, opts)
}

export const bitcoinEscrowVerifier: EscrowChainVerifier = {
  networks: GEN2_SIGNING_NETWORKS,
  payloadVersions: [1, 2, 3],
  checkPayload(request) {
    const proof = PROOF_OPERATIONS.includes(request.operation)
    const setup = SETUP_OPERATIONS.includes(request.operation)
    if (!proof && !setup && !SPEND_OPERATIONS.includes(request.operation)) return fail('the bitcoin escrow signs RELEASE, REFUND, KEY_POSSESSION, PAYOUT_DESTINATION, POLICY_CONFIRMATION or DEPOSIT_RECORD only')
    try {
      if (setup) { setupOf(request); return { ok: true } }
      if (request.payloadVersion === 3) { keyRoundOf(request); return { ok: true } }
      if (request.payloadVersion === 2 && request.operation !== 'KEY_POSSESSION') return fail('payload version 2 is for key registration only')
      if (!proof && request.payloadVersion !== 1) return fail('a spend is payload version 1')
      if (proof) proofOf(request)
      else gen2SpendRequestSummary(request as EscrowSigningRequest<Gen2SpendPayloadV1>)
      return { ok: true }
    } catch (e) {
      return fail(String((e as Error).message).replace(/^gen2 (spend|verifier): /, ''))
    }
  },
  payloadDigest(request) {
    const digest = (v: unknown[]) => bytesToHex(sha256(new TextEncoder().encode(JSON.stringify(v))))
    if (SETUP_OPERATIONS.includes(request.operation)) {
      if (request.payloadVersion !== 1) throw new Error('a setup record is payload version 1')
      if (request.operation === 'DEPOSIT_RECORD') {
        const d = depositRecordOf(request)
        return digest([request.operation, d.role, d.funded.txid, d.funded.vout, String(d.funded.amountSats), d.policy.outputScript])
      }
      const c = policyConfirmationOf(request)
      return digest([request.operation, c.role, c.policy.publicDescriptorChecksum, c.policy.outputScript])
    }
    if (request.payloadVersion === 3) {
      const r = keyRoundOf(request)
      return digest([request.operation, 3, r.role, r.challenges[0], r.challenges[1]])
    }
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
    if (SETUP_OPERATIONS.includes(request.operation)) return verifySetupAnswer(request, response)
    if (request.payloadVersion === 3) return verifyKeyRoundAnswer(request, response)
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

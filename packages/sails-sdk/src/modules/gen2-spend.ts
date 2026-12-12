/**
 * @satsails/p2p-trading-sdk — Gen-2 escrow spend (regtest candidate, internal; not a live rail).
 *
 * Builds the one PSBT a decision allows, checks what a signer sends back, and finalizes it. The policy, its address and its checks come from gen2-escrow.ts unchanged; nothing here trusts the
 * node, the caller's network label or the signer.
 *
 * - One input: the escrow's funded outpoint. Outputs: only the decided ones. nLockTime 0, nSequence 0xfffffffd.
 * - Only the leaf of the chosen path is offered to the signer, with only that leaf's key derivations.
 * - A signer's answer must be the same unsigned transaction, with 64-byte (SIGHASH_DEFAULT) signatures that verify
 *   against that leaf's sighash, from that leaf's keys only.
 * - multi_a needs exactly 2 valid signatures (NUMEQUAL): finalization uses exactly 2 operators, empty for the third.
 */
import * as bitcoin from 'bitcoinjs-lib'
import * as ecc from '@bitcoinerlab/secp256k1'
import { HDKey } from '@scure/bip32'
import { normalizeBitcoinNetwork } from '@satsails/p2p-schemas'
import { bytesToHex, hexToBytes } from '../encoding'
import { gen2EscrowFromPolicy, gen2TapleafHash, verifyGen2PublicPolicy, type Gen2Escrow, type Gen2Policy, type Gen2PublicPolicy, type Gen2Role } from './gen2-escrow'
import type { EscrowKeyNetwork } from './escrow-key-derivation'

bitcoin.initEccLib(ecc)

/** Which leaf spends: the parties together, or one party with 2 of the 3 operators. */
export type Gen2SpendPath = 'BILATERAL' | 'BUYER_WITH_QUORUM' | 'SELLER_WITH_QUORUM'

export interface Gen2Funded { txid: string; vout: number; amountSats: bigint }

/** Where a role's per-escrow account sits in its own wallet, so that wallet finds the key (fingerprint 8 hex, m/…). */
export interface Gen2KeyOrigin { fingerprint: string; path: string }

export interface Gen2SpendRequest {
  funded: Gen2Funded
  path: Gen2SpendPath
  outputs: { address: string; valueSats: bigint }[]
  /** Finite, positive cap on the miner fee rate, as for the P2WSH settlement check. */
  maxFeeRateSatPerVb: number
  /** Optional cap on the miner fee as a share of the escrow amount, in basis points (500 = 5%). */
  maxFeeProportionBps?: number
  origins?: Partial<Record<Gen2Role, Gen2KeyOrigin>>
}

type Net = 'mainnet' | 'testnet' | 'regtest'
const netOf = (network: EscrowKeyNetwork): Net => normalizeBitcoinNetwork(network) as Net
const btcNet = (n: Net) => (n === 'mainnet' ? bitcoin.networks.bitcoin : n === 'regtest' ? bitcoin.networks.regtest : bitcoin.networks.testnet)
const versions = (n: Net) => (n === 'mainnet' ? { private: 0x0488ade4, public: 0x0488b21e } : { private: 0x04358394, public: 0x043587cf })

const SEQUENCE = 0xfffffffd
const ROLES: Gen2Role[] = ['BUYER', 'SELLER', 'ARBITER_1', 'ARBITER_2', 'ARBITER_3']

/** Leaf script, and its keys in script order as [role, receive branch]. Fixed by the template. */
function leafOf(escrow: Gen2Escrow, path: Gen2SpendPath): { script: Uint8Array; keys: [Gen2Role, number][]; depth: number } {
  if (path === 'BILATERAL') return { script: hexToBytes(escrow.leaves.buyerSeller), keys: [['BUYER', 0], ['SELLER', 0]], depth: 1 }
  if (path === 'BUYER_WITH_QUORUM') return { script: hexToBytes(escrow.leaves.buyerQuorum), keys: [['BUYER', 2], ['ARBITER_1', 0], ['ARBITER_2', 0], ['ARBITER_3', 0]], depth: 2 }
  if (path === 'SELLER_WITH_QUORUM') return { script: hexToBytes(escrow.leaves.sellerQuorum), keys: [['SELLER', 2], ['ARBITER_1', 2], ['ARBITER_2', 2], ['ARBITER_3', 2]], depth: 2 }
  throw new Error('gen2 spend: unknown path')
}

function dustOf(script: Uint8Array): bigint {
  if (script.length === 22 && script[0] === 0x00) return 294n // P2WPKH
  if (script.length === 34 && (script[0] === 0x00 || script[0] === 0x51)) return 330n // P2WSH, P2TR
  return 546n
}

/** Upper bound on the finalized size: base + the leaf's witness (sigs, empty slot, script, control block). */
function estimatedVsize(tx: bitcoin.Transaction, leaf: { script: Uint8Array; depth: number }, path: Gen2SpendPath): number {
  const items = path === 'BILATERAL' ? [65, 65] : [65, 65, 65, 1]
  const scriptLen = leaf.script.length + (leaf.script.length < 253 ? 1 : 3)
  const control = 1 + 33 + 32 * leaf.depth
  const witness = 2 + 1 + items.reduce((a, b) => a + b, 0) + scriptLen + control
  return tx.byteLength(false) + Math.ceil(witness / 4)
}

function build(policy: Gen2Policy, network: EscrowKeyNetwork, req: Gen2SpendRequest) {
  const n = netOf(network)
  const net = btcNet(n)
  const escrow = gen2EscrowFromPolicy(policy, network) // verifies the policy; throws on refusal
  if (!/^[0-9a-f]{64}$/.test(String(req.funded.txid)) || !Number.isInteger(req.funded.vout) || req.funded.vout < 0) throw new Error('gen2 spend: bad funded outpoint')
  if (typeof req.funded.amountSats !== 'bigint' || req.funded.amountSats <= 0n) throw new Error('gen2 spend: bad funded amount')
  if (!Number.isFinite(req.maxFeeRateSatPerVb) || req.maxFeeRateSatPerVb <= 0) throw new Error('gen2 spend: a finite, positive fee-rate cap is required')
  if (req.maxFeeProportionBps !== undefined && (!Number.isInteger(req.maxFeeProportionBps) || req.maxFeeProportionBps <= 0 || req.maxFeeProportionBps > 10_000)) throw new Error('gen2 spend: the fee share cap must be whole basis points in 1..10000')
  if (!Array.isArray(req.outputs) || req.outputs.length === 0) throw new Error('gen2 spend: at least one output')
  const leaf = leafOf(escrow, req.path)
  const leafHash = gen2TapleafHash(leaf.script)
  const tree: [{ output: Uint8Array }, [{ output: Uint8Array }, { output: Uint8Array }]] = [
    { output: hexToBytes(escrow.leaves.buyerSeller) }, [{ output: hexToBytes(escrow.leaves.buyerQuorum) }, { output: hexToBytes(escrow.leaves.sellerQuorum) }],
  ]
  const internal = hexToBytes(escrow.internalKey)
  const redeemed = bitcoin.payments.p2tr({ internalPubkey: internal, scriptTree: tree, redeem: { output: leaf.script, redeemVersion: 0xc0 }, network: net })
  const controlBlock = redeemed.witness![redeemed.witness!.length - 1]
  const outputScript = hexToBytes(escrow.outputScript)

  const psbt = new bitcoin.Psbt({ network: net })
  psbt.setVersion(2)
  psbt.setLocktime(0)
  const accounts = policy.keys.slice(0, 5).map((x) => HDKey.fromExtendedKey(x, versions(n)))
  psbt.addInput({
    hash: req.funded.txid, index: req.funded.vout, sequence: SEQUENCE,
    witnessUtxo: { script: outputScript, value: req.funded.amountSats },
    tapInternalKey: internal,
    tapMerkleRoot: redeemed.hash!,
    tapLeafScript: [{ leafVersion: 0xc0, script: leaf.script, controlBlock }],
    tapBip32Derivation: leaf.keys.map(([role, branch]) => {
      const account = accounts[ROLES.indexOf(role)]
      const o = req.origins?.[role]
      const fingerprint = o ? hexToBytes(o.fingerprint) : u32(account.fingerprint)
      const base = o ? o.path.replace(/\/$/, '') : 'm'
      if (fingerprint.length !== 4 || !/^m(\/\d+['h]?)*$/.test(base)) throw new Error(`gen2 spend: bad origin for ${role}`)
      return { masterFingerprint: fingerprint, path: `${base}/${branch}/0`, pubkey: account.deriveChild(branch).deriveChild(0).publicKey!.subarray(1), leafHashes: [leafHash] }
    }),
  })
  let total = 0n
  for (const o of req.outputs) {
    if (typeof o.valueSats !== 'bigint' || o.valueSats <= 0n) throw new Error('gen2 spend: bad output amount')
    const script = bitcoin.address.toOutputScript(o.address, net) // the escrow's network, never another prefix
    if (o.valueSats < dustOf(script)) throw new Error('gen2 spend: output below dust')
    psbt.addOutput({ script, value: o.valueSats })
    total += o.valueSats
  }
  const fee = req.funded.amountSats - total
  if (fee <= 0n) throw new Error('gen2 spend: outputs exceed the escrow amount')
  const vsize = estimatedVsize(bitcoin.Transaction.fromBuffer(psbt.data.getTransaction()), leaf, req.path)
  if (Number(fee) > req.maxFeeRateSatPerVb * vsize) throw new Error(`gen2 spend: miner fee ${fee} is above the cap of ${req.maxFeeRateSatPerVb} sat/vB`)
  if (req.maxFeeProportionBps !== undefined && fee * 10_000n > req.funded.amountSats * BigInt(req.maxFeeProportionBps)) throw new Error(`gen2 spend: miner fee ${fee} is above ${req.maxFeeProportionBps / 100}% of the escrow amount`)
  return { psbt, escrow, leaf, leafHash, fee, vsize }
}

/** Pilot limits of a Gen-2 spend's miner fee: the smaller of 25 sat/vB and 5% of the escrow amount. */
export const GEN2_MAX_FEE_RATE_SAT_PER_VB = 25
export const GEN2_MAX_FEE_PROPORTION_BPS = 500

/**
 * The miner fee for a one-output spend to `address` at the network's estimated rate: ceil(rate × the finalized size
 * bound of the path's leaf). The receiver pays it (output = amount − fee). Refuses a rate that is not finite and
 * positive or is above the cap, and a fee above the share cap or leaving an output below dust: nothing is proposed,
 * the caller waits and estimates again. The cap is never raised here.
 */
export function gen2SpendFee(policy: Gen2Policy, network: EscrowKeyNetwork, req: Omit<Gen2SpendRequest, 'outputs'> & { address: string; feeRateSatPerVb: number }): bigint {
  if (!Number.isFinite(req.feeRateSatPerVb) || req.feeRateSatPerVb <= 0) throw new Error('gen2 spend: no usable fee estimate')
  if (req.feeRateSatPerVb > req.maxFeeRateSatPerVb) throw new Error(`gen2 spend: the estimated fee rate ${req.feeRateSatPerVb} sat/vB is above the cap of ${req.maxFeeRateSatPerVb} sat/vB`)
  const { feeRateSatPerVb, address, ...rest } = req
  const probe = build(policy, network, { ...rest, maxFeeProportionBps: undefined, outputs: [{ address, valueSats: req.funded.amountSats - 1n }] })
  const fee = BigInt(Math.ceil(feeRateSatPerVb * probe.vsize))
  if (fee >= req.funded.amountSats) throw new Error('gen2 spend: outputs exceed the escrow amount')
  build(policy, network, { ...rest, outputs: [{ address, valueSats: req.funded.amountSats - fee }] }) // share cap and dust
  return fee
}

export interface Gen2SpendSummary { grossSats: bigint; feeSats: bigint; netSats: bigint; address: string; feeRateSatPerVb: number }

/**
 * What a signer shows before confirming, computed from the PSBT itself: escrow amount (gross), miner fee, what the
 * receiver gets (net) and where. The PSBT must be the one rebuilt from the same decision, and its fee within the
 * pilot limits whatever the request says; anything else throws and nothing is signed.
 */
export function gen2SpendSummary(psbtBase64: string, policy: Gen2Policy, network: EscrowKeyNetwork, req: Gen2SpendRequest): Gen2SpendSummary {
  const limits = { ...req, maxFeeRateSatPerVb: Math.min(req.maxFeeRateSatPerVb, GEN2_MAX_FEE_RATE_SAT_PER_VB), maxFeeProportionBps: Math.min(req.maxFeeProportionBps ?? GEN2_MAX_FEE_PROPORTION_BPS, GEN2_MAX_FEE_PROPORTION_BPS) }
  const built = build(policy, network, limits)
  let given: bitcoin.Psbt
  try {
    given = bitcoin.Psbt.fromBase64(psbtBase64)
  } catch {
    throw new Error('gen2 spend: not a PSBT')
  }
  const tx = (p: bitcoin.Psbt) => bitcoin.Transaction.fromBuffer(p.data.getTransaction()).toHex()
  if (tx(given) !== tx(built.psbt)) throw new Error('gen2 spend: the PSBT is not the transaction of this decision')
  const out = req.outputs[0]
  return { grossSats: req.funded.amountSats, feeSats: built.fee, netSats: req.funded.amountSats - built.fee, address: out.address, feeRateSatPerVb: Number(built.fee) / built.vsize }
}

export interface Gen2PublicSpendSummary { grossSats: bigint; feeSats: bigint; netSats: bigint; outputs: { address: string; valueSats: bigint }[]; feeRateSatPerVb: number; path: Gen2SpendPath; txid: string }

/**
 * The signer's own summary, from the PSBT and the escrow's public policy only (no account key, nothing the node says
 * about amounts): the PSBT must spend exactly the given funded outpoint of this escrow through the leaf of `path`, and
 * nothing else, with a miner fee within the pilot limits. `committed` is the escrow output the party already holds.
 * Throws on anything else; nothing is to be signed then.
 */
export function gen2PublicSpendSummary(psbtBase64: string, pub: Gen2PublicPolicy, network: EscrowKeyNetwork, path: Gen2SpendPath, funded: Gen2Funded, committed?: { outputScript: string }): Gen2PublicSpendSummary {
  const check = verifyGen2PublicPolicy(pub, network, undefined, committed)
  if (!check.ok) throw new Error(`gen2 spend: ${check.reason}`)
  const net = btcNet(netOf(network))
  const leaf = { script: hexToBytes(path === 'BILATERAL' ? pub.leaves.buyerSeller : path === 'BUYER_WITH_QUORUM' ? pub.leaves.buyerQuorum : path === 'SELLER_WITH_QUORUM' ? pub.leaves.sellerQuorum : ''), depth: path === 'BILATERAL' ? 1 : 2 }
  if (leaf.script.length === 0) throw new Error('gen2 spend: unknown path')
  let psbt: bitcoin.Psbt
  try {
    psbt = bitcoin.Psbt.fromBase64(psbtBase64, { network: net })
  } catch {
    throw new Error('gen2 spend: not a PSBT')
  }
  const tx = bitcoin.Transaction.fromBuffer(psbt.data.getTransaction())
  if (tx.ins.length !== 1 || psbt.data.inputs.length !== 1) throw new Error('gen2 spend: exactly one input')
  const ins = tx.ins[0], input = psbt.data.inputs[0]
  if (bytesToHex(Uint8Array.from(ins.hash).reverse()) !== funded.txid || ins.index !== funded.vout) throw new Error('gen2 spend: the input is not the funded outpoint')
  if (tx.locktime !== 0 || ins.sequence !== SEQUENCE) throw new Error('gen2 spend: unexpected locktime or sequence')
  if (!input.witnessUtxo || bytesToHex(input.witnessUtxo.script) !== pub.outputScript || input.witnessUtxo.value !== funded.amountSats) throw new Error('gen2 spend: the input is not this escrow\'s funded output')
  if (input.tapLeafScript?.length !== 1 || bytesToHex(input.tapLeafScript[0].script) !== bytesToHex(leaf.script)) throw new Error('gen2 spend: the PSBT offers another leaf than the decided path')
  const outputs = tx.outs.map((o) => ({ address: bitcoin.address.fromOutputScript(o.script, net), valueSats: o.value }))
  const total = outputs.reduce((a, o) => a + o.valueSats, 0n)
  const fee = funded.amountSats - total
  if (outputs.length === 0 || fee <= 0n) throw new Error('gen2 spend: bad outputs')
  const vsize = estimatedVsize(tx, leaf, path)
  if (Number(fee) > GEN2_MAX_FEE_RATE_SAT_PER_VB * vsize) throw new Error(`gen2 spend: miner fee ${fee} is above the cap of ${GEN2_MAX_FEE_RATE_SAT_PER_VB} sat/vB`)
  if (fee * 10_000n > funded.amountSats * BigInt(GEN2_MAX_FEE_PROPORTION_BPS)) throw new Error(`gen2 spend: miner fee ${fee} is above ${GEN2_MAX_FEE_PROPORTION_BPS} bps of the escrow`)
  return { grossSats: funded.amountSats, feeSats: fee, netSats: funded.amountSats - fee, outputs, feeRateSatPerVb: Number(fee) / vsize, path, txid: tx.getId() }
}

const u32 = (v: number) => Uint8Array.from([v >>> 24, (v >>> 16) & 0xff, (v >>> 8) & 0xff, v & 0xff])

/** The PSBT (base64) for one decision. Throws on any input it refuses. */
export function gen2SpendPsbt(policy: Gen2Policy, network: EscrowKeyNetwork, req: Gen2SpendRequest): string {
  return build(policy, network, req).psbt.toBase64()
}

export type Gen2SignedCheck =
  | { ok: true; complete: boolean; signers: Gen2Role[]; discarded: number; psbt: string }
  | { ok: false; reason: string }

const PATHS: Gen2SpendPath[] = ['BILATERAL', 'BUYER_WITH_QUORUM', 'SELLER_WITH_QUORUM']

/**
 * Checks a signer's PSBT against the PSBT rebuilt here from the same decision (never against what anyone sent): same
 * unsigned transaction; every signature 64 bytes, from a key of the leaf it names, valid for that leaf's sighash in
 * this transaction. Signatures for the chosen leaf count; valid ones for another leaf of this escrow (a wallet that
 * knows the whole policy signs every leaf it is in) give no new power under SIGHASH_DEFAULT and are dropped. `psbt` is
 * the clean PSBT to pass on or finalize: the rebuilt one plus only the chosen leaf's signatures. `complete` when the
 * leaf can be finalized: both parties (bilateral) or the party plus at least 2 distinct operators. Never throws.
 */
export function checkGen2SignedPsbt(signedBase64: string, policy: Gen2Policy, network: EscrowKeyNetwork, req: Gen2SpendRequest): Gen2SignedCheck {
  try {
    const { psbt: expected, escrow, leaf } = build(policy, network, req)
    const signed = bitcoin.Psbt.fromBase64(String(signedBase64), { network: btcNet(netOf(network)) })
    if (bytesToHex(signed.data.getTransaction()) !== bytesToHex(expected.data.getTransaction())) return { ok: false, reason: 'not the transaction of this decision' }
    if (signed.data.inputs.length !== 1) return { ok: false, reason: 'expected exactly one input' }
    const input = signed.data.inputs[0]
    if (input.partialSig?.length || input.tapKeySig || input.finalScriptWitness) return { ok: false, reason: 'unexpected signature kind' }
    const tx = bitcoin.Transaction.fromBuffer(expected.data.getTransaction())
    const leaves = new Map(PATHS.map((p) => {
      const l = leafOf(escrow, p)
      const hash = gen2TapleafHash(l.script)
      return [bytesToHex(hash), {
        path: p, hash,
        sighash: tx.hashForWitnessV1(0, [hexToBytes(escrow.outputScript)], [req.funded.amountSats], bitcoin.Transaction.SIGHASH_DEFAULT, hash),
        keys: l.keys.map(([role, branch]) => ({ role, key: bytesToHex(keyAt(policy, network, role, branch)) })),
      }]
    }))
    const signers = new Set<Gen2Role>()
    const kept: { pubkey: Uint8Array; leafHash: Uint8Array; signature: Uint8Array }[] = []
    let discarded = 0
    for (const s of input.tapScriptSig ?? []) {
      const l = leaves.get(bytesToHex(s.leafHash))
      if (!l) return { ok: false, reason: 'a signature for a leaf outside this escrow' }
      if (s.signature.length !== 64) return { ok: false, reason: 'only 64-byte signatures (SIGHASH_DEFAULT) are accepted' }
      const k = l.keys.find((x) => x.key === bytesToHex(s.pubkey))
      if (!k) return { ok: false, reason: 'a signature from a key outside its leaf' }
      if (!ecc.verifySchnorr(l.sighash, s.pubkey, s.signature)) return { ok: false, reason: 'an invalid signature' }
      if (l.path !== req.path) { discarded++; continue }
      if (!signers.has(k.role)) kept.push({ pubkey: s.pubkey, leafHash: s.leafHash, signature: s.signature })
      signers.add(k.role)
    }
    if (kept.length) expected.updateInput(0, { tapScriptSig: kept })
    const list = ROLES.filter((r) => signers.has(r))
    const operators = list.filter((r) => r.startsWith('ARBITER')).length
    const complete = req.path === 'BILATERAL' ? signers.has('BUYER') && signers.has('SELLER') : signers.has(leaf.keys[0][0]) && operators >= 2
    return { ok: true, complete, signers: list, discarded, psbt: expected.toBase64() }
  } catch (e) {
    return { ok: false, reason: String((e as Error).message).replace(/^gen2 (spend|policy): /, '') }
  }
}

function keyAt(policy: Gen2Policy, network: EscrowKeyNetwork, role: Gen2Role, branch: number): Uint8Array {
  return HDKey.fromExtendedKey(policy.keys[ROLES.indexOf(role)], versions(netOf(network))).deriveChild(branch).deriveChild(0).publicKey!.subarray(1)
}

function varint(n: number): number[] {
  if (n < 253) return [n]
  return [253, n & 0xff, n >> 8]
}
function witnessBytes(items: Uint8Array[]): Uint8Array {
  return Uint8Array.from([...varint(items.length), ...items.flatMap((i) => [...varint(i.length), ...i])])
}

/**
 * Finalizes a complete, checked PSBT and returns the raw transaction hex. Witness in script order: the stack's top is
 * consumed first, so signatures go in reverse key order, `sig(P)` last for the quorum leaves, exactly 2 operators and
 * an empty slot for the third (multi_a counts valid signatures with NUMEQUAL).
 */
export function finalizeGen2Psbt(signedBase64: string, policy: Gen2Policy, network: EscrowKeyNetwork, req: Gen2SpendRequest): string {
  const check = checkGen2SignedPsbt(signedBase64, policy, network, req)
  if (!check.ok) throw new Error(`gen2 finalize: ${check.reason}`)
  if (!check.complete) throw new Error('gen2 finalize: not enough signatures for this leaf')
  const { leaf } = build(policy, network, req)
  const psbt = bitcoin.Psbt.fromBase64(check.psbt, { network: btcNet(netOf(network)) })
  const input = psbt.data.inputs[0]
  const sigOf = (role: Gen2Role, branch: number) => {
    const key = bytesToHex(keyAt(policy, network, role, branch))
    return input.tapScriptSig!.find((s) => bytesToHex(s.pubkey) === key)?.signature
  }
  const slots = leaf.keys.map(([role, branch]) => sigOf(role, branch))
  if (req.path !== 'BILATERAL') {
    let used = 0
    for (let i = 1; i < slots.length; i++) { if (slots[i] && used < 2) used++; else slots[i] = undefined }
  }
  const stack = slots.map((s) => s ?? new Uint8Array(0)).reverse()
  const control = input.tapLeafScript![0].controlBlock
  psbt.updateInput(0, { finalScriptWitness: witnessBytes([...stack, leaf.script, control]) })
  for (const k of ['tapScriptSig', 'tapLeafScript', 'tapBip32Derivation', 'tapInternalKey', 'tapMerkleRoot'] as const) delete (psbt.data.inputs[0] as Record<string, unknown>)[k]
  return psbt.extractTransaction(true).toHex()
}

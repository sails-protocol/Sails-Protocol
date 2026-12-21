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
import { sha256 } from '@noble/hashes/sha2.js'
import { bytesToHex, hexToBytes } from '../encoding'
import { GEN2_PUBLIC_POLICY_V2, deviceAddressMatchesGen2Escrow, gen2BtcNetwork, gen2KeyVersions, gen2NetOf, type Gen2Net, gen2EscrowFromPolicy, gen2TapleafHash, verifyGen2Policy, verifyGen2PublicPolicy, type Gen2Escrow, type Gen2Policy, type Gen2PublicPolicy, type Gen2Role } from './gen2-escrow'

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

type Net = ReturnType<typeof gen2NetOf>
const netOf = gen2NetOf
const btcNet = gen2BtcNetwork
const versions = gen2KeyVersions

const SEQUENCE = 0xfffffffd
const ROLES: Gen2Role[] = ['BUYER', 'SELLER', 'ARBITER_1', 'ARBITER_2', 'ARBITER_3']

/** Leaf script, and its keys in script order as [role, receive branch]. Fixed by the template. */
function leafOf(escrow: Pick<Gen2Escrow, 'leaves'>, path: Gen2SpendPath): { script: Uint8Array; keys: [Gen2Role, number][]; depth: number } {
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

/**
 * A spend policy: the account-xpub policy (version 1), or a version-2 public policy (ten leaf keys, no xpub). Each
 * escrow spends only under its own version; a version-1 public policy is not accepted here.
 */
export type Gen2SpendPolicy = Gen2Policy | Gen2PublicPolicy

/** The escrow, each leaf key and a fallback key fingerprint, from either version; verifies the policy, throws on refusal. */
function viewOf(policy: Gen2SpendPolicy, network: Gen2Net) {
  if (typeof (policy as Gen2PublicPolicy)?.policyVersion === 'string') {
    const p = policy as Gen2PublicPolicy
    if (!p.policyVersion.startsWith(GEN2_PUBLIC_POLICY_V2)) throw new Error('gen2 spend: a public policy spends here only in version 2')
    const check = verifyGen2PublicPolicy(p, network)
    if (!check.ok) throw new Error(`gen2 policy: ${check.reason}`)
    // No account key: the signer finds its key by the given origin, or by the key itself.
    return { escrow: { leaves: p.leaves, internalKey: p.internalKey, outputScript: p.outputScript }, key: (role: Gen2Role, branch: number) => hexToBytes(OWN_PAIR[role](p.derivedKeys)[branch === 0 ? 0 : 1]), fingerprint: (_role: Gen2Role) => new Uint8Array(4) }
  }
  const escrow = gen2EscrowFromPolicy(policy as Gen2Policy, network)
  const accounts = (policy as Gen2Policy).keys.slice(0, 5).map((x) => HDKey.fromExtendedKey(x, versions(netOf(network))))
  const at = (role: Gen2Role) => accounts[ROLES.indexOf(role)]
  return { escrow, key: (role: Gen2Role, branch: number) => at(role).deriveChild(branch).deriveChild(0).publicKey!.subarray(1), fingerprint: (role: Gen2Role) => u32(at(role).fingerprint) }
}

function build(policy: Gen2SpendPolicy, network: Gen2Net, req: Gen2SpendRequest) {
  const n = netOf(network)
  const net = btcNet(n)
  const view = viewOf(policy, network)
  const escrow = view.escrow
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
  psbt.addInput({
    hash: req.funded.txid, index: req.funded.vout, sequence: SEQUENCE,
    witnessUtxo: { script: outputScript, value: req.funded.amountSats },
    tapInternalKey: internal,
    tapMerkleRoot: redeemed.hash!,
    tapLeafScript: [{ leafVersion: 0xc0, script: leaf.script, controlBlock }],
    tapBip32Derivation: leaf.keys.map(([role, branch]) => {
      const o = req.origins?.[role]
      const fingerprint = o ? hexToBytes(o.fingerprint) : view.fingerprint(role)
      const base = o ? o.path.replace(/\/$/, '') : 'm'
      if (fingerprint.length !== 4 || !/^m(\/\d+['h]?)*$/.test(base)) throw new Error(`gen2 spend: bad origin for ${role}`)
      return { masterFingerprint: fingerprint, path: `${base}/${branch}/0`, pubkey: view.key(role, branch), leafHashes: [leafHash] }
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
  return { psbt, escrow, leaf, leafHash, fee, vsize, view }
}

/** Pilot limits of a Gen-2 spend's miner fee: the smaller of 25 sat/vB and 5% of the escrow amount. */
export const GEN2_MAX_FEE_RATE_SAT_PER_VB = 25
export const GEN2_MAX_FEE_PROPORTION_BPS = 500
/** The highest dust limit of a destination a spend may pay (P2PKH): the floor keeps every accepted destination above it. */
export const GEN2_MAX_DUST_SATS = 546n

/** Why a spend's fee is refused; `details` carries the figures the refusal was computed from. */
export type Gen2FeeRefusalCode = 'GEN2_FEE_ESTIMATE_UNAVAILABLE' | 'GEN2_FEE_RATE_ABOVE_CAP' | 'GEN2_FEE_TOO_HIGH_FOR_AMOUNT' | 'GEN2_OUTPUT_BELOW_DUST'
export interface Gen2FeeFigures {
  feeRateSatPerVb: number
  maxFeeRateSatPerVb: number
  maxFeeProportionBps?: number
  amountSats?: string
  estimatedFeeSats?: string
  vsize?: number
  /** The highest fee rate at which this amount still pays the path; null with neverFits when none at or above 1 sat/vB does. */
  breakEvenFeeRateSatPerVb?: number | null
  neverFits?: boolean
}
export class Gen2FeeRefusal extends Error {
  constructor(public readonly code: Gen2FeeRefusalCode, message: string, public readonly details: Gen2FeeFigures) {
    super(message)
    this.name = 'Gen2FeeRefusal'
  }
}

const RATE_SCALE = 100_000_000n // a fee rate is read to 8 decimals, then all fee arithmetic is in integers

/** A fee rate in units of 1e-8 sat/vB, from its 8-decimal rendering (2.01 → 201000000), so no float enters the fee. */
function scaledRate(feeRateSatPerVb: number): bigint {
  const [i, f = ''] = feeRateSatPerVb.toFixed(8).split('.')
  return BigInt(i) * RATE_SCALE + BigInt(f.padEnd(8, '0'))
}

/** ceil(rate × (10000 + marginBps) / 10000 × vsize) in whole sats: the one fee rule of the plan and of the floor. */
export function gen2FeeSats(feeRateSatPerVb: number, vsize: number, marginBps = 0): bigint {
  const num = scaledRate(feeRateSatPerVb) * BigInt(10_000 + marginBps) * BigInt(vsize)
  const den = RATE_SCALE * 10_000n
  return (num + den - 1n) / den
}

/**
 * The highest rate (8 decimals, rounded down) whose fee on `vsize` still fits `amountSats` under the share cap and
 * leaves `dustSats`; null when that rate is below 1 sat/vB (the relay minimum): the amount never fits then.
 */
export function gen2BreakEvenFeeRate(amountSats: bigint, vsize: number, dustSats: bigint, maxFeeProportionBps = GEN2_MAX_FEE_PROPORTION_BPS): number | null {
  const byShare = (amountSats * BigInt(maxFeeProportionBps)) / 10_000n
  const maxFee = byShare < amountSats - dustSats ? byShare : amountSats - dustSats
  if (maxFee <= 0n) return null
  const scaled = (maxFee * RATE_SCALE) / BigInt(vsize)
  if (scaled < RATE_SCALE) return null
  return Number(`${scaled / RATE_SCALE}.${(scaled % RATE_SCALE).toString().padStart(8, '0')}`)
}

function feeRateRefusal(feeRateSatPerVb: number, maxFeeRateSatPerVb: number, maxFeeProportionBps?: number): Gen2FeeRefusal | null {
  if (!Number.isFinite(feeRateSatPerVb) || feeRateSatPerVb <= 0) return new Gen2FeeRefusal('GEN2_FEE_ESTIMATE_UNAVAILABLE', 'gen2 spend: no usable fee estimate', { feeRateSatPerVb, maxFeeRateSatPerVb })
  if (feeRateSatPerVb > maxFeeRateSatPerVb) return new Gen2FeeRefusal('GEN2_FEE_RATE_ABOVE_CAP', `gen2 spend: the estimated fee rate ${feeRateSatPerVb} sat/vB is above the cap of ${maxFeeRateSatPerVb} sat/vB`, { feeRateSatPerVb, maxFeeRateSatPerVb, ...(maxFeeProportionBps !== undefined ? { maxFeeProportionBps } : {}) })
  return null
}

/**
 * The miner fee for a one-output spend to `address` at the network's estimated rate: ceil(rate × the finalized size
 * bound of the path's leaf). The receiver pays it (output = amount − fee). Refuses a rate that is not finite and
 * positive or is above the cap, and a fee above the share cap or leaving an output below dust: nothing is proposed,
 * the caller waits and estimates again. The cap is never raised here. Refusals are Gen2FeeRefusal, with their figures.
 */
export function gen2SpendFee(policy: Gen2SpendPolicy, network: Gen2Net, req: Omit<Gen2SpendRequest, 'outputs'> & { address: string; feeRateSatPerVb: number }): bigint {
  const rateRefused = feeRateRefusal(req.feeRateSatPerVb, req.maxFeeRateSatPerVb, req.maxFeeProportionBps)
  if (rateRefused) throw rateRefused
  const { feeRateSatPerVb, address, ...rest } = req
  const probe = build(policy, network, { ...rest, maxFeeProportionBps: undefined, outputs: [{ address, valueSats: req.funded.amountSats - 1n }] })
  const fee = gen2FeeSats(feeRateSatPerVb, probe.vsize)
  const amount = req.funded.amountSats
  const dust = dustOf(bitcoin.address.toOutputScript(address, btcNet(netOf(network))))
  const bps = req.maxFeeProportionBps
  const figures = (): Gen2FeeFigures => {
    const breakEven = gen2BreakEvenFeeRate(amount, probe.vsize, dust, bps ?? 10_000)
    const capped = breakEven === null ? null : Math.min(breakEven, req.maxFeeRateSatPerVb)
    return { feeRateSatPerVb, maxFeeRateSatPerVb: req.maxFeeRateSatPerVb, maxFeeProportionBps: bps, amountSats: amount.toString(), estimatedFeeSats: fee.toString(), vsize: probe.vsize, breakEvenFeeRateSatPerVb: capped, neverFits: capped === null }
  }
  if (bps !== undefined && fee * 10_000n > amount * BigInt(bps)) throw new Gen2FeeRefusal('GEN2_FEE_TOO_HIGH_FOR_AMOUNT', `gen2 spend: miner fee ${fee} is above ${bps / 100}% of the escrow amount`, figures())
  if (fee >= amount) throw new Gen2FeeRefusal('GEN2_FEE_TOO_HIGH_FOR_AMOUNT', 'gen2 spend: outputs exceed the escrow amount', figures())
  if (amount - fee < dust) throw new Gen2FeeRefusal('GEN2_OUTPUT_BELOW_DUST', 'gen2 spend: output below dust', figures())
  build(policy, network, { ...rest, outputs: [{ address, valueSats: amount - fee }] }) // the same caps, checked again on the real output
  return fee
}

const SPEND_PATHS: Gen2SpendPath[] = ['BILATERAL', 'BUYER_WITH_QUORUM', 'SELLER_WITH_QUORUM']
/** Template leaf lengths: two x-only keys in multi_a (70), and one party key plus a 2-of-3 multi_a (138). */
const LEAF_LENGTH: Record<Gen2SpendPath, number> = { BILATERAL: 70, BUYER_WITH_QUORUM: 138, SELLER_WITH_QUORUM: 138 }

/**
 * The finalized size bound of a spend on `path` before any policy exists: the plan's own estimator on the template's
 * leaf, paying the largest accepted output script (34 bytes, P2WSH/P2TR), plus `extraOutputs` more such outputs (a
 * future fee collection output; 0 today). No escrow's spend with that many outputs is larger.
 */
export function gen2PathVsizeBound(path: Gen2SpendPath, extraOutputs = 0): number {
  const tx = new bitcoin.Transaction()
  tx.version = 2
  tx.addInput(new Uint8Array(32), 0, SEQUENCE)
  for (let i = 0; i <= extraOutputs; i++) tx.addOutput(new Uint8Array(34), 1n)
  return estimatedVsize(tx, { script: new Uint8Array(LEAF_LENGTH[path]), depth: path === 'BILATERAL' ? 1 : 2 }, path)
}

export interface Gen2MinimumAmount { minAmountSats: bigint; worstPath: Gen2SpendPath; perPath: Record<Gen2SpendPath, { vsize: number; feeSats: bigint; minAmountSats: bigint }> }

/**
 * The smallest escrow amount every spend path can pay at `feeRateSatPerVb` raised by `marginBps`: per path, the fee
 * (gen2FeeSats on gen2PathVsizeBound) must stay within the 5% share (fee × 10000 ≤ amount × 500, the plan's own
 * inequality) and leave GEN2_MAX_DUST_SATS. The worst path decides. The rate cap applies to the raw rate. Refusals are
 * Gen2FeeRefusal. `extraOutputs` counts outputs beyond the payee's (a future fee collection output, not active: 0),
 * each in the size bound and each needing at least GEN2_MAX_DUST_SATS.
 */
export function gen2MinimumAmountSats(feeRateSatPerVb: number, marginBps: number, extraOutputs = 0): Gen2MinimumAmount {
  if (!Number.isInteger(marginBps) || marginBps < 0) throw new Error('gen2 floor: the margin must be whole basis points, 0 or more')
  if (!Number.isInteger(extraOutputs) || extraOutputs < 0) throw new Error('gen2 floor: extra outputs must be a whole number, 0 or more')
  const refused = feeRateRefusal(feeRateSatPerVb, GEN2_MAX_FEE_RATE_SAT_PER_VB)
  if (refused) throw refused
  const perPath = {} as Gen2MinimumAmount['perPath']
  let worstPath: Gen2SpendPath = 'BILATERAL'
  for (const path of SPEND_PATHS) {
    const vsize = gen2PathVsizeBound(path, extraOutputs)
    const feeSats = gen2FeeSats(feeRateSatPerVb, vsize, marginBps)
    const byShare = (feeSats * 10_000n + BigInt(GEN2_MAX_FEE_PROPORTION_BPS) - 1n) / BigInt(GEN2_MAX_FEE_PROPORTION_BPS)
    const byDust = feeSats + GEN2_MAX_DUST_SATS * BigInt(1 + extraOutputs)
    perPath[path] = { vsize, feeSats, minAmountSats: byShare > byDust ? byShare : byDust }
    if (perPath[path].minAmountSats > perPath[worstPath].minAmountSats) worstPath = path
  }
  return { minAmountSats: perPath[worstPath].minAmountSats, worstPath, perPath }
}

export interface Gen2SpendSummary { grossSats: bigint; feeSats: bigint; netSats: bigint; address: string; feeRateSatPerVb: number }

/**
 * What a signer shows before confirming, computed from the PSBT itself: escrow amount (gross), miner fee, what the
 * receiver gets (net) and where. The PSBT must be the one rebuilt from the same decision, and its fee within the
 * pilot limits whatever the request says; anything else throws and nothing is signed.
 */
export function gen2SpendSummary(psbtBase64: string, policy: Gen2SpendPolicy, network: Gen2Net, req: Gen2SpendRequest): Gen2SpendSummary {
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
export function gen2PublicSpendSummary(psbtBase64: string, pub: Gen2PublicPolicy, network: Gen2Net, path: Gen2SpendPath, funded: Gen2Funded, committed?: { outputScript: string }): Gen2PublicSpendSummary {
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
export function gen2SpendPsbt(policy: Gen2SpendPolicy, network: Gen2Net, req: Gen2SpendRequest): string {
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
export function checkGen2SignedPsbt(signedBase64: string, policy: Gen2SpendPolicy, network: Gen2Net, req: Gen2SpendRequest): Gen2SignedCheck {
  try {
    const { psbt: expected, escrow, leaf, view } = build(policy, network, req)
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
        keys: l.keys.map(([role, branch]) => ({ role, key: bytesToHex(view.key(role, branch)) })),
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
export function finalizeGen2Psbt(signedBase64: string, policy: Gen2SpendPolicy, network: Gen2Net, req: Gen2SpendRequest): string {
  const check = checkGen2SignedPsbt(signedBase64, policy, network, req)
  if (!check.ok) throw new Error(`gen2 finalize: ${check.reason}`)
  if (!check.complete) throw new Error('gen2 finalize: not enough signatures for this leaf')
  const { leaf, view } = build(policy, network, req)
  const psbt = bitcoin.Psbt.fromBase64(check.psbt, { network: btcNet(netOf(network)) })
  const input = psbt.data.inputs[0]
  const sigOf = (role: Gen2Role, branch: number) => {
    const key = bytesToHex(view.key(role, branch))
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

export const GEN2_RECOVERY_FORMAT = 'sails-escrow-recovery'
/** Escrow ids a recovery file may carry (the reference signer derives the escrow's account from it). */
export const GEN2_ESCROW_ID = /^[A-Za-z0-9_-]{1,128}$/

export interface Gen2RecoveryContent {
  format: typeof GEN2_RECOVERY_FORMAT
  version: 2
  escrowId: string
  network: Net
  policy: Gen2Policy
  role: Gen2Role
  /** The escrow's address, to check by eye; opening compares its script, never its text, and checks the network apart. */
  address: string
  funded: { txid: string; vout: number; amountSats: string }
  outputScript: string
}

/** Canonical JSON: keys sorted at every level, no whitespace, UTF-8. */
export function canonicalJson(v: unknown): string {
  if (Array.isArray(v)) return `[${v.map(canonicalJson).join(',')}]`
  if (v && typeof v === 'object') return `{${Object.keys(v as object).sort().map((k) => `${JSON.stringify(k)}:${canonicalJson((v as Record<string, unknown>)[k])}`).join(',')}}`
  return JSON.stringify(v)
}

const digestOf = (content: object) => bytesToHex(sha256(new TextEncoder().encode(canonicalJson(content))))

/** Writes the recovery file text (canonical JSON with its digest). Throws on a policy the checks refuse. */
export function gen2RecoveryFile(policy: Gen2Policy, network: Gen2Net, role: Gen2Role, funded: Gen2Funded, escrowId: string): string {
  const escrow = gen2EscrowFromPolicy(policy, network)
  if (!ROLES.includes(role)) throw new Error('gen2 recovery: unknown role')
  if (!GEN2_ESCROW_ID.test(String(escrowId))) throw new Error('gen2 recovery: bad escrow id')
  const content: Gen2RecoveryContent = {
    format: GEN2_RECOVERY_FORMAT, version: 2, escrowId, network: netOf(network), policy: { template: policy.template, keys: [...policy.keys] }, role,
    address: escrow.address, funded: { txid: funded.txid, vout: funded.vout, amountSats: funded.amountSats.toString() }, outputScript: escrow.outputScript,
  }
  return canonicalJson({ ...content, digest: digestOf(content) }) + '\n'
}

export interface Gen2RecoveryEnv {
  network: Gen2Net
  /** The person's own per-escrow account xpub (from the restored wallet), checked at the file's role. */
  ownXpub: string
  /** Reads the funded output from the person's own node or explorer; null when it does not exist. */
  readOutput: (txid: string, vout: number) => Promise<{ scriptHex: string; valueSats: bigint; spent: boolean } | null>
}

export type Gen2RecoveryOpen =
  | { ok: true; escrowId: string; policy: Gen2Policy; escrow: Gen2Escrow; role: Gen2Role; funded: Gen2Funded }
  | { ok: false; reason: string }

/**
 * Opens a recovery file (version 2 only; a version 1 file is refused, never read as 2). In order, nothing shown before
 * all pass: format and version; digest (it detects a change, it replaces none of the checks below); network, on its own;
 * the policy checks with the person's own key at the file's role; the rebuilt output script, and the file's address
 * decoded under that network paying exactly that script (two addresses with one script do not prove the network,
 * hence the separate network check); the funded output, read
 * from the person's own source, exists with that script and amount and is unspent (a file of another escrow fails
 * here, whatever its digest). Never throws.
 */
export async function openGen2RecoveryFile(text: string, env: Gen2RecoveryEnv): Promise<Gen2RecoveryOpen> {
  try {
    let parsed: Record<string, unknown>
    try { parsed = JSON.parse(String(text)) } catch { return { ok: false, reason: 'this is not an escrow recovery file' } }
    if (!parsed || parsed.format !== GEN2_RECOVERY_FORMAT) return { ok: false, reason: 'this is not an escrow recovery file' }
    if (parsed.version !== 2) return { ok: false, reason: 'this recovery file version is not supported' }
    const { digest, ...content } = parsed
    if (typeof digest !== 'string' || digest !== digestOf(content)) return { ok: false, reason: 'the file is corrupted' }
    const c = content as unknown as Gen2RecoveryContent
    if (c.network !== netOf(env.network)) return { ok: false, reason: `the file is for ${c.network}, not ${netOf(env.network)}` }
    if (!ROLES.includes(c.role)) return { ok: false, reason: 'unknown role in the file' }
    if (!GEN2_ESCROW_ID.test(String(c.escrowId))) return { ok: false, reason: 'bad escrow id in the file' }
    const check = verifyGen2Policy(c.policy, env.network, { role: c.role, xpub: env.ownXpub })
    if (!check.ok) return { ok: false, reason: check.reason }
    const escrow = gen2EscrowFromPolicy(c.policy, env.network)
    if (escrow.outputScript !== c.outputScript) return { ok: false, reason: 'the file does not match its own escrow output' }
    if (!deviceAddressMatchesGen2Escrow(String(c.address), escrow, env.network)) return { ok: false, reason: 'the address in the file does not match the policy' }
    const funded: Gen2Funded = { txid: c.funded.txid, vout: c.funded.vout, amountSats: BigInt(c.funded.amountSats) }
    const out = await env.readOutput(funded.txid, funded.vout)
    if (!out) return { ok: false, reason: 'the escrow output was not found' }
    if (out.scriptHex !== escrow.outputScript || out.valueSats !== funded.amountSats) return { ok: false, reason: 'the file is for another escrow' }
    if (out.spent) return { ok: false, reason: 'this escrow was already spent' }
    return { ok: true, escrowId: c.escrowId, policy: c.policy, escrow, role: c.role, funded }
  } catch (e) {
    return { ok: false, reason: String((e as Error).message).replace(/^gen2 (policy|recovery): /, '') }
  }
}

// ---------------------------------------------------------------------------------------------------------------
// Recovery file version 3: for a version-2 public policy (no account xpub). It carries the public policy whole (its
// ten concrete keys, @5, leaves and descriptor) and nothing secret; opening it needs no xpub from anyone: the person's
// own two keys at the file's role come from their own wallet.

export interface Gen2RecoveryContentV3 {
  format: typeof GEN2_RECOVERY_FORMAT
  version: 3
  escrowId: string
  network: Net
  publicPolicy: Gen2PublicPolicy
  role: Gen2Role
  address: string
  funded: { txid: string; vout: number; amountSats: string }
  outputScript: string
}

/** Writes a version-3 recovery file for a version-2 public policy. Throws on a policy the checks refuse. */
export function gen2RecoveryFileV3(p: Gen2PublicPolicy, network: Gen2Net, role: Gen2Role, funded: Gen2Funded, escrowId: string): string {
  if (!String(p?.policyVersion).startsWith(GEN2_PUBLIC_POLICY_V2)) throw new Error('gen2 recovery: a version-3 file is for a version-2 policy')
  const check = verifyGen2PublicPolicy(p, network)
  if (!check.ok) throw new Error(`gen2 recovery: ${check.reason}`)
  if (!ROLES.includes(role)) throw new Error('gen2 recovery: unknown role')
  if (!GEN2_ESCROW_ID.test(String(escrowId))) throw new Error('gen2 recovery: bad escrow id')
  const content: Gen2RecoveryContentV3 = {
    format: GEN2_RECOVERY_FORMAT, version: 3, escrowId, network: netOf(network), publicPolicy: JSON.parse(JSON.stringify(p)), role,
    address: p.address, funded: { txid: funded.txid, vout: funded.vout, amountSats: funded.amountSats.toString() }, outputScript: p.outputScript,
  }
  return canonicalJson({ ...content, digest: digestOf(content) }) + '\n'
}

export interface Gen2RecoveryEnvV3 {
  network: Gen2Net
  /** The person's own two x-only keys at the file's role ([/0/0, /2/0]), from their own wallet. */
  ownKeys: [string, string]
  readOutput: Gen2RecoveryEnv['readOutput']
}

export type Gen2RecoveryOpenV3 =
  | { ok: true; escrowId: string; publicPolicy: Gen2PublicPolicy; role: Gen2Role; funded: Gen2Funded }
  | { ok: false; reason: string }

/**
 * Opens a version-3 recovery file, with the same order of checks as version 2: format and version (any other version
 * refused), digest, network on its own, the version-2 public policy rebuilt from its keys, the person's own two keys at
 * the file's role, the address paying exactly the policy's script under that network, and the funded output from the
 * person's own source (exists, same script and amount, unspent). Never throws.
 */
export async function openGen2RecoveryFileV3(text: string, env: Gen2RecoveryEnvV3): Promise<Gen2RecoveryOpenV3> {
  try {
    let parsed: Record<string, unknown>
    try { parsed = JSON.parse(String(text)) } catch { return { ok: false, reason: 'this is not an escrow recovery file' } }
    if (!parsed || parsed.format !== GEN2_RECOVERY_FORMAT) return { ok: false, reason: 'this is not an escrow recovery file' }
    if (parsed.version !== 3) return { ok: false, reason: 'this recovery file version is not supported' }
    const { digest, ...content } = parsed
    if (typeof digest !== 'string' || digest !== digestOf(content)) return { ok: false, reason: 'the file is corrupted' }
    const c = content as unknown as Gen2RecoveryContentV3
    if (c.network !== netOf(env.network)) return { ok: false, reason: `the file is for ${c.network}, not ${netOf(env.network)}` }
    if (!ROLES.includes(c.role)) return { ok: false, reason: 'unknown role in the file' }
    if (!GEN2_ESCROW_ID.test(String(c.escrowId))) return { ok: false, reason: 'bad escrow id in the file' }
    const p = c.publicPolicy
    if (!String(p?.policyVersion).startsWith(GEN2_PUBLIC_POLICY_V2)) return { ok: false, reason: 'this recovery file version is not supported' }
    const check = verifyGen2PublicPolicy(p, env.network)
    if (!check.ok) return { ok: false, reason: check.reason }
    const at = OWN_PAIR[c.role](p.derivedKeys)
    if (at[0] !== String(env.ownKeys?.[0]).toLowerCase() || at[1] !== String(env.ownKeys?.[1]).toLowerCase()) return { ok: false, reason: 'your key is not at your role in this policy' }
    if (p.outputScript !== c.outputScript) return { ok: false, reason: 'the file does not match its own escrow output' }
    if (!deviceAddressMatchesGen2Escrow(String(c.address), p, env.network)) return { ok: false, reason: 'the address in the file does not match the policy' }
    const funded: Gen2Funded = { txid: c.funded.txid, vout: c.funded.vout, amountSats: BigInt(c.funded.amountSats) }
    const out = await env.readOutput(funded.txid, funded.vout)
    if (!out) return { ok: false, reason: 'the escrow output was not found' }
    if (out.scriptHex !== p.outputScript || out.valueSats !== funded.amountSats) return { ok: false, reason: 'the file is for another escrow' }
    if (out.spent) return { ok: false, reason: 'this escrow was already spent' }
    return { ok: true, escrowId: c.escrowId, publicPolicy: p, role: c.role, funded }
  } catch (e) {
    return { ok: false, reason: String((e as Error).message).replace(/^gen2 (public policy|recovery): /, '') }
  }
}

const OWN_PAIR: Record<Gen2Role, (d: Gen2PublicPolicy['derivedKeys']) => [string, string]> = {
  BUYER: (d) => d.buyer, SELLER: (d) => d.seller, ARBITER_1: (d) => d.arbiters[0], ARBITER_2: (d) => d.arbiters[1], ARBITER_3: (d) => d.arbiters[2],
}

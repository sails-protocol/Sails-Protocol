/**
 * @satsails/p2p-trading-sdk — core of the Gen-2 reference signer (regtest candidate, internal; not a live rail).
 *
 * What a person's own signer does for a Gen-2 escrow, with no Sails service involved: derive the per-escrow account
 * from its seed, register an escrow's policy in two steps, show what a decision pays and sign only the decision's
 * leaf, and open the escrow recovery file against a deposit transaction the person pastes. The page around it (its own
 * origin, separate from the Market and from the identity signer) only renders and relays; every check is here.
 *
 * - Account per escrow, hardened, recoverable from the seed and the recovery file alone:
 *   m/48'/coin'/acct'/3', acct' = 31 bits of sha256(tag, network, role, escrowId). A collision is refused.
 * - A registered policy is never replaced: another policy for the same escrow is refused.
 * - The fee-rate cap is the signer's own setting; a decision cannot raise it.
 * - Signs only the decision's leaf, only with the key of that leaf, 64-byte SIGHASH_DEFAULT.
 * - An arbiter operator signs one decision per escrow output: the same transaction again, never another one.
 *
 * Every write to an escrow's record goes through the store's update(): a read-modify-write that the store makes atomic
 * for EVERY user of the same storage (calls in one page, other tabs or workers on the same origin, other processes on
 * the same file). The rules above hold exactly as far as that guarantee does: a store that cannot give it must not be
 * built. A second device, another browser, or a restore into empty storage is another store; it does not see this one's
 * decisions.
 */
import * as bitcoin from 'bitcoinjs-lib'
import * as ecc from '@bitcoinerlab/secp256k1'
import { HDKey } from '@scure/bip32'
import { sha256 } from '@noble/hashes/sha2.js'
import { bytesToHex, hexToBytes } from '../encoding'
import { GEN2_PUBLIC_POLICY_V2, gen2BtcNetwork, gen2EscrowFromPolicy, gen2KeyVersions, gen2NetOf, type Gen2Net, gen2KeyProofRequest, gen2KeyProofSighash, gen2TapleafHash, verifyGen2Policy, verifyGen2PublicPolicy, type Gen2Escrow, type Gen2Policy, type Gen2PublicPolicy, type Gen2Role } from './gen2-escrow'
import { GEN2_ESCROW_ID, checkGen2SignedPsbt, finalizeGen2Psbt, gen2RecoveryFile, gen2RecoveryFileV3, gen2SpendPsbt, openGen2RecoveryFile, openGen2RecoveryFileV3, type Gen2Funded, type Gen2SpendPath, type Gen2SpendPolicy } from './gen2-spend'
import { checkEscrowSigningRequest, escrowSigningRequestDigest, type EscrowSigningRequest, type EscrowSigningResponse } from './escrow-signing'
import {
  gen2DepositOutpoint, gen2SpendRequestSummary, registerBitcoinEscrowChain,
  type Gen2DepositRecordAnswerV1, type Gen2DepositRecordPayloadV1, type Gen2KeyProofPayloadV2, type Gen2KeyRoundAnswerV3, type Gen2KeyRoundPayloadV3,
  type Gen2PolicyConfirmationAnswerV1, type Gen2PolicyConfirmationPayloadV1, type Gen2ProofPayloadV1, type Gen2SignedPayloadV1, type Gen2SpendPayloadV1,
} from './gen2-escrow-verifier'

bitcoin.initEccLib(ecc)

type Net = ReturnType<typeof gen2NetOf>
const netOf = gen2NetOf
const btcNet = gen2BtcNetwork
const versions = gen2KeyVersions
const ROLES: Gen2Role[] = ['BUYER', 'SELLER', 'ARBITER_1', 'ARBITER_2', 'ARBITER_3']
const ESCROW_ID = GEN2_ESCROW_ID
const utf8 = (s: string) => new TextEncoder().encode(s)

export const GEN2_ACCOUNT_TAG = 'sails-gen2-account'

/** 31-bit hardened account index for (network, role, escrow). Fields are length-prefixed so no two inputs collide by concatenation. */
export function gen2AccountIndex(network: Gen2Net, role: Gen2Role, escrowId: string): number {
  if (!ROLES.includes(role)) throw new Error('gen2 signer: unknown role')
  if (!ESCROW_ID.test(String(escrowId))) throw new Error('gen2 signer: bad escrow id')
  const parts = [GEN2_ACCOUNT_TAG, netOf(network), role, escrowId].map(utf8)
  const h = sha256(Uint8Array.from(parts.flatMap((p) => [p.length, ...p])))
  return ((h[0] << 24) | (h[1] << 16) | (h[2] << 8) | h[3]) & 0x7fffffff
}

/** m/48'/coin'/acct'/3' (the per-escrow account shape the hardware-signer rehearsal registered). */
export function gen2AccountPath(network: Gen2Net, role: Gen2Role, escrowId: string): string {
  return `m/48'/${netOf(network) === 'mainnet' ? 0 : 1}'/${gen2AccountIndex(network, role, escrowId)}'/3'`
}

export interface Gen2Registration {
  escrowId: string
  network: Net
  role: Gen2Role
  accountPath: string
  /** The account-xpub policy (version 1), or the version-2 public policy (ten leaf keys, no account xpub). */
  policy: Gen2SpendPolicy
  address: string
  outputScript: string
  /** The escrow's deposit, once recorded or restored (amount as a decimal string, so the record stays JSON). */
  funded?: { txid: string; vout: number; amountSats: string }
  /** Arbiter roles only: the one decision signed per escrow output, `txid:vout` -> `path:unsigned transaction id`. */
  decided?: Record<string, string>
}

/** The signer's own storage of registered escrows (encrypted at rest by the page). */
export interface Gen2RegistryStore {
  get(escrowId: string): Promise<Gen2Registration | undefined>
  list(): Promise<Gen2Registration[]>
  /**
   * The only write: `f` receives the escrow's record as stored at this moment and returns the record to store; if `f`
   * throws, nothing is stored. Atomic for every user of the same storage (no other write to this escrow's record can
   * land between the read `f` sees and the write), and resolved only once the write is stored. `f` is synchronous.
   */
  update(escrowId: string, f: (current: Gen2Registration | undefined) => Gen2Registration): Promise<Gen2Registration>
}

export interface Gen2Decision {
  escrowId: string
  path: Gen2SpendPath
  funded: Gen2Funded
  outputs: { address: string; valueSats: bigint }[]
}

/** What the screen shows before the person confirms; every value computed here, none taken from the Market. */
export interface Gen2Review {
  escrowId: string
  network: Net
  role: Gen2Role
  path: Gen2SpendPath
  /** How the funds leave: the parties together, or a party with 2 of the 3 operators. */
  leaf: 'parties' | 'buyer-with-quorum' | 'seller-with-quorum'
  inputSats: bigint
  outputs: { address: string; valueSats: bigint }[]
  feeSats: bigint
  maxFeeRateSatPerVb: number
  psbt: string
}

/** Which receive branch of the role's account signs each leaf; absent = the role is not in that leaf. */
const BRANCH: Record<Gen2Role, Partial<Record<Gen2SpendPath, number>>> = {
  BUYER: { BILATERAL: 0, BUYER_WITH_QUORUM: 2 },
  SELLER: { BILATERAL: 0, SELLER_WITH_QUORUM: 2 },
  ARBITER_1: { BUYER_WITH_QUORUM: 0, SELLER_WITH_QUORUM: 2 },
  ARBITER_2: { BUYER_WITH_QUORUM: 0, SELLER_WITH_QUORUM: 2 },
  ARBITER_3: { BUYER_WITH_QUORUM: 0, SELLER_WITH_QUORUM: 2 },
}
const LEAF_OF = { BILATERAL: 'buyerSeller', BUYER_WITH_QUORUM: 'buyerQuorum', SELLER_WITH_QUORUM: 'sellerQuorum' } as const
const SHOWN = { BILATERAL: 'parties', BUYER_WITH_QUORUM: 'buyer-with-quorum', SELLER_WITH_QUORUM: 'seller-with-quorum' } as const

/** The escrow's leaves, output and address under either policy version. */
type EscrowView = Pick<Gen2Escrow, 'leaves' | 'outputScript' | 'address'>
const isV2 = (p: Gen2SpendPolicy): p is Gen2PublicPolicy => typeof (p as Gen2PublicPolicy).policyVersion === 'string'
const viewOf = (p: Gen2SpendPolicy, network: Net): EscrowView => (isV2(p) ? { leaves: p.leaves, outputScript: p.outputScript, address: p.address } : gen2EscrowFromPolicy(p, network))

/** What a signer's recovery open returns, for either file version. */
export type Gen2SignerRecoveryOpen =
  | { ok: true; escrowId: string; policy: Gen2SpendPolicy; escrow: EscrowView; role: Gen2Role; funded: Gen2Funded }
  | { ok: false; reason: string }

/** The decision an operator records per output: path and unsigned txid (the same tx via another leaf is another decision). */
const decisionKey = (path: Gen2SpendPath, psbt: string, network: Net) =>
  `${path}:${bitcoin.Transaction.fromBuffer(bitcoin.Psbt.fromBase64(psbt, { network: btcNet(network) }).data.getTransaction()).getId()}`

export class Gen2Signer {
  private readonly master: HDKey

  /** `seed`: 64 bytes from a BIP-39 phrase, or 32 bytes from the encrypted backup file. */
  constructor(seed: Uint8Array, private readonly store: Gen2RegistryStore, private readonly settings: { maxFeeRateSatPerVb: number }) {
    if (!(seed instanceof Uint8Array) || seed.length < 16 || seed.length > 64) throw new Error('gen2 signer: bad seed')
    if (!Number.isFinite(settings.maxFeeRateSatPerVb) || settings.maxFeeRateSatPerVb <= 0) throw new Error('gen2 signer: a finite, positive fee-rate cap is required')
    if (typeof (store as Partial<Gen2RegistryStore> | null)?.update !== 'function') throw new Error('gen2 signer: the registry store must provide an atomic update()')
    this.master = HDKey.fromMasterSeed(seed)
  }

  /** Registers `fresh` unless the escrow already has a record: the same policy again returns it, another is refused. */
  private async registerOnce(escrowId: string, network: Gen2Net, role: Gen2Role, fresh: Gen2Registration): Promise<Gen2Registration> {
    if ((await this.store.list()).some((r) => r.escrowId !== escrowId && r.accountPath === fresh.accountPath && r.network === netOf(network))) throw new Error('gen2 signer: account collision with another escrow')
    return this.store.update(escrowId, (current) => {
      if (!current) return fresh
      if (current.outputScript === fresh.outputScript && current.role === role && current.network === netOf(network)) return current
      throw new Error('gen2 signer: another policy is already registered for this escrow; it is never replaced')
    })
  }

  /** Hex fingerprint of the master key: shown after a backup restore test to confirm it is the same seed. */
  get fingerprint(): string {
    return this.master.fingerprint.toString(16).padStart(8, '0')
  }

  private account(network: Gen2Net, role: Gen2Role, escrowId: string): HDKey {
    const n = netOf(network)
    const k = this.master.derive(gen2AccountPath(network, role, escrowId))
    return new HDKey({ privateKey: k.privateKey!, chainCode: k.chainCode!, versions: versions(n) })
  }

  /** Step (a): only the per-escrow account xpub. Refuses an escrow already registered and an account collision. */
  async accountXpub(escrowId: string, network: Gen2Net, role: Gen2Role): Promise<string> {
    const path = gen2AccountPath(network, role, escrowId)
    if (await this.store.get(escrowId)) throw new Error('gen2 signer: this escrow is already registered')
    const clash = (await this.store.list()).find((r) => r.accountPath === path && r.network === netOf(network))
    if (clash) throw new Error('gen2 signer: account collision with another escrow; this escrow cannot use this signer')
    return this.account(network, role, escrowId).publicExtendedKey
  }

  /**
   * Version 2, step (a): this role's two leaf keys for the escrow ([slot 0, slot 2], x-only), with no account xpub. Same
   * refusals as accountXpub(). Each key is then proved on its own with a key registration request.
   */
  async leafKeys(escrowId: string, network: Gen2Net, role: Gen2Role): Promise<[string, string]> {
    await this.accountXpub(escrowId, network, role)
    const a = this.account(network, role, escrowId)
    return [0, 2].map((b) => bytesToHex(a.deriveChild(b).deriveChild(0).publicKey!.subarray(1))) as [string, string]
  }

  /**
   * Version 2, step (b): the public policy the node built from the ten keys, checked on its own with this signer's own
   * keys at its role (the account key never leaves this signer), then registered as register() does.
   */
  async registerPublic(escrowId: string, network: Gen2Net, role: Gen2Role, policy: Gen2PublicPolicy): Promise<Gen2Registration> {
    if (!String(policy?.policyVersion).startsWith(GEN2_PUBLIC_POLICY_V2)) throw new Error('gen2 signer: this policy is not built from leaf keys')
    const check = verifyGen2PublicPolicy(policy, network, { role, xpub: this.account(network, role, escrowId).publicExtendedKey })
    if (!check.ok) throw new Error(`gen2 signer: ${check.reason}`)
    const path = gen2AccountPath(network, role, escrowId)
    return this.registerOnce(escrowId, network, role, { escrowId, network: netOf(network), role, accountPath: path, policy: JSON.parse(JSON.stringify(policy)), address: policy.address, outputScript: policy.outputScript })
  }

  /**
   * Step (b): the full policy, checked on its own with this signer's xpub at its role (exact template, internal key),
   * rebuilt to its address. Registering the same policy again is a no-op; a different one for the same escrow is refused.
   */
  async register(escrowId: string, network: Gen2Net, role: Gen2Role, policy: Gen2Policy): Promise<Gen2Registration> {
    const own = this.account(network, role, escrowId).publicExtendedKey
    const check = verifyGen2Policy(policy, network, { role, xpub: own })
    if (!check.ok) throw new Error(`gen2 signer: ${check.reason}`)
    const escrow = gen2EscrowFromPolicy(policy, network)
    const path = gen2AccountPath(network, role, escrowId)
    return this.registerOnce(escrowId, network, role, { escrowId, network: netOf(network), role, accountPath: path, policy: { template: policy.template, keys: [...policy.keys] }, address: escrow.address, outputScript: escrow.outputScript })
  }

  private async registered(escrowId: string): Promise<{ r: Gen2Registration; escrow: EscrowView }> {
    const r = await this.store.get(escrowId)
    if (!r) throw new Error('gen2 signer: this escrow is not registered here')
    return { r, escrow: viewOf(r.policy, r.network) }
  }

  /**
   * What the screen shows: the PSBT rebuilt from the registered policy and the decision under this signer's own fee cap
   * (a decision cannot raise it), with the amounts it pays. If the decision lies about the funded amount, the signature
   * commits to that amount and is invalid on chain: nothing can be spent on a wrong amount.
   */
  async review(d: Gen2Decision): Promise<Gen2Review> {
    const { r } = await this.registered(d.escrowId)
    if (BRANCH[r.role][d.path] === undefined) throw new Error('gen2 signer: your role does not sign this way out')
    const psbt = gen2SpendPsbt(r.policy, r.network, { funded: d.funded, path: d.path, outputs: d.outputs, maxFeeRateSatPerVb: this.settings.maxFeeRateSatPerVb })
    // An operator is told before confirming, not after, that another decision for this output was already signed.
    if (r.role.startsWith('ARBITER')) {
      const done = r.decided?.[`${d.funded.txid}:${d.funded.vout}`]
      if (done && done !== decisionKey(d.path, psbt, r.network)) throw new Error('gen2 signer: another decision was already signed for this escrow output')
    }
    const total = d.outputs.reduce((s, o) => s + o.valueSats, 0n)
    return {
      escrowId: r.escrowId, network: r.network, role: r.role, path: d.path, leaf: SHOWN[d.path], inputSats: d.funded.amountSats,
      outputs: d.outputs.map((o) => ({ address: o.address, valueSats: o.valueSats })), feeSats: d.funded.amountSats - total,
      maxFeeRateSatPerVb: this.settings.maxFeeRateSatPerVb, psbt,
    }
  }

  /**
   * Signs the reviewed decision: only the decision's leaf, only with this role's key in that leaf. Returns the PSBT.
   * An arbiter operator records the decision for the output before signing; a different transaction for the same output
   * is refused, so a quorum cannot sign both a release and a refund of one deposit.
   */
  async sign(d: Gen2Decision): Promise<string> {
    const review = await this.review(d)
    const { r, escrow } = await this.registered(d.escrowId)
    const branch = BRANCH[r.role][d.path]!
    const key = this.account(r.network, r.role, r.escrowId).deriveChild(branch).deriveChild(0)
    const psbt = bitcoin.Psbt.fromBase64(review.psbt, { network: btcNet(r.network) })
    if (r.role.startsWith('ARBITER')) {
      const outpoint = `${d.funded.txid}:${d.funded.vout}`
      const txid = decisionKey(d.path, review.psbt, r.network)
      // Claimed in the store before any signature exists: of two conflicting decisions, only the first stored is signed.
      await this.store.update(r.escrowId, (current) => {
        if (!current || current.outputScript !== r.outputScript) throw new Error('gen2 signer: this escrow is not registered here')
        const done = current.decided?.[outpoint]
        if (done && done !== txid) throw new Error('gen2 signer: another decision was already signed for this escrow output')
        return done ? current : { ...current, decided: { ...current.decided, [outpoint]: txid } }
      })
    }
    const leafHash = gen2TapleafHash(hexToBytes(escrow.leaves[LEAF_OF[d.path]]))
    const tx = bitcoin.Transaction.fromBuffer(psbt.data.getTransaction())
    const sighash = tx.hashForWitnessV1(0, [hexToBytes(escrow.outputScript)], [d.funded.amountSats], bitcoin.Transaction.SIGHASH_DEFAULT, leafHash)
    const signature = ecc.signSchnorr(sighash, key.privateKey!)
    psbt.updateInput(0, { tapScriptSig: [{ pubkey: key.publicKey!.subarray(1), leafHash, signature }] })
    return psbt.toBase64()
  }

  /**
   * Records the escrow's deposit from the funding transaction the person pastes and returns the escrow recovery file to
   * save. The transaction must pay the escrow's script exactly once; a different deposit already recorded is refused.
   */
  async recordDeposit(escrowId: string, depositTxHex: string): Promise<{ funded: Gen2Funded; recoveryFile: string }> {
    const { r, escrow } = await this.registered(escrowId)
    let tx: bitcoin.Transaction
    try { tx = bitcoin.Transaction.fromHex(String(depositTxHex).trim()) } catch { throw new Error('gen2 signer: this is not a transaction') }
    const outs = tx.outs.map((o, vout) => ({ vout, o })).filter(({ o }) => bytesToHex(o.script) === escrow.outputScript)
    if (outs.length !== 1) throw new Error(outs.length ? 'gen2 signer: the transaction pays this escrow more than once' : 'gen2 signer: the transaction does not pay this escrow')
    const funded: Gen2Funded = { txid: tx.getId(), vout: outs[0].vout, amountSats: BigInt(outs[0].o.value) }
    await this.store.update(escrowId, (current) => {
      if (!current || current.outputScript !== r.outputScript) throw new Error('gen2 signer: this escrow is not registered here')
      if (current.funded && (current.funded.txid !== funded.txid || current.funded.vout !== funded.vout)) throw new Error('gen2 signer: another deposit is already recorded for this escrow')
      return { ...current, funded: { txid: funded.txid, vout: funded.vout, amountSats: funded.amountSats.toString() } }
    })
    return { funded, recoveryFile: isV2(r.policy) ? gen2RecoveryFileV3(r.policy, r.network, r.role, funded, escrowId) : gen2RecoveryFile(r.policy, r.network, r.role, funded, escrowId) }
  }

  /** Restores an escrow from its recovery file and the pasted deposit transaction (the seed alone gives the keys). */
  async restore(text: string, depositTxHex: string, network: Gen2Net): Promise<Gen2Registration> {
    const open = await this.openRecovery(text, depositTxHex, network)
    if (!open.ok) throw new Error(`gen2 signer: ${open.reason}`)
    const fresh: Gen2Registration = {
      escrowId: open.escrowId, network: netOf(network), role: open.role, accountPath: gen2AccountPath(network, open.role, open.escrowId),
      policy: open.policy, address: open.escrow.address, outputScript: open.escrow.outputScript,
    }
    // An escrow already here keeps its record, operator decisions included; only the deposit is set from the file.
    return this.store.update(open.escrowId, (current) => {
      if (current && current.outputScript !== open.escrow.outputScript) throw new Error('gen2 signer: another policy is already registered for this escrow; it is never replaced')
      return { ...(current ?? fresh), funded: { txid: open.funded.txid, vout: open.funded.vout, amountSats: open.funded.amountSats.toString() } }
    })
  }

  /**
   * The decision a received PSBT stands for, read from its single input, its leaf and its outputs, and accepted only if
   * the PSBT rebuilt here from that decision (under this signer's fee cap) is the same transaction. Needs the deposit.
   */
  async decisionFromPsbt(psbtBase64: string, escrowId: string): Promise<Gen2Decision> {
    const { r, escrow } = await this.registered(escrowId)
    if (!r.funded) throw new Error('gen2 signer: record the deposit of this escrow first')
    let psbt: bitcoin.Psbt
    try { psbt = bitcoin.Psbt.fromBase64(String(psbtBase64).trim(), { network: btcNet(r.network) }) } catch { throw new Error('gen2 signer: this is not a PSBT') }
    const tx = bitcoin.Transaction.fromBuffer(psbt.data.getTransaction())
    const funded: Gen2Funded = { txid: r.funded.txid, vout: r.funded.vout, amountSats: BigInt(r.funded.amountSats) }
    const inp = tx.ins[0]
    if (tx.ins.length !== 1 || bytesToHex(Uint8Array.from(inp.hash).reverse()) !== funded.txid || inp.index !== funded.vout) throw new Error('gen2 signer: this PSBT does not spend the deposit of this escrow')
    const script = psbt.data.inputs[0].tapLeafScript?.length === 1 ? bytesToHex(psbt.data.inputs[0].tapLeafScript[0].script) : ''
    const path = (Object.keys(LEAF_OF) as Gen2SpendPath[]).find((p) => escrow.leaves[LEAF_OF[p]] === script)
    if (!path) throw new Error('gen2 signer: this PSBT does not name one way out of this escrow')
    const outputs = tx.outs.map((o) => ({ address: bitcoin.address.fromOutputScript(o.script, btcNet(r.network)), valueSats: BigInt(o.value) }))
    const d: Gen2Decision = { escrowId, path, funded, outputs }
    const rebuilt = bitcoin.Psbt.fromBase64(gen2SpendPsbt(r.policy, r.network, { funded, path, outputs, maxFeeRateSatPerVb: this.settings.maxFeeRateSatPerVb }), { network: btcNet(r.network) })
    if (bytesToHex(rebuilt.data.getTransaction()) !== bytesToHex(psbt.data.getTransaction())) throw new Error('gen2 signer: this PSBT is not the one its decision allows')
    return d
  }

  /**
   * Reads a spend signing request from the Market and returns what to show; nothing is signed here. Every check runs on
   * this side: the envelope and the Bitcoin payload (the public policy rebuilt field by field, the PSBT is exactly the
   * funded outpoint on the decided leaf, and the operation pays the party it names at the address that party signed),
   * then this signer's own key at its role in that policy, the escrow it registered (if any), and its own fee cap.
   * This version signs the cooperative release and refund (the parties' leaf) and, after a dispute decision, the favoured
   * party's part of the decided spend (its own quorum leaf; the operators sign it elsewhere). The check above ties each
   * operation to its payee (RELEASE pays the buyer, REFUND the seller) at the address that party signed for this deposit,
   * and to its way out. It verifies what this party authorizes; it does not verify the dispute decision itself.
   */
  async reviewRequest(request: EscrowSigningRequest<Gen2SpendPayloadV1>): Promise<Gen2Review & { operation: 'RELEASE' | 'REFUND'; payee: { role: 'BUYER' | 'SELLER'; address: string } }> {
    const { role, net } = await this.checkedRequest(request)
    const s = gen2SpendRequestSummary(request)
    if (s.feeRateSatPerVb > this.settings.maxFeeRateSatPerVb) throw new Error('gen2 signer: the miner fee is above the cap set in this signer')
    const p = request.payload
    return {
      escrowId: request.escrowId, network: net, role, path: p.path, leaf: SHOWN[p.path], inputSats: s.grossSats,
      outputs: s.outputs.map((o) => ({ address: o.address, valueSats: o.valueSats })), feeSats: s.feeSats,
      maxFeeRateSatPerVb: this.settings.maxFeeRateSatPerVb, psbt: p.psbt, operation: request.operation as 'RELEASE' | 'REFUND', payee: { role: p.payee.role, address: p.payee.address },
    }
  }

  /** Signs a reviewed request onto the request's own PSBT (signatures already there are kept) and answers it. */
  async signRequest(request: EscrowSigningRequest<Gen2SpendPayloadV1>): Promise<EscrowSigningResponse<Gen2SignedPayloadV1>> {
    await this.reviewRequest(request)
    const { role, net } = await this.checkedRequest(request)
    const p = request.payload
    const key = this.account(net, role, request.escrowId).deriveChild(BRANCH[role][p.path]!).deriveChild(0)
    const psbt = bitcoin.Psbt.fromBase64(p.psbt, { network: btcNet(net) })
    const leafHash = gen2TapleafHash(hexToBytes(p.policy.leaves[LEAF_OF[p.path]]))
    const xonly = bytesToHex(key.publicKey!.subarray(1))
    if ((psbt.data.inputs[0].tapScriptSig ?? []).some((x) => bytesToHex(x.pubkey) === xonly && bytesToHex(x.leafHash) === bytesToHex(leafHash))) throw new Error('gen2 signer: this request already carries your signature')
    const tx = bitcoin.Transaction.fromBuffer(psbt.data.getTransaction())
    const sighash = tx.hashForWitnessV1(0, [hexToBytes(p.policy.outputScript)], [BigInt(p.funded.amountSats)], bitcoin.Transaction.SIGHASH_DEFAULT, leafHash)
    psbt.updateInput(0, { tapScriptSig: [{ pubkey: key.publicKey!.subarray(1), leafHash, signature: ecc.signSchnorr(sighash, key.privateKey!) }] })
    return { envelope: 1, escrowId: request.escrowId, requestDigest: escrowSigningRequestDigest(request), status: 'signed', payload: { psbt: psbt.toBase64() } }
  }

  /**
   * Reads a proof request (key possession, or a party's payout address for one deposit) and returns what to show.
   * Proofs move no funds. Checked here: the envelope and the proof payload (the public policy, the exact text and note
   * the node issued, the round, the proof transaction and its leaf), then that the role asked is this signer's own key.
   */
  async reviewProof(request: EscrowSigningRequest<Gen2ProofPayloadV1>): Promise<{ escrowId: string; network: Net; role: Gen2Role; operation: 'KEY_POSSESSION' | 'PAYOUT_DESTINATION'; address?: string; funded?: { txid: string; vout: number } }> {
    const { net } = await this.checkedProof(request)
    const p = request.payload
    return request.operation === 'PAYOUT_DESTINATION'
      ? { escrowId: request.escrowId, network: net, role: p.role, operation: 'PAYOUT_DESTINATION', address: String(p.address), funded: { txid: String(p.funded?.txid), vout: Number(p.funded?.vout) } }
      : { escrowId: request.escrowId, network: net, role: p.role, operation: 'KEY_POSSESSION' }
  }

  /** Signs a reviewed proof with the role's /0/0 key on the proof leaf (one signature, prevout value 1) and answers it. */
  async signProof(request: EscrowSigningRequest<Gen2ProofPayloadV1>): Promise<EscrowSigningResponse<Gen2SignedPayloadV1>> {
    const { net } = await this.checkedProof(request)
    const p = request.payload
    const psbt = bitcoin.Psbt.fromBase64(p.psbt, { network: btcNet(net) })
    if ((psbt.data.inputs[0].tapScriptSig ?? []).length) throw new Error('gen2 signer: this request already carries a signature')
    const leafHash = gen2TapleafHash(psbt.data.inputs[0].tapLeafScript![0].script)
    const key = this.account(net, p.role, request.escrowId).deriveChild(0).deriveChild(0)
    const tx = bitcoin.Transaction.fromBuffer(psbt.data.getTransaction())
    const sighash = tx.hashForWitnessV1(0, [hexToBytes(p.policy.outputScript)], [1n], bitcoin.Transaction.SIGHASH_DEFAULT, leafHash)
    psbt.updateInput(0, { tapScriptSig: [{ pubkey: key.publicKey!.subarray(1), leafHash, signature: ecc.signSchnorr(sighash, key.privateKey!) }] })
    return { envelope: 1, escrowId: request.escrowId, requestDigest: escrowSigningRequestDigest(request), status: 'signed', payload: { psbt: psbt.toBase64() } }
  }

  /**
   * Version 2: reads a key registration request (KEY_POSSESSION, payload version 2) and returns what to show. Checked
   * here: the envelope and the payload (the proof rebuilt from its fields), that the key asked is this signer's own
   * key at that role and slot for this escrow, and that no policy is registered here yet. Moves no funds.
   */
  async reviewKeyRegistration(request: EscrowSigningRequest<Gen2KeyProofPayloadV2>): Promise<{ escrowId: string; network: Net; role: Gen2Role; slot: 0 | 2; key: string }> {
    if (request?.chain !== 'bitcoin') throw new Error('gen2 signer: this request is not for a Bitcoin escrow')
    if (request.operation !== 'KEY_POSSESSION' || request.payloadVersion !== 2) throw new Error('gen2 signer: this is not a key registration request')
    registerBitcoinEscrowChain()
    const check = checkEscrowSigningRequest(request)
    if (!check.ok) throw new Error(`gen2 signer: ${check.reason}`)
    if (!ESCROW_ID.test(request.escrowId)) throw new Error('gen2 signer: bad escrow id')
    const net = netOf(request.network as Gen2Net)
    const { role, slot, key } = request.payload
    if (!ROLES.includes(role) || bytesToHex(this.account(net, role, request.escrowId).deriveChild(slot).deriveChild(0).publicKey!.subarray(1)) !== key) {
      throw new Error('gen2 signer: your key is not at this role and slot in this escrow')
    }
    if (await this.store.get(request.escrowId)) throw new Error('gen2 signer: this escrow is already registered')
    return { escrowId: request.escrowId, network: net, role, slot, key }
  }

  /** Signs a reviewed key registration with that slot's key on the one-key proof leaf (one signature, value 1) and answers it. */
  async signKeyRegistration(request: EscrowSigningRequest<Gen2KeyProofPayloadV2>): Promise<EscrowSigningResponse<Gen2SignedPayloadV1>> {
    const { network, role, slot, key } = await this.reviewKeyRegistration(request)
    const p = request.payload
    const psbt = bitcoin.Psbt.fromBase64(p.psbt, { network: btcNet(network) })
    if ((psbt.data.inputs[0].tapScriptSig ?? []).length) throw new Error('gen2 signer: this request already carries a signature')
    const rebuilt = gen2KeyProofRequest({ network, escrowId: request.escrowId, role, slot, key, challenge: p.challenge })
    const leafHash = gen2TapleafHash(hexToBytes(rebuilt.leaf))
    const k = this.account(network, role, request.escrowId).deriveChild(slot).deriveChild(0)
    const tx = bitcoin.Transaction.fromBuffer(psbt.data.getTransaction())
    const sighash = tx.hashForWitnessV1(0, [hexToBytes(rebuilt.outputScript)], [1n], bitcoin.Transaction.SIGHASH_DEFAULT, leafHash)
    psbt.updateInput(0, { tapScriptSig: [{ pubkey: k.publicKey!.subarray(1), leafHash, signature: ecc.signSchnorr(sighash, k.privateKey!) }] })
    return { envelope: 1, escrowId: request.escrowId, requestDigest: escrowSigningRequestDigest(request), status: 'signed', payload: { psbt: psbt.toBase64() } }
  }

  /** The envelope and payload checks of a setup request of one kind; returns the request's network. */
  private checkedSetup(request: EscrowSigningRequest, operation: string, payloadVersion: number): Net {
    if (request?.chain !== 'bitcoin') throw new Error('gen2 signer: this request is not for a Bitcoin escrow')
    if (request.operation !== operation || request.payloadVersion !== payloadVersion) throw new Error('gen2 signer: this is not the request asked for')
    registerBitcoinEscrowChain()
    const check = checkEscrowSigningRequest(request)
    if (!check.ok) throw new Error(`gen2 signer: ${check.reason}`)
    if (!ESCROW_ID.test(request.escrowId)) throw new Error('gen2 signer: bad escrow id')
    return netOf(request.network as Gen2Net)
  }

  /**
   * A key registration round (KEY_POSSESSION, payload version 3): what to show. The request names a role and its
   * challenges, never a key; refused once a policy is registered here for this escrow. Moves no funds.
   */
  async reviewKeyRound(request: EscrowSigningRequest<Gen2KeyRoundPayloadV3>): Promise<{ escrowId: string; network: Net; role: Gen2Role }> {
    const network = this.checkedSetup(request, 'KEY_POSSESSION', 3)
    if (await this.store.get(request.escrowId)) throw new Error('gen2 signer: this escrow is already registered')
    return { escrowId: request.escrowId, network, role: request.payload.role }
  }

  /** Answers a reviewed round with this signer's own two leaf keys of that role and one registration proof each; nothing else leaves it. */
  async signKeyRound(request: EscrowSigningRequest<Gen2KeyRoundPayloadV3>): Promise<EscrowSigningResponse<Gen2KeyRoundAnswerV3>> {
    const { network, role } = await this.reviewKeyRound(request)
    const keys = await this.leafKeys(request.escrowId, network, role)
    const a = this.account(network, role, request.escrowId)
    const signatures = ([0, 2] as const).map((slot, i) => {
      const sighash = gen2KeyProofSighash({ network, escrowId: request.escrowId, role, slot, key: keys[i], challenge: request.payload.challenges[i] })
      return bytesToHex(ecc.signSchnorr(sighash, a.deriveChild(slot).deriveChild(0).privateKey!))
    }) as [string, string]
    return { envelope: 1, escrowId: request.escrowId, requestDigest: escrowSigningRequestDigest(request), status: 'signed', payload: { keys, signatures } }
  }

  /** A policy confirmation: the built policy checked with this signer's own keys at the party's role; what to show. */
  async reviewPolicyConfirmation(request: EscrowSigningRequest<Gen2PolicyConfirmationPayloadV1>): Promise<{ escrowId: string; network: Net; role: 'BUYER' | 'SELLER'; address: string; checksum: string }> {
    const network = this.checkedSetup(request, 'POLICY_CONFIRMATION', 1)
    const { role, policy } = request.payload
    const check = verifyGen2PublicPolicy(policy, network, { role, xpub: this.account(network, role, request.escrowId).publicExtendedKey })
    if (!check.ok) throw new Error(`gen2 signer: ${check.reason}`)
    const existing = await this.store.get(request.escrowId)
    if (existing && (existing.outputScript !== policy.outputScript || existing.role !== role || existing.network !== network)) throw new Error('gen2 signer: another policy is already registered for this escrow; it is never replaced')
    return { escrowId: request.escrowId, network, role, address: policy.address, checksum: policy.publicDescriptorChecksum }
  }

  /** Registers a reviewed policy (as registerPublic does) and answers with its public descriptor checksum. */
  async signPolicyConfirmation(request: EscrowSigningRequest<Gen2PolicyConfirmationPayloadV1>): Promise<EscrowSigningResponse<Gen2PolicyConfirmationAnswerV1>> {
    const { network, role, checksum } = await this.reviewPolicyConfirmation(request)
    await this.registerPublic(request.escrowId, network, role, request.payload.policy)
    return { envelope: 1, escrowId: request.escrowId, requestDigest: escrowSigningRequestDigest(request), status: 'signed', payload: { publicDescriptorChecksum: checksum } }
  }

  /**
   * A deposit record: the policy must be the one registered here, re-checked with this signer's own keys, and the
   * transaction must pay that escrow's script exactly once (checked here, not taken from the node). The transaction
   * alone does not show a confirmation.
   */
  async reviewDepositRecord(request: EscrowSigningRequest<Gen2DepositRecordPayloadV1>): Promise<{ escrowId: string; network: Net; role: 'BUYER' | 'SELLER'; address: string; funded: Gen2Funded }> {
    const network = this.checkedSetup(request, 'DEPOSIT_RECORD', 1)
    const { role, policy, txHex } = request.payload
    const { r } = await this.registered(request.escrowId)
    if (r.outputScript !== policy.outputScript || r.role !== role || r.network !== network) throw new Error('gen2 signer: this request is for another escrow than the one registered here')
    const check = verifyGen2PublicPolicy(policy, network, { role, xpub: this.account(network, role, request.escrowId).publicExtendedKey })
    if (!check.ok) throw new Error(`gen2 signer: ${check.reason}`)
    let funded: Gen2Funded
    try { funded = gen2DepositOutpoint(txHex, r.outputScript) } catch (e) { throw new Error(`gen2 signer: ${(e as Error).message}`) }
    if (r.funded && (r.funded.txid !== funded.txid || r.funded.vout !== funded.vout)) throw new Error('gen2 signer: another deposit is already recorded for this escrow')
    return { escrowId: request.escrowId, network, role, address: policy.address, funded }
  }

  /** Records a reviewed deposit and returns the answer (the outpoint) with the recovery file to save. */
  async signDepositRecord(request: EscrowSigningRequest<Gen2DepositRecordPayloadV1>): Promise<{ response: EscrowSigningResponse<Gen2DepositRecordAnswerV1>; recoveryFile: string }> {
    await this.reviewDepositRecord(request)
    const { funded, recoveryFile } = await this.recordDeposit(request.escrowId, request.payload.txHex)
    return { response: { envelope: 1, escrowId: request.escrowId, requestDigest: escrowSigningRequestDigest(request), status: 'signed', payload: { txid: funded.txid, vout: funded.vout } }, recoveryFile }
  }

  private async checkedProof(request: EscrowSigningRequest<Gen2ProofPayloadV1>): Promise<{ net: Net }> {
    if (request?.chain !== 'bitcoin') throw new Error('gen2 signer: this request is not for a Bitcoin escrow')
    if (request.operation !== 'KEY_POSSESSION' && request.operation !== 'PAYOUT_DESTINATION') throw new Error('gen2 signer: this is not a proof request')
    registerBitcoinEscrowChain()
    const check = checkEscrowSigningRequest(request)
    if (!check.ok) throw new Error(`gen2 signer: ${check.reason}`)
    if (!ESCROW_ID.test(request.escrowId)) throw new Error('gen2 signer: bad escrow id')
    const net = netOf(request.network as Gen2Net)
    const role = request.payload.role
    if (!ROLES.includes(role) || !verifyGen2PublicPolicy(request.payload.policy, net, { role, xpub: this.account(net, role, request.escrowId).publicExtendedKey }).ok) throw new Error('gen2 signer: your key is not at this role in this escrow')
    const registered = await this.store.get(request.escrowId)
    if (registered && (registered.outputScript !== request.payload.policy.outputScript || registered.network !== net || registered.role !== role)) throw new Error('gen2 signer: this request is for another escrow than the one registered here')
    return { net }
  }

  /** The envelope and payload checks, then which party this signer is in the request's policy (by its own key). */
  private async checkedRequest(request: EscrowSigningRequest<Gen2SpendPayloadV1>): Promise<{ role: 'BUYER' | 'SELLER'; net: Net }> {
    if (request?.chain !== 'bitcoin') throw new Error('gen2 signer: this request is not for a Bitcoin escrow')
    registerBitcoinEscrowChain()
    const check = checkEscrowSigningRequest(request)
    if (!check.ok) throw new Error(`gen2 signer: ${check.reason}`)
    const path = request.payload.path
    const quorum = path === 'BUYER_WITH_QUORUM' || path === 'SELLER_WITH_QUORUM'
    if ((request.operation !== 'RELEASE' && request.operation !== 'REFUND') || (path !== 'BILATERAL' && !quorum)) throw new Error("gen2 signer: this version signs a release or refund on the parties' way out, or on the favoured party's way out after a dispute decision")
    if (!ESCROW_ID.test(request.escrowId)) throw new Error('gen2 signer: bad escrow id')
    // A decision's way out is signed by the favoured party only (the payee; the envelope check tied it to the operation and
    // the way out). A registered other role is refused here, before any key of this signer is derived.
    const registered = await this.store.get(request.escrowId)
    if (quorum && registered && registered.role !== request.payload.payee.role) throw new Error("gen2 signer: your role does not sign this decision's way out")
    const net = netOf(request.network as Gen2Net)
    const role = (['BUYER', 'SELLER'] as const).find((r) => verifyGen2PublicPolicy(request.payload.policy, net, { role: r, xpub: this.account(net, r, request.escrowId).publicExtendedKey }).ok)
    if (!role) throw new Error('gen2 signer: your key is not a party in this escrow')
    if (quorum && role !== request.payload.payee.role) throw new Error("gen2 signer: your role does not sign this decision's way out")
    if (registered && (registered.outputScript !== request.payload.policy.outputScript || registered.network !== net)) throw new Error('gen2 signer: this request is for another escrow than the one registered here')
    return { role, net }
  }

  /**
   * Joins signed PSBTs of one decision. Every signature is checked against the rebuilt PSBT; returns the clean PSBT to
   * pass on, or, when the way out has its signatures, the final transaction hex to broadcast.
   */
  async combine(psbts: string[], escrowId: string): Promise<{ complete: false; signers: Gen2Role[]; psbt: string } | { complete: true; signers: Gen2Role[]; txHex: string }> {
    if (!psbts.length) throw new Error('gen2 signer: no PSBT')
    const { r } = await this.registered(escrowId)
    const d = await this.decisionFromPsbt(psbts[0], escrowId)
    const net = btcNet(r.network)
    const merged = bitcoin.Psbt.fromBase64(psbts[0].trim(), { network: net })
    for (const p of psbts.slice(1)) {
      await this.decisionFromPsbt(p, escrowId).then((o) => { if (o.path !== d.path) throw new Error('gen2 signer: these PSBTs are for different ways out') })
      merged.combine(bitcoin.Psbt.fromBase64(p.trim(), { network: net }))
    }
    const req = { funded: d.funded, path: d.path, outputs: d.outputs, maxFeeRateSatPerVb: this.settings.maxFeeRateSatPerVb }
    const check = checkGen2SignedPsbt(merged.toBase64(), r.policy, r.network, req)
    if (!check.ok) throw new Error(`gen2 signer: ${check.reason}`)
    if (!check.complete) return { complete: false, signers: check.signers, psbt: check.psbt }
    return { complete: true, signers: check.signers, txHex: finalizeGen2Psbt(check.psbt, r.policy, r.network, req) }
  }

  /** Registered escrows whose policy is not yet in a recovery file the person saved (the screen warns about these). */
  async uncovered(savedEscrowIds: string[]): Promise<Gen2Registration[]> {
    const saved = new Set(savedEscrowIds)
    return (await this.store.list()).filter((r) => !saved.has(r.escrowId))
  }

  /**
   * Opens a recovery file with this signer's own key at the file's role. The escrow id and role come from the file alone
   * (they only pick which account to derive; the policy check then requires that account's key at that role).
   */
  async openRecovery(text: string, depositTxHex: string, network: Gen2Net): Promise<Gen2SignerRecoveryOpen> {
    let role: Gen2Role, escrowId: string, version: unknown
    try { ({ role, escrowId, version } = JSON.parse(String(text))) } catch { return { ok: false, reason: 'this is not an escrow recovery file' } }
    if (!ROLES.includes(role)) return { ok: false, reason: 'unknown role in the file' }
    if (!ESCROW_ID.test(String(escrowId))) return { ok: false, reason: 'bad escrow id in the file' }
    const readOutput = async (txid: string, vout: number) => outputFromPastedTx(depositTxHex, txid, vout)
    const account = this.account(network, role, escrowId)
    if (version === 3) {
      // No xpub from anyone: this signer's own two keys at the file's role, derived from its seed.
      const ownKeys = [0, 2].map((b) => bytesToHex(account.deriveChild(b).deriveChild(0).publicKey!.subarray(1))) as [string, string]
      const o = await openGen2RecoveryFileV3(text, { network, ownKeys, readOutput })
      return o.ok ? { ok: true, escrowId: o.escrowId, policy: o.publicPolicy, escrow: viewOf(o.publicPolicy, netOf(network)), role: o.role, funded: o.funded } : o
    }
    return openGen2RecoveryFile(text, { network, ownXpub: account.publicExtendedKey, readOutput })
  }
}

/**
 * The funded output from a deposit transaction the person pastes: its txid must be the hash of what was pasted and the
 * output must exist. Whether it is still unspent cannot be known this way (the screen says so; a broadcast of a spent
 * output fails), so `spent` is false.
 */
export function outputFromPastedTx(hex: string, txid: string, vout: number): { scriptHex: string; valueSats: bigint; spent: boolean } | null {
  let tx: bitcoin.Transaction
  try { tx = bitcoin.Transaction.fromHex(String(hex).trim()) } catch { return null }
  if (tx.getId() !== txid) return null
  const out = tx.outs[vout]
  if (!out) return null
  return { scriptHex: bytesToHex(out.script), valueSats: BigInt(out.value), spent: false }
}

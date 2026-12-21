/**
 * @satsails/p2p-trading-sdk — Generation-2 BTC escrow as a BIP-388 wallet policy (RFC-024 amendment 1, candidate;
 * not a live rail).
 *
 * One fixed policy, registrable on hardware signers that only sign registered policies:
 *
 *   tr(@5/<0;1>/*,{multi_a(2,@0/<0;1>/*,@1/<0;1>/*),
 *      {and_v(v:pk(@0/<2;3>/*),multi_a(2,@2/<0;1>/*,@3/<0;1>/*,@4/<0;1>/*)),
 *       and_v(v:pk(@1/<2;3>/*),multi_a(2,@2/<2;3>/*,@3/<2;3>/*,@4/<2;3>/*))}})
 *
 * @0 buyer, @1 seller, @2..@4 the three arbiter operators, @5 the internal key nobody can spend with. Every leaf needs
 * the buyer or the seller; the arbiters alone never spend; any 2 of the 3 operators form the quorum; no timelock.
 * Each key is the xpub of a hardened account used for this escrow only, so keys never link two escrows. Every key
 * appears at most once per derivation, as BIP-388 requires. One address per escrow: index 0 of the receive branches.
 *
 * @5 is the xpub of the BIP-341 NUMS point H with chain code sha256 of the leaf keys' public keys in leaf order and
 * depth/parent/child zero (the convention hardware signers show as provably unspendable). A device registers any
 * @5 it is given and only drops that label, so every party and every arbiter signer must run verifyGen2Policy()
 * before registering or signing: the exact template, @5 as above, and its own xpub at its own placeholder.
 *
 * The node persists only the derived keys at index 0 (gen2EscrowFromPolicy().derivedKeys); the xpubs are relayed
 * to the escrow's participants and kept in each person's own backup of the policy.
 */
import * as bitcoin from 'bitcoinjs-lib'
import * as ecc from '@bitcoinerlab/secp256k1'
import { HDKey } from '@scure/bip32'
import { sha256 } from '@noble/hashes/sha2.js'
import { normalizeBitcoinNetwork } from '@satsails/p2p-schemas'
import { bytesToHex, hexToBytes } from '../encoding'
import type { EscrowKeyNetwork } from './escrow-key-derivation'

bitcoin.initEccLib(ecc)

/** The one Gen-2 policy template. Anything else is refused. */
export const GEN2_POLICY_TEMPLATE =
  'tr(@5/<0;1>/*,{multi_a(2,@0/<0;1>/*,@1/<0;1>/*),{and_v(v:pk(@0/<2;3>/*),multi_a(2,@2/<0;1>/*,@3/<0;1>/*,@4/<0;1>/*)),and_v(v:pk(@1/<2;3>/*),multi_a(2,@2/<2;3>/*,@3/<2;3>/*,@4/<2;3>/*))}})'

/** BIP-341 NUMS point H, compressed. */
const NUMS_H = hexToBytes('0250929b74c1a04954b78b4b6035e97a5e078a5a0f28ec96d547bfee9ace803ac0')

export type Gen2Role = 'BUYER' | 'SELLER' | 'ARBITER_1' | 'ARBITER_2' | 'ARBITER_3'
const PLACEHOLDER: Record<Gen2Role, number> = { BUYER: 0, SELLER: 1, ARBITER_1: 2, ARBITER_2: 3, ARBITER_3: 4 }

/** Per-escrow account xpubs (xpub on mainnet, tpub otherwise). */
export interface Gen2PolicyKeys {
  buyer: string
  seller: string
  arbiters: [string, string, string]
}

/** A Gen-2 policy as registered on a device: the template and its six keys, @0..@5. */
export interface Gen2Policy {
  template: string
  keys: string[]
}

export interface Gen2Escrow {
  /** Output descriptor with BIP-380 checksum (receive branches), as Bitcoin Core derives it. */
  descriptor: string
  address: string
  /** Hex scriptPubKey; compare a device-reported address by this, never by string (network prefixes differ). */
  outputScript: string
  internalKey: string
  leaves: { buyerSeller: string; buyerQuorum: string; sellerQuorum: string }
  /** The x-only keys at index 0 ([bilateral, arbitral] per party), the only key material the node keeps. */
  derivedKeys: { buyer: [string, string]; seller: [string, string]; arbiters: [[string, string], [string, string], [string, string]]; internal: string }
}

/**
 * The networks a Gen-2 escrow may name: the public ones, plus signet, Gen-2's own rehearsal network. Signet shares
 * testnet's address format (tb1) and coin type, so an address never proves it: the name 'signet' is carried explicitly
 * in every proof, destination and recovery file. The public BitcoinNetwork type does not change.
 */
export type Gen2Net = EscrowKeyNetwork | 'signet'
type Net = 'mainnet' | 'testnet' | 'regtest' | 'signet'
/** Canonical Gen-2 network name; throws on anything unknown, never falls back. */
export const gen2NetOf = (network: Gen2Net): Net => (network === 'signet' ? 'signet' : (normalizeBitcoinNetwork(network) as Net))
/** The address and key format of a network: signet uses testnet's. */
export const gen2BtcNetwork = (n: Net) => (n === 'mainnet' ? bitcoin.networks.bitcoin : n === 'regtest' ? bitcoin.networks.regtest : bitcoin.networks.testnet)
export const gen2KeyVersions = (n: Net) => (n === 'mainnet' ? { private: 0x0488ade4, public: 0x0488b21e } : { private: 0x04358394, public: 0x043587cf })
const netOf = gen2NetOf
const btcNet = gen2BtcNetwork
const versions = gen2KeyVersions

/** Leaf key occurrences, left to right: [placeholder, receive-branch index]. Fixed by the template. */
const LEAF_KEYS: [number, number][] = [[0, 0], [1, 0], [0, 2], [2, 0], [3, 0], [4, 0], [1, 2], [2, 2], [3, 2], [4, 2]]

function parseXpub(xpub: string, n: Net): HDKey {
  const k = HDKey.fromExtendedKey(String(xpub), versions(n))
  if (k.privateKey) throw new Error('gen2 policy: a private extended key was given')
  return k
}

/** Same key material: public key and chain code (origin metadata never matters). */
const sameKey = (a: HDKey, b: HDKey) => bytesToHex(a.publicKey!) === bytesToHex(b.publicKey!) && bytesToHex(a.chainCode!) === bytesToHex(b.chainCode!)

function internalXpub(keys: HDKey[], n: Net): HDKey {
  const cc = sha256(Uint8Array.from(LEAF_KEYS.flatMap(([i]) => [...keys[i].publicKey!])))
  return new HDKey({ publicKey: NUMS_H, chainCode: cc, versions: versions(n) })
}

/**
 * The key material of a per-escrow account xpub, hex(public key || chain code): equal for two strings of the same key
 * whatever origin metadata they carry. A node keeps it unique so one key never serves two escrows or roles. Throws on a
 * malformed or private key.
 */
export function gen2AccountKeyId(xpub: string, network: Gen2Net): string {
  const k = parseXpub(xpub, netOf(network))
  return bytesToHex(k.publicKey!) + bytesToHex(k.chainCode!)
}

/** Builds the policy from the five per-escrow account xpubs; @5 is computed here. Throws on bad input. */
export function buildGen2Policy(keys: Gen2PolicyKeys, network: Gen2Net): Gen2Policy {
  if (!Array.isArray(keys.arbiters) || keys.arbiters.length !== 3) throw new Error('gen2 policy: exactly three arbiter keys')
  const n = netOf(network)
  const five = [keys.buyer, keys.seller, ...keys.arbiters]
  const parsed = five.map((x) => parseXpub(x, n))
  if (parsed.some((a, i) => parsed.some((b, j) => i < j && sameKey(a, b)))) throw new Error('gen2 policy: the five keys must differ')
  const policy = { template: GEN2_POLICY_TEMPLATE, keys: [...five, internalXpub(parsed, n).publicExtendedKey] }
  const check = verifyGen2Policy(policy, network)
  if (!check.ok) throw new Error(`gen2 policy: ${check.reason}`)
  return policy
}

export type Gen2PolicyCheck = { ok: true } | { ok: false; reason: string }

/**
 * What every party (before registering on its device) and every arbiter signer (before signing) must check, on its
 * own and never trusting the node: the exact template, six distinct well-formed keys, @5 = H with the convention
 * above, and, when `own` is given, its own per-escrow xpub at the placeholder of its own role. Never throws.
 */
export function verifyGen2Policy(policy: Gen2Policy, network: Gen2Net, own?: { role: Gen2Role; xpub: string }): Gen2PolicyCheck {
  try {
    const n = netOf(network)
    if (policy.template !== GEN2_POLICY_TEMPLATE) return { ok: false, reason: 'the policy is not the Gen-2 template' }
    if (!Array.isArray(policy.keys) || policy.keys.length !== 6) return { ok: false, reason: 'the policy needs exactly six keys' }
    const keys = policy.keys.map((x) => parseXpub(x, n))
    const five = keys.slice(0, 5)
    if (five.some((a, i) => five.some((b, j) => i < j && sameKey(a, b)))) return { ok: false, reason: 'the five keys must differ' }
    const h = keys[5]
    if (h.depth !== 0 || h.parentFingerprint !== 0 || h.index !== 0 || !sameKey(h, internalXpub(keys, n))) {
      return { ok: false, reason: 'the internal key is not the unspendable H for these keys' }
    }
    if (own) {
      const at = PLACEHOLDER[own.role]
      if (at === undefined) return { ok: false, reason: 'unknown role' }
      if (!sameKey(keys[at], parseXpub(own.xpub, n))) return { ok: false, reason: 'your key is not at your role in this policy' }
    }
    return { ok: true }
  } catch (e) {
    return { ok: false, reason: String((e as Error).message).replace(/^gen2 policy: /, '') }
  }
}

function multiA(ks: Uint8Array[]): Uint8Array {
  const o = bitcoin.opcodes
  return bitcoin.script.compile([ks[0], o.OP_CHECKSIG, ...ks.slice(1).flatMap((k) => [k, o.OP_CHECKSIGADD]), o.OP_2, o.OP_NUMEQUAL])
}

/** Miniscript `and_v(v:pk(P),multi_a(2,A1,A2,A3))` as tapscript. */
function partyAndQuorum(p: Uint8Array, quorum: Uint8Array[]): Uint8Array {
  return Uint8Array.from([...bitcoin.script.compile([p, bitcoin.opcodes.OP_CHECKSIGVERIFY]), ...multiA(quorum)])
}

/** Rebuilds the escrow output from a verified policy (index 0). Throws when verifyGen2Policy() refuses it. */
export function gen2EscrowFromPolicy(policy: Gen2Policy, network: Gen2Net): Gen2Escrow {
  const check = verifyGen2Policy(policy, network)
  if (!check.ok) throw new Error(`gen2 policy: ${check.reason}`)
  const n = netOf(network)
  const keys = policy.keys.map((x) => parseXpub(x, n))
  const at = (i: number, branch: number) => keys[i].deriveChild(branch).deriveChild(0).publicKey!.subarray(1)
  const occ = LEAF_KEYS.map(([i, b]) => at(i, b))
  const internal = at(5, 0)
  const leaves = { buyerSeller: multiA([occ[0], occ[1]]), buyerQuorum: partyAndQuorum(occ[2], occ.slice(3, 6)), sellerQuorum: partyAndQuorum(occ[6], occ.slice(7, 10)) }
  const payment = bitcoin.payments.p2tr({
    internalPubkey: internal,
    scriptTree: [{ output: leaves.buyerSeller }, [{ output: leaves.buyerQuorum }, { output: leaves.sellerQuorum }]],
    network: btcNet(n),
  })
  const body = GEN2_POLICY_TEMPLATE.replace(/@(\d)\/<(\d);\d>\/\*/g, (_m, i: string, a: string) => `${policy.keys[Number(i)]}/${a}/*`)
  const h = bytesToHex
  return {
    descriptor: `${body}#${descriptorChecksum(body)}`,
    address: payment.address!,
    outputScript: h(payment.output!),
    internalKey: h(internal),
    leaves: { buyerSeller: h(leaves.buyerSeller), buyerQuorum: h(leaves.buyerQuorum), sellerQuorum: h(leaves.sellerQuorum) },
    derivedKeys: {
      buyer: [h(occ[0]), h(occ[2])],
      seller: [h(occ[1]), h(occ[6])],
      arbiters: [[h(occ[3]), h(occ[7])], [h(occ[4]), h(occ[8])], [h(occ[5]), h(occ[9])]],
      internal: h(internal),
    },
  }
}

/**
 * True only when `address` pays exactly the escrow's output script under a prefix of the escrow's own network:
 * mainnet only bc1; testnet only tb1; regtest bcrt1 or tb1 (hardware signers register policies on BTC/TBTC only, so a
 * device shows a regtest escrow as tb1p…). Same script, no fallback. Never throws.
 */
export function deviceAddressMatchesGen2Escrow(address: string, escrow: Pick<Gen2Escrow, 'outputScript'>, network: Gen2Net): boolean {
  try {
    // mainnet only bc1; testnet and signet only tb1; regtest bcrt1, or tb1 as a hardware signer shows it.
    const n = netOf(network)
    const nets = n === 'regtest' ? [bitcoin.networks.testnet, bitcoin.networks.regtest] : [btcNet(n)]
    for (const net of nets) {
      try {
        return bytesToHex(bitcoin.address.toOutputScript(address, net)) === escrow.outputScript
      } catch {
        /* try the next prefix */
      }
    }
  } catch {
    /* unknown network */
  }
  return false
}

// ---------------------------------------------------------------------------------------------------------------
// Public policy: what a party receives, with no account key of anyone. @5 (H with its chain code) is nobody's key.

const XONLY = /^[0-9a-f]{64}$/

/**
 * The escrow's public policy. A party checks it with verifyGen2PublicPolicy() before importing, signing or confirming,
 * and keeps it whole in its recovery file with its own account key, so recovery never needs the node.
 */
export interface Gen2PublicPolicy {
  network: Net
  /** Checksum of the account-key descriptor: the policy id every proof message carries. A party cannot recompute it. */
  policyVersion: string
  /** @5: the BIP-341 point H with a chain code, depth 0. Nobody can spend with any key derived from it. */
  internalXpub: string
  internalKey: string
  /** x-only keys at index 0: [bilateral, arbitral] per party, [buyer quorum, seller quorum] per arbiter. */
  derivedKeys: { buyer: [string, string]; seller: [string, string]; arbiters: [[string, string], [string, string], [string, string]] }
  leaves: Gen2Escrow['leaves']
  outputScript: string
  address: string
  /** Concrete descriptor with the x-only keys, as Bitcoin Core imports it (a party swaps in its own keys to sign). */
  descriptor: string
  publicDescriptorChecksum: string
}

/** Rebuilds the public policy from @5 and the leaf keys (for example from a recovery file). Throws on a malformed @5 or key set. */
export function gen2PublicPolicyFromKeys(network: Gen2PublicPolicy['network'], policyVersion: string, internalXpub: string, d: Gen2PublicPolicy['derivedKeys']): Gen2PublicPolicy {
  const n = netOf(network)
  const h = HDKey.fromExtendedKey(String(internalXpub), versions(n))
  if (h.privateKey || bytesToHex(h.publicKey!) !== bytesToHex(NUMS_H) || h.depth !== 0 || h.parentFingerprint !== 0 || h.index !== 0) {
    throw new Error('gen2 public policy: the internal key is not the unspendable H')
  }
  const A = d?.arbiters
  const all = [d?.buyer, d?.seller, ...(Array.isArray(A) ? A : [])]
  if (!Array.isArray(A) || A.length !== 3 || all.some((pair) => !Array.isArray(pair) || pair.length !== 2 || pair.some((k) => !XONLY.test(String(k))))) {
    throw new Error('gen2 public policy: ten x-only keys are required')
  }
  if (new Set(all.flat()).size !== 10) throw new Error('gen2 public policy: the leaf keys must differ')
  const k = hexToBytes
  const internal = h.deriveChild(0).deriveChild(0).publicKey!.subarray(1)
  const leaves = {
    buyerSeller: multiA([k(d.buyer[0]), k(d.seller[0])]),
    buyerQuorum: partyAndQuorum(k(d.buyer[1]), A.map((a) => k(a[0]))),
    sellerQuorum: partyAndQuorum(k(d.seller[1]), A.map((a) => k(a[1]))),
  }
  const payment = bitcoin.payments.p2tr({
    internalPubkey: internal,
    scriptTree: [{ output: leaves.buyerSeller }, [{ output: leaves.buyerQuorum }, { output: leaves.sellerQuorum }]],
    network: btcNet(n),
  })
  const body = `tr(${bytesToHex(internal)},{multi_a(2,${d.buyer[0]},${d.seller[0]}),{and_v(v:pk(${d.buyer[1]}),multi_a(2,${A[0][0]},${A[1][0]},${A[2][0]})),and_v(v:pk(${d.seller[1]}),multi_a(2,${A[0][1]},${A[1][1]},${A[2][1]}))}})`
  return {
    network,
    policyVersion: String(policyVersion),
    internalXpub: String(internalXpub),
    internalKey: bytesToHex(internal),
    derivedKeys: { buyer: [...d.buyer], seller: [...d.seller], arbiters: A.map((a) => [...a]) as Gen2PublicPolicy['derivedKeys']['arbiters'] },
    leaves: { buyerSeller: bytesToHex(leaves.buyerSeller), buyerQuorum: bytesToHex(leaves.buyerQuorum), sellerQuorum: bytesToHex(leaves.sellerQuorum) },
    outputScript: bytesToHex(payment.output!),
    address: payment.address!,
    descriptor: body,
    publicDescriptorChecksum: descriptorChecksum(body),
  }
}

/** The node's side: the public policy of a registered (verified) policy. Throws when verifyGen2Policy() refuses it. */
export function gen2PublicPolicy(policy: Gen2Policy, network: Gen2Net): Gen2PublicPolicy {
  const escrow = gen2EscrowFromPolicy(policy, network)
  const { internal: _internal, ...derivedKeys } = escrow.derivedKeys
  return gen2PublicPolicyFromKeys(netOf(network), policyVersionOf(escrow), policy.keys[5], derivedKeys)
}

// ---------------------------------------------------------------------------------------------------------------
// Public policy version 2: built from the ten x-only leaf keys alone, with no account xpub. @5 is the same point H,
// with chain code sha256 of the ten keys in leaf order (the template's left-to-right order), so verifier and signer
// recompute it from the keys. H is unchanged and nobody can spend with any key derived from it. Hardware signers that
// register a BIP-388 wallet policy still need account xpubs (version 1); this version is for signers that import the
// concrete descriptor. Escrows and addresses built on version 1 never change.

/** policyVersion of a version-2 public policy: this prefix and the public descriptor's checksum. */
export const GEN2_PUBLIC_POLICY_V2 = 'pk2-'

/** The ten leaf keys in leaf order: the order @5's version-2 chain code commits to. */
export function gen2LeafKeysInOrder(d: Gen2PublicPolicy['derivedKeys']): string[] {
  const A = d.arbiters
  return [d.buyer[0], d.seller[0], d.buyer[1], A[0][0], A[1][0], A[2][0], d.seller[1], A[0][1], A[1][1], A[2][1]]
}

/** @5 of a version-2 policy: H, depth 0, chain code sha256 of the ten x-only keys in leaf order. */
export function gen2InternalXpubV2(network: Gen2PublicPolicy['network'], d: Gen2PublicPolicy['derivedKeys']): string {
  const keys = gen2LeafKeysInOrder(d)
  if (keys.some((k) => !XONLY.test(String(k)))) throw new Error('gen2 public policy: ten x-only keys are required')
  const cc = sha256(Uint8Array.from(keys.flatMap((k) => [...hexToBytes(k)])))
  return new HDKey({ publicKey: NUMS_H, chainCode: cc, versions: versions(netOf(network)) }).publicExtendedKey
}

/** Builds a version-2 public policy from the ten leaf keys (all distinct, the party's two keys included). */
export function gen2PublicPolicyV2(network: Gen2PublicPolicy['network'], d: Gen2PublicPolicy['derivedKeys']): Gen2PublicPolicy {
  const n = netOf(network)
  const built = gen2PublicPolicyFromKeys(n, GEN2_PUBLIC_POLICY_V2, gen2InternalXpubV2(n, d), d)
  return { ...built, policyVersion: GEN2_PUBLIC_POLICY_V2 + built.publicDescriptorChecksum }
}

const OWN_KEYS: Record<Gen2Role, (d: Gen2PublicPolicy['derivedKeys']) => [string, string]> = {
  BUYER: (d) => d.buyer, SELLER: (d) => d.seller, ARBITER_1: (d) => d.arbiters[0], ARBITER_2: (d) => d.arbiters[1], ARBITER_3: (d) => d.arbiters[2],
}

/**
 * What a party (or arbiter signer) checks on its own before importing, signing or confirming: the exact template
 * rebuilt from the x-only keys, @5 = H at depth 0 with internalKey = @5/0/0 (so no key path), every derived field,
 * and, when `own` is given, its own account key at its role (/0/0 and /2/0). For an escrow the party already holds,
 * `committed` is its output script from its own records (recovery file, earlier confirmation): any other output is
 * refused, so a changed @5 chain code can never move an existing escrow. The other roles' keys are taken as relayed,
 * as with the account keys today. Never throws.
 */
export function verifyGen2PublicPolicy(p: Gen2PublicPolicy, network: Gen2Net, own?: { role: Gen2Role; xpub: string }, committed?: { outputScript: string }): Gen2PolicyCheck {
  try {
    const n = netOf(network)
    if (p?.network !== n) return { ok: false, reason: 'the policy is for another network' }
    const rebuilt = gen2PublicPolicyFromKeys(n, p.policyVersion, p.internalXpub, p.derivedKeys)
    // Version 2: @5 and the version follow from the keys; it never passes as version 1, nor version 1 as version 2.
    if (String(p.policyVersion).startsWith(GEN2_PUBLIC_POLICY_V2)) {
      if (p.internalXpub !== gen2InternalXpubV2(n, p.derivedKeys)) return { ok: false, reason: 'the internal key is not the version-2 H for these keys' }
      if (p.policyVersion !== GEN2_PUBLIC_POLICY_V2 + rebuilt.publicDescriptorChecksum) return { ok: false, reason: 'the policy version does not follow from the keys' }
    } else if (p.internalXpub === gen2InternalXpubV2(n, p.derivedKeys)) {
      return { ok: false, reason: 'a version-2 policy is not a version-1 policy' }
    }
    for (const f of ['internalKey', 'outputScript', 'address', 'descriptor', 'publicDescriptorChecksum'] as const) {
      if (rebuilt[f] !== p[f]) return { ok: false, reason: `${f} does not follow from the keys` }
    }
    for (const f of ['buyerSeller', 'buyerQuorum', 'sellerQuorum'] as const) {
      if (rebuilt.leaves[f] !== p.leaves?.[f]) return { ok: false, reason: 'a leaf does not follow from the keys' }
    }
    if (committed && committed.outputScript !== p.outputScript) return { ok: false, reason: 'the escrow output is not the one already committed' }
    if (own) {
      const pick = OWN_KEYS[own.role]
      if (!pick) return { ok: false, reason: 'unknown role' }
      const acct = parseXpub(own.xpub, n)
      const mine = [0, 2].map((b) => bytesToHex(acct.deriveChild(b).deriveChild(0).publicKey!.subarray(1)))
      const at = pick(p.derivedKeys)
      if (mine[0] !== at[0] || mine[1] !== at[1]) return { ok: false, reason: 'your key is not at your role in this policy' }
    }
    return { ok: true }
  } catch (e) {
    return { ok: false, reason: String((e as Error).message).replace(/^gen2 public policy: /, '') }
  }
}

// ---------------------------------------------------------------------------------------------------------------
// Taproot-leaf proofs (not standard BIP-322; do not replace the D13 proof): key possession v2 and payout destination.
// Both are virtual: to_spend (BIP-322 shape: null outpoint, the message's tagged hash in its scriptSig) pays 1 sat to
// the escrow's own output script; to_sign (version 2, one input, one OP_RETURN with a fixed note) spends it through a
// leaf of the role's key. to_spend can never exist on chain and a Taproot signature commits to its input's outpoint,
// so a proof signature authorizes no real spend. Hardware signers refuse a 0-value input and an empty OP_RETURN, hence
// the 1 sat and the note. Each proof covers the role's key at …/0/0; with the account xpub, a non-hardened child
// private key reveals the account, so it proves control of the whole per-escrow account.

export const GEN2_POSSESSION_NOTE = 'Sails key possession proof - moves no funds'
const POSSESSION_HEADER = 'Sails escrow key possession v2'
const DESTINATION_HEADER = 'Sails escrow payout destination v1'
const PROOF_VALUE = 1n
const CHALLENGE = /^[0-9a-f]{64}$/
const TXID = /^[0-9a-f]{64}$/
const NETWORKS = ['mainnet', 'testnet', 'regtest', 'signet']

export interface Gen2PossessionFields {
  network: Net
  escrowId: string
  role: Gen2Role
  /** The node's single-use nonce for this escrow, policy version, role and key. */
  challenge: string
}

/**
 * The node's challenge store: issued for (escrow, role) with a short expiry, consumed atomically once. Return true
 * only for an unexpired, unused challenge issued for exactly this escrow and role.
 */
export type ConsumeGen2PossessionChallenge = (f: Gen2PossessionFields) => boolean | Promise<boolean>

/** The role's proof key (…/0/0) and a leaf it sits in, always from the escrow's registered policy. */
function proofKey(escrow: Gen2Escrow, role: string): { key: string; leaf: string } {
  if (role === 'BUYER') return { key: escrow.derivedKeys.buyer[0], leaf: escrow.leaves.buyerSeller }
  if (role === 'SELLER') return { key: escrow.derivedKeys.seller[0], leaf: escrow.leaves.buyerSeller }
  const n = ['ARBITER_1', 'ARBITER_2', 'ARBITER_3'].indexOf(role)
  if (n >= 0) return { key: escrow.derivedKeys.arbiters[n][0], leaf: escrow.leaves.buyerQuorum }
  throw new Error('gen2 proof: unknown role')
}

const policyVersionOf = (escrow: Gen2Escrow) => escrow.descriptor.slice(escrow.descriptor.lastIndexOf('#') + 1)

function commonLines(network: string, escrowId: string, escrow: Gen2Escrow, role: string): string[] {
  const { key } = proofKey(escrow, role)
  if (!NETWORKS.includes(network)) throw new Error('gen2 proof: unknown network')
  if (!escrowId || /\s/.test(escrowId)) throw new Error('gen2 proof: escrowId required')
  return [`network: ${network}`, `escrow: ${escrowId}`, `policy: ${policyVersionOf(escrow)}`, `role: ${role}`, `key: ${key}`]
}

export function gen2PossessionMessage(f: Gen2PossessionFields, escrow: Gen2Escrow): string {
  const lines = commonLines(f.network, f.escrowId, escrow, f.role)
  if (!CHALLENGE.test(f.challenge)) throw new Error('gen2 possession: challenge must be 32-byte hex')
  return [POSSESSION_HEADER, 'purpose: register this key for this escrow only', ...lines, `challenge: ${f.challenge}`].join('\n')
}

const utf8 = (s: string) => new TextEncoder().encode(s)

function taggedHash(tag: string, msg: Uint8Array): Uint8Array {
  const t = sha256(utf8(tag))
  return sha256(Uint8Array.from([...t, ...t, ...msg]))
}

/** BIP-341 tapleaf hash, leaf version 0xc0 (Gen-2 leaves are well under 253 bytes). */
export function gen2TapleafHash(script: Uint8Array): Uint8Array {
  if (script.length >= 253) throw new Error('gen2 leaf: script too long for a one-byte length')
  return taggedHash('TapLeaf', Uint8Array.from([0xc0, script.length, ...script]))
}

function virtualRequest(message: string, note: string, escrow: Pick<Gen2Escrow, 'outputScript'>) {
  const noteBytes = utf8(note)
  if (noteBytes.length > 80) throw new Error('gen2 proof: note longer than 80 bytes')
  const toSpend = new bitcoin.Transaction()
  toSpend.version = 0
  toSpend.addInput(new Uint8Array(32), 0xffffffff, 0, bitcoin.script.compile([bitcoin.opcodes.OP_0, taggedHash('BIP0322-signed-message', utf8(message))]))
  toSpend.addOutput(hexToBytes(escrow.outputScript), PROOF_VALUE)
  const toSign = new bitcoin.Transaction()
  toSign.version = 2
  toSign.addInput(toSpend.getHash(), 0, 0xfffffffd)
  toSign.addOutput(bitcoin.script.compile([bitcoin.opcodes.OP_RETURN, noteBytes]), 0n)
  return { toSign, input: { txid: toSpend.getId(), vout: 0, valueSats: Number(PROOF_VALUE), sequence: 0xfffffffd, keypathSuffix: '/0/0' }, opReturnNote: note }
}

function verifyVirtual(toSign: bitcoin.Transaction, escrow: Gen2Escrow, role: string, signatureHex: string): boolean {
  if (!/^[0-9a-f]{128}$/.test(String(signatureHex))) return false
  const { key, leaf } = proofKey(escrow, role)
  const sighash = toSign.hashForWitnessV1(0, [hexToBytes(escrow.outputScript)], [PROOF_VALUE], bitcoin.Transaction.SIGHASH_DEFAULT, gen2TapleafHash(hexToBytes(leaf)))
  return ecc.verifySchnorr(sighash, hexToBytes(key), hexToBytes(signatureHex))
}

/**
 * What the role's device signs: one input (txid/vout/value; keypath suffix `/0/0` under the role's per-escrow account)
 * and one OP_RETURN output carrying GEN2_POSSESSION_NOTE; version 2, locktime 0. The leaf is the bilateral one for a
 * party and the buyer's quorum leaf for an operator.
 */
export function gen2PossessionRequest(f: Gen2PossessionFields, escrow: Gen2Escrow) {
  return virtualRequest(gen2PossessionMessage(f, escrow), GEN2_POSSESSION_NOTE, escrow)
}

/**
 * Verifies a role's possession proof against the escrow's registered policy. Key and leaf come from the escrow by
 * role, never from the caller; only a 64-byte SIGHASH_DEFAULT signature is accepted; the challenge is consumed only
 * after the signature verifies. Never throws; false on any mismatch.
 */
export async function verifyGen2KeyPossession(f: Gen2PossessionFields, signatureHex: string, escrow: Gen2Escrow, consumeChallenge: ConsumeGen2PossessionChallenge): Promise<boolean> {
  try {
    if (!verifyVirtual(gen2PossessionRequest(f, escrow).toSign, escrow, f.role, signatureHex)) return false
    return (await consumeChallenge(f)) === true
  } catch {
    return false
  }
}

// ---------------------------------------------------------------------------------------------------------------
// Key registration proof (version-2 policies, no account xpub). The ten keys arrive before the policy exists, so each
// key proves possession on its own one-key leaf: tr(H_c/0/0, {pk(KEY)}), where H_c is the point H with chain code
// sha256 of a public tag naming network, escrow, role and slot. H_c stays unspendable (public tweak of H), the leaf
// differs from every real escrow leaf, and the 1-sat prevout is virtual and unique per escrow, role and slot, so the
// signature verifies on no real leaf and spends nothing. The verifier rebuilds H_c, the leaf and the virtual
// transaction from the fields alone, never from the request. Hardware signers that only sign registered BIP-388
// policies cannot sign this leaf; they keep the account-xpub registration.

export const GEN2_KEY_PROOF_NOTE = 'Sails key registration proof - moves no funds'
const KEY_PROOF_HEADER = 'Sails escrow key registration v1'
const XONLY_KEY = /^[0-9a-f]{64}$/

export interface Gen2KeyProofFields {
  network: Net
  escrowId: string
  role: Gen2Role
  /** The key's branch in its leaves: 0 (bilateral / buyer quorum) or 2 (arbitral / seller quorum). */
  slot: 0 | 2
  /** The x-only key being registered. */
  key: string
  challenge: string
}

export type ConsumeGen2KeyProofChallenge = (f: Gen2KeyProofFields) => boolean | Promise<boolean>

function keyProofLeaf(f: Gen2KeyProofFields) {
  if (!NETWORKS.includes(f.network)) throw new Error('gen2 key proof: unknown network')
  if (!f.escrowId || /\s/.test(f.escrowId)) throw new Error('gen2 key proof: escrowId required')
  if (!(f.role in PLACEHOLDER)) throw new Error('gen2 key proof: unknown role')
  if (f.slot !== 0 && f.slot !== 2) throw new Error('gen2 key proof: slot must be 0 or 2')
  if (!XONLY_KEY.test(String(f.key))) throw new Error('gen2 key proof: key must be 32-byte x-only hex')
  if (!CHALLENGE.test(String(f.challenge))) throw new Error('gen2 key proof: challenge must be 32-byte hex')
  const n = netOf(f.network)
  const tag = `${KEY_PROOF_HEADER}|${n}|${f.escrowId}|${f.role}|${f.slot}`
  const hc = new HDKey({ publicKey: NUMS_H, chainCode: sha256(utf8(tag)), versions: versions(n) })
  const internal = hc.deriveChild(0).deriveChild(0).publicKey!.subarray(1)
  const leaf = bitcoin.script.compile([hexToBytes(f.key), bitcoin.opcodes.OP_CHECKSIG])
  const out = bitcoin.payments.p2tr({ internalPubkey: internal, scriptTree: { output: leaf }, network: btcNet(n) })
  return { internalXpub: hc.publicExtendedKey, internalKey: bytesToHex(internal), leaf, outputScript: bytesToHex(out.output!) }
}

export function gen2KeyProofMessage(f: Gen2KeyProofFields): string {
  keyProofLeaf(f)
  return [KEY_PROOF_HEADER, 'purpose: register this key for this escrow, role and slot only',
    `network: ${f.network}`, `escrow: ${f.escrowId}`, `role: ${f.role}`, `slot: ${f.slot}`, `key: ${f.key}`, `challenge: ${f.challenge}`].join('\n')
}

/**
 * What the key holder signs: the BIP-322-shaped virtual transaction paying 1 sat to the one-key proof output, signed on
 * its only leaf (script path). `descriptor` is that output as a signer imports it (the holder swaps in its own key).
 */
export function gen2KeyProofRequest(f: Gen2KeyProofFields) {
  const p = keyProofLeaf(f)
  const req = virtualRequest(gen2KeyProofMessage(f), GEN2_KEY_PROOF_NOTE, p)
  return {
    ...req,
    input: { ...req.input, keypathSuffix: `/${f.slot}/0` },
    leaf: bytesToHex(p.leaf), outputScript: p.outputScript, internalKey: p.internalKey, internalXpub: p.internalXpub,
    descriptor: `tr(${p.internalKey},pk(${f.key}))`,
  }
}

/** The key registration proof as a ready-to-sign PSBT (one input on the one-key leaf, key origin `<path>/<slot>/0`). */
export function gen2KeyProofPsbt(f: Gen2KeyProofFields, origin: { fingerprint: string; path: string }): string {
  const p = keyProofLeaf(f)
  const fingerprint = hexToBytes(String(origin?.fingerprint))
  const base = String(origin?.path).replace(/\/$/, '')
  if (fingerprint.length !== 4 || !/^m(\/\d+['h]?)*$/.test(base)) throw new Error('gen2 key proof: bad key origin')
  const net = btcNet(netOf(f.network))
  const redeemed = bitcoin.payments.p2tr({ internalPubkey: hexToBytes(p.internalKey), scriptTree: { output: p.leaf }, redeem: { output: p.leaf, redeemVersion: 0xc0 }, network: net })
  const { toSign } = virtualRequest(gen2KeyProofMessage(f), GEN2_KEY_PROOF_NOTE, p)
  const psbt = new bitcoin.Psbt({ network: net })
  psbt.setVersion(2)
  psbt.setLocktime(0)
  psbt.addInput({
    hash: toSign.ins[0].hash, index: 0, sequence: toSign.ins[0].sequence,
    witnessUtxo: { script: hexToBytes(p.outputScript), value: PROOF_VALUE },
    tapInternalKey: hexToBytes(p.internalKey),
    tapMerkleRoot: redeemed.hash!,
    tapLeafScript: [{ leafVersion: 0xc0, script: p.leaf, controlBlock: redeemed.witness![redeemed.witness!.length - 1] }],
    tapBip32Derivation: [{ masterFingerprint: fingerprint, path: `${base}/${f.slot}/0`, pubkey: hexToBytes(f.key), leafHashes: [gen2TapleafHash(p.leaf)] }],
  })
  psbt.addOutput({ script: toSign.outs[0].script, value: 0n })
  return psbt.toBase64()
}

/** The digest a key registration proof signs (script path, its one-key leaf), rebuilt from the fields alone. Throws on bad fields. */
export function gen2KeyProofSighash(f: Gen2KeyProofFields): Uint8Array {
  const p = keyProofLeaf(f)
  const { toSign } = virtualRequest(gen2KeyProofMessage(f), GEN2_KEY_PROOF_NOTE, p)
  return toSign.hashForWitnessV1(0, [hexToBytes(p.outputScript)], [PROOF_VALUE], bitcoin.Transaction.SIGHASH_DEFAULT, gen2TapleafHash(p.leaf))
}

/** Whether `signatureHex` is the key's proof for these fields; checks the signature only (no challenge). Never throws. */
export function gen2KeyProofSignatureValid(f: Gen2KeyProofFields, signatureHex: string): boolean {
  try {
    if (!/^[0-9a-f]{128}$/.test(String(signatureHex))) return false
    return ecc.verifySchnorr(gen2KeyProofSighash(f), hexToBytes(f.key), hexToBytes(signatureHex))
  } catch {
    return false
  }
}

/** Verifies a key registration proof from its fields alone; the challenge is consumed only after the signature verifies. Never throws. */
export async function verifyGen2KeyProof(f: Gen2KeyProofFields, signatureHex: string, consumeChallenge: ConsumeGen2KeyProofChallenge): Promise<boolean> {
  try {
    if (!gen2KeyProofSignatureValid(f, signatureHex)) return false
    return (await consumeChallenge(f)) === true
  } catch {
    return false
  }
}

/**
 * A party's authorization of its payout address for one funded outpoint of one escrow. Signed once on the party's own
 * device with its escrow key; anyone holding the policy re-verifies it, so the node is never its only source. It can
 * not be changed: an authorized address is final for that outpoint.
 */
export interface Gen2DestinationFields {
  network: Net
  escrowId: string
  role: 'BUYER' | 'SELLER'
  funded: { txid: string; vout: number }
  address: string
}

export function gen2DestinationMessage(f: Gen2DestinationFields, escrow: Gen2Escrow): string {
  if (f.role !== 'BUYER' && f.role !== 'SELLER') throw new Error('gen2 destination: role must be BUYER or SELLER')
  const lines = commonLines(f.network, f.escrowId, escrow, f.role)
  if (!TXID.test(String(f.funded?.txid)) || !Number.isInteger(f.funded?.vout) || f.funded.vout < 0) throw new Error('gen2 destination: bad funded outpoint')
  let script: Uint8Array
  try {
    script = bitcoin.address.toOutputScript(String(f.address), btcNet(f.network))
  } catch {
    throw new Error('gen2 destination: the address is not valid for the escrow\'s network')
  }
  if (bytesToHex(script) === escrow.outputScript) throw new Error('gen2 destination: the escrow cannot pay itself')
  return [DESTINATION_HEADER, 'purpose: pay this escrow\'s funds only to this address; it cannot be changed', ...lines, `funded: ${f.funded.txid}:${f.funded.vout}`, `address: ${f.address}`].join('\n')
}

/** What the party's device signs; its OP_RETURN note shows the address, for the party to read on the device. */
export function gen2DestinationRequest(f: Gen2DestinationFields, escrow: Gen2Escrow) {
  return virtualRequest(gen2DestinationMessage(f, escrow), `Sails payout to ${f.address}`, escrow)
}

/** Verifies a destination authorization against the escrow's policy. Never throws; false on any mismatch. */
export function verifyGen2Destination(f: Gen2DestinationFields, signatureHex: string, escrow: Gen2Escrow): boolean {
  try {
    return verifyVirtual(gen2DestinationRequest(f, escrow).toSign, escrow, f.role, signatureHex)
  } catch {
    return false
  }
}

const INPUT_CHARSET = '0123456789()[],\'/*abcdefgh@:$%{}IJKLMNOPQRSTUVWXYZ&+-.;<=>?!^_|~ijklmnopqrstuvwxyzABCDEFGH`#"\\ '
const CHECKSUM_CHARSET = 'qpzry9x8gf2tvdw0s3jn54khce6mua7l'
const GENERATORS = [0xf5dee51989n, 0xa9fdca3312n, 0x1bab10e32dn, 0x3706b1677an, 0x644d626ffdn]

function polymod(c: bigint, val: number): bigint {
  const c0 = c >> 35n
  let next = ((c & 0x7ffffffffn) << 5n) ^ BigInt(val)
  GENERATORS.forEach((g, i) => { if ((c0 >> BigInt(i)) & 1n) next ^= g })
  return next
}

/** BIP-380 descriptor checksum (8 characters). */
export function descriptorChecksum(descriptor: string): string {
  let c = 1n
  let cls = 0
  let count = 0
  for (const ch of descriptor) {
    const pos = INPUT_CHARSET.indexOf(ch)
    if (pos === -1) throw new Error(`descriptor: invalid character ${JSON.stringify(ch)}`)
    c = polymod(c, pos & 31)
    cls = cls * 3 + (pos >> 5)
    if (++count === 3) { c = polymod(c, cls); cls = 0; count = 0 }
  }
  if (count > 0) c = polymod(c, cls)
  for (let i = 0; i < 8; i++) c = polymod(c, 0)
  c ^= 1n
  return Array.from({ length: 8 }, (_, j) => CHECKSUM_CHARSET[Number((c >> BigInt(5 * (7 - j))) & 31n)]).join('')
}

/**
 * A ready-to-sign PSBT for a possession or destination proof, built from the verified public policy and the signer's
 * own key origin (from its recovery file): what a signer such as Bitcoin Core processes. `request` is what the node's
 * challenge or destination route returned (message and OP_RETURN note); the transaction is the one the node verifies.
 * The proof key is the role's …/0/0 in the bilateral leaf (parties) or the buyer's quorum leaf (arbiters).
 */
export function gen2ProofPsbt(p: Gen2PublicPolicy, network: Gen2Net, role: Gen2Role, request: { message: string; opReturnNote: string }, origin: { fingerprint: string; path: string }): string {
  const check = verifyGen2PublicPolicy(p, network)
  if (!check.ok) throw new Error(`gen2 public policy: ${check.reason}`)
  const pick = OWN_KEYS[role]
  if (!pick) throw new Error('gen2 proof: unknown role')
  const fingerprint = hexToBytes(String(origin?.fingerprint))
  const base = String(origin?.path).replace(/\/$/, '')
  if (fingerprint.length !== 4 || !/^m(\/\d+['h]?)*$/.test(base)) throw new Error('gen2 proof: bad key origin')
  const net = btcNet(netOf(network))
  const leaf = hexToBytes(role === 'BUYER' || role === 'SELLER' ? p.leaves.buyerSeller : p.leaves.buyerQuorum)
  const redeemed = bitcoin.payments.p2tr({
    internalPubkey: hexToBytes(p.internalKey),
    scriptTree: [{ output: hexToBytes(p.leaves.buyerSeller) }, [{ output: hexToBytes(p.leaves.buyerQuorum) }, { output: hexToBytes(p.leaves.sellerQuorum) }]],
    redeem: { output: leaf, redeemVersion: 0xc0 },
    network: net,
  })
  const { toSign } = virtualRequest(request.message, request.opReturnNote, p)
  const psbt = new bitcoin.Psbt({ network: net })
  psbt.setVersion(2)
  psbt.setLocktime(0)
  psbt.addInput({
    hash: toSign.ins[0].hash, index: 0, sequence: toSign.ins[0].sequence,
    witnessUtxo: { script: hexToBytes(p.outputScript), value: PROOF_VALUE },
    tapInternalKey: hexToBytes(p.internalKey),
    tapMerkleRoot: redeemed.hash!,
    tapLeafScript: [{ leafVersion: 0xc0, script: leaf, controlBlock: redeemed.witness![redeemed.witness!.length - 1] }],
    tapBip32Derivation: [{ masterFingerprint: fingerprint, path: `${base}/0/0`, pubkey: hexToBytes(pick(p.derivedKeys)[0]), leafHashes: [gen2TapleafHash(leaf)] }],
  })
  psbt.addOutput({ script: toSign.outs[0].script, value: 0n })
  return psbt.toBase64()
}

/** The proof messages read only the leaf keys, the leaves, the output and the policy id; the descriptor stands only for that id here. */
const proofViewOf = (p: Gen2PublicPolicy): Gen2Escrow => ({
  descriptor: `#${p.policyVersion}`, address: p.address, outputScript: p.outputScript, internalKey: p.internalKey, leaves: p.leaves, derivedKeys: { ...p.derivedKeys, internal: p.internalKey },
})

/** gen2PossessionMessage() from the public policy (no account key); the same text the node verifies. */
export function gen2PublicPossessionMessage(f: Gen2PossessionFields, p: Gen2PublicPolicy): string {
  return gen2PossessionMessage(f, proofViewOf(p))
}

/** gen2DestinationMessage() from the public policy (no account key); the same text the node verifies. */
export function gen2PublicDestinationMessage(f: Gen2DestinationFields, p: Gen2PublicPolicy): string {
  return gen2DestinationMessage(f, proofViewOf(p))
}

/**
 * verifyGen2Destination() from the public policy alone: whether the role signed this payout address for this funded
 * outpoint. Lets any signer check who a spend pays without the node's word for it.
 */
export function verifyGen2PublicDestination(f: Gen2DestinationFields, signatureHex: string, p: Gen2PublicPolicy): boolean {
  return verifyGen2Destination(f, signatureHex, proofViewOf(p))
}

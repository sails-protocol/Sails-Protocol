/**
 * @satsails/p2p-trading-sdk — Generation-2 BTC escrow output (RFC-024 amendment 1, candidate; not a live rail).
 *
 * Rebuilds, from public data only, the Taproot output a third-party wallet can sign. Three tapscript leaves:
 * buyer+seller (`multi_a(2,B,S)`), and for an arbitral decision the winning party plus any 2 of the 3 arbiter
 * operators (`and_v(v:pk(B),multi_a(2,A1,A2,A3))`, same with S). Every leaf needs the buyer or the seller; the
 * arbiters alone never spend, and losing one operator still leaves a quorum. No timelock. The internal key nobody can
 * spend with differs per escrow: H + rG, with H the BIP-341 NUMS point and `r` a public per-escrow value.
 * The output descriptor (with its BIP-380 checksum) is what the person keeps with their wallet or backup before
 * any deposit; with it and their seed they recover the escrow without the node. Keys are 32-byte x-only hex,
 * one per escrow; no extended key, fingerprint or path is ever needed here.
 */
import * as bitcoin from 'bitcoinjs-lib'
import * as ecc from '@bitcoinerlab/secp256k1'
import { normalizeBitcoinNetwork } from '@satsails/p2p-schemas'
import { bytesToHex, hexToBytes } from '../encoding'
import type { EscrowKeyNetwork } from './escrow-key-derivation'

bitcoin.initEccLib(ecc)

/** BIP-341 NUMS point H, compressed. */
const NUMS_H = hexToBytes('0250929b74c1a04954b78b4b6035e97a5e078a5a0f28ec96d547bfee9ace803ac0')

export interface Gen2EscrowKeys {
  buyer: string
  seller: string
  /** The three arbiter operators' keys for this escrow, in the order the descriptor lists them. */
  arbiters: [string, string, string]
}

export interface Gen2Escrow {
  internalKey: string
  /** Output descriptor with checksum, public keys only. */
  descriptor: string
  address: string
  leaves: { buyerSeller: string; buyerQuorum: string; sellerQuorum: string }
}

const XONLY = /^[0-9a-f]{64}$/

function multiA(k1: Uint8Array, k2: Uint8Array): Uint8Array {
  return bitcoin.script.compile([k1, bitcoin.opcodes.OP_CHECKSIG, k2, bitcoin.opcodes.OP_CHECKSIGADD, bitcoin.opcodes.OP_2, bitcoin.opcodes.OP_NUMEQUAL])
}

/** Miniscript `and_v(v:pk(P),multi_a(2,A1,A2,A3))` as tapscript. */
function partyAndQuorum(p: Uint8Array, [a1, a2, a3]: Uint8Array[]): Uint8Array {
  const o = bitcoin.opcodes
  return bitcoin.script.compile([p, o.OP_CHECKSIGVERIFY, a1, o.OP_CHECKSIG, a2, o.OP_CHECKSIGADD, a3, o.OP_CHECKSIGADD, o.OP_2, o.OP_NUMEQUAL])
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

/** Builds the escrow from the five escrow keys and its public per-escrow value `r` (32-byte hex). Throws on bad input. */
export function buildGen2Escrow(keys: Gen2EscrowKeys, rHex: string, network: EscrowKeyNetwork): Gen2Escrow {
  if (!Array.isArray(keys.arbiters) || keys.arbiters.length !== 3) throw new Error('gen2 escrow: exactly three arbiter keys')
  const ks = [keys.buyer, keys.seller, ...keys.arbiters].map((k) => String(k).toLowerCase())
  if (!ks.every((k) => XONLY.test(k) && ecc.isXOnlyPoint(hexToBytes(k)))) throw new Error('gen2 escrow: keys must be 32-byte x-only points')
  if (new Set(ks).size !== 5) throw new Error('gen2 escrow: the five keys must differ')
  const r = hexToBytes(rHex.toLowerCase())
  if (r.length !== 32 || !ecc.isPrivate(r)) throw new Error('gen2 escrow: r must be a valid 32-byte scalar')
  const point = ecc.pointAdd(NUMS_H, ecc.pointFromScalar(r, true)!, true)
  if (!point) throw new Error('gen2 escrow: invalid internal key')
  const internal = point.subarray(1)
  const [B, S, ...A] = ks.map(hexToBytes)
  const leaves = { buyerSeller: multiA(B, S), buyerQuorum: partyAndQuorum(B, A), sellerQuorum: partyAndQuorum(S, A) }
  const normalized = normalizeBitcoinNetwork(network)
  const net = normalized === 'mainnet' ? bitcoin.networks.bitcoin : normalized === 'regtest' ? bitcoin.networks.regtest : bitcoin.networks.testnet
  const payment = bitcoin.payments.p2tr({
    internalPubkey: internal,
    scriptTree: [{ output: leaves.buyerSeller }, [{ output: leaves.buyerQuorum }, { output: leaves.sellerQuorum }]],
    network: net,
  })
  const [b, s, a1, a2, a3] = ks
  const quorum = `multi_a(2,${a1},${a2},${a3})`
  const body = `tr(${bytesToHex(internal)},{multi_a(2,${b},${s}),{and_v(v:pk(${b}),${quorum}),and_v(v:pk(${s}),${quorum})}})`
  return {
    internalKey: bytesToHex(internal),
    descriptor: `${body}#${descriptorChecksum(body)}`,
    address: payment.address!,
    leaves: { buyerSeller: bytesToHex(leaves.buyerSeller), buyerQuorum: bytesToHex(leaves.buyerQuorum), sellerQuorum: bytesToHex(leaves.sellerQuorum) },
  }
}

/** True only when the address is exactly the escrow these public inputs build. Never throws. */
export function verifyGen2EscrowAddress(keys: Gen2EscrowKeys, rHex: string, network: EscrowKeyNetwork, address: string): boolean {
  try {
    return buildGen2Escrow(keys, rHex, network).address === address
  } catch {
    return false
  }
}

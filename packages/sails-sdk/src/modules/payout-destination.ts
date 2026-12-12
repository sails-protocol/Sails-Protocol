/**
 * Party-signed payout destination record (`sails-payout-destination-v1`), signed on the client with the private key of
 * the party's 2-of-3 escrow key. Same bytes as the server (src/modules/open-settlement/payout-destination.ts); a fixed
 * vector in tests/payoutDestination.test.ts holds the two equal.
 *   digest = sha256(sha256(TAG) || sha256(TAG) || utf8(join(fields, 0x1f)))   (tagged hash: the key also signs sighashes)
 *   signature = ECDSA secp256k1 over digest, 64-byte compact, low-S, hex
 * Sign the record for the destination the participant chose and confirmed, never one the node proposes.
 */
import { secp256k1 } from '@noble/curves/secp256k1.js'
import { sha256 } from '@noble/hashes/sha2.js'
import { bytesToHex, concatBytes, hexToBytes, utf8ToBytes } from '@noble/hashes/utils.js'

export type PayoutRole = 'BUYER' | 'SELLER'
export type PayoutNetwork = 'mainnet' | 'testnet' | 'regtest'

export interface PayoutDestinationFields {
  /** The commitment pair digest of the escrow (as the escrow read returns it). */
  commitmentDigest: string
  escrowId: string
  role: PayoutRole
  /** The exact address the participant's share is paid to. */
  destination: string
  network: PayoutNetwork
}

const TAG = sha256(utf8ToBytes('sails/payout-destination/v1'))
// eslint-disable-next-line no-control-regex
const CONTROL = /[\x00-\x1f\x7f]/

export function canonicalizePayoutDestination(f: PayoutDestinationFields): string {
  const parts = ['sails-payout-destination-v1', f.commitmentDigest, f.escrowId, f.role, f.destination, f.network]
  if (!parts.every((p) => typeof p === 'string' && p.length > 0 && !CONTROL.test(p))) throw new Error('payout destination: malformed field')
  if (f.role !== 'BUYER' && f.role !== 'SELLER') throw new Error('payout destination: role must be BUYER or SELLER')
  if (!['mainnet', 'testnet', 'regtest'].includes(f.network)) throw new Error('payout destination: unknown network')
  return parts.join('\x1f')
}

export function payoutDestinationDigest(f: PayoutDestinationFields): Uint8Array {
  return sha256(concatBytes(TAG, TAG, utf8ToBytes(canonicalizePayoutDestination(f))))
}

/** Signs the record with the escrow private key (32 bytes). Returns the hex signature the server expects. */
export function signPayoutDestination(f: PayoutDestinationFields, escrowPrivateKey: Uint8Array): string {
  return bytesToHex(secp256k1.sign(payoutDestinationDigest(f), escrowPrivateKey, { prehash: false }))
}

/** Verifies a record under a 33-byte compressed public key (hex). Never throws. */
export function verifyPayoutDestination(f: PayoutDestinationFields, signatureHex: string, pubkeyHex: string): boolean {
  try {
    if (!/^[0-9a-f]{128}$/.test(signatureHex) || !/^0[23][0-9a-f]{64}$/.test(pubkeyHex)) return false
    return secp256k1.verify(hexToBytes(signatureHex), payoutDestinationDigest(f), hexToBytes(pubkeyHex), { prehash: false, lowS: true })
  } catch {
    return false
  }
}

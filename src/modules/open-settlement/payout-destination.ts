/**
 * Party-signed payout destination record (`sails-payout-destination-v1`). Before a new MULTISIG escrow's deposit
 * address is committed, each party signs, with the private key of the 2-of-3 public key it submits, where its share is
 * paid: { commitmentDigest, escrowId, role, destination, network }. The external arbiter signer checks every ruling
 * round against these records, so the node cannot choose the destination.
 *
 * Signed bytes: a BIP-340-style tagged hash, because the same key also signs transaction sighashes:
 *   digest = sha256(sha256(TAG) || sha256(TAG) || utf8(join(fields, 0x1f)))
 * Signature: ECDSA secp256k1 over `digest`, 64-byte compact, low-S, hex. Mirrored by the SDK
 * (packages/sails-sdk/src/modules/payout-destination.ts); tests/payoutDestination.test.ts holds a fixed vector.
 */
import { createHash } from 'crypto'
import * as ecc from 'tiny-secp256k1'
import * as bitcoin from 'bitcoinjs-lib'

export const PAYOUT_DESTINATION_DOMAIN = 'sails-payout-destination-v1' as const
export const PAYOUT_DESTINATION_TAG = 'sails/payout-destination/v1' as const

export type PayoutRole = 'BUYER' | 'SELLER'
export type PayoutNetwork = 'mainnet' | 'testnet' | 'regtest'

export interface PayoutDestinationFields {
  commitmentDigest: string
  escrowId: string
  role: PayoutRole
  destination: string
  network: PayoutNetwork
}

export interface SignedPayoutDestination extends PayoutDestinationFields {
  /** 33-byte compressed secp256k1 public key (hex) the record is signed with: the party's 2-of-3 key. */
  signerPubkey: string
  signature: string
}

// eslint-disable-next-line no-control-regex
const CONTROL = /[\x00-\x1f\x7f]/

export function canonicalizePayoutDestination(f: PayoutDestinationFields): string {
  const parts = [PAYOUT_DESTINATION_DOMAIN, f.commitmentDigest, f.escrowId, f.role, f.destination, f.network]
  if (!parts.every((p) => typeof p === 'string' && p.length > 0 && !CONTROL.test(p))) throw new Error('payout destination: malformed field')
  if (f.role !== 'BUYER' && f.role !== 'SELLER') throw new Error('payout destination: role must be BUYER or SELLER')
  if (!['mainnet', 'testnet', 'regtest'].includes(f.network)) throw new Error('payout destination: unknown network')
  return parts.join('\x1f')
}

export function payoutDestinationDigest(f: PayoutDestinationFields): Buffer {
  const tag = createHash('sha256').update(PAYOUT_DESTINATION_TAG).digest()
  return createHash('sha256').update(tag).update(tag).update(canonicalizePayoutDestination(f), 'utf8').digest()
}

/** True when `signatureHex` (compact, low-S) verifies over the record's digest under `pubkeyHex`. Never throws. */
export function verifyPayoutDestinationSignature(f: PayoutDestinationFields, signatureHex: string, pubkeyHex: string): boolean {
  try {
    if (!/^[0-9a-f]{128}$/.test(signatureHex) || !/^0[23][0-9a-f]{64}$/.test(pubkeyHex)) return false
    return ecc.verify(payoutDestinationDigest(f), Buffer.from(pubkeyHex, 'hex'), Buffer.from(signatureHex, 'hex'), true)
  } catch {
    return false
  }
}

const NETWORKS: Record<PayoutNetwork, bitcoin.Network> = {
  mainnet: bitcoin.networks.bitcoin, testnet: bitcoin.networks.testnet, regtest: bitcoin.networks.regtest,
}
const decodesOn = (address: string, network: bitcoin.Network): boolean => {
  try { bitcoin.address.toOutputScript(address, network); return true } catch { return false }
}

/**
 * The network an address belongs to by full decode, never by prefix (same rule as the SDK's
 * decodeBitcoinAddressNetwork): base58 test addresses decode on testnet and regtest and are reported as testnet;
 * only bech32 `bcrt1` is regtest.
 */
export function decodeAddressNetwork(address: string): PayoutNetwork | null {
  const onTestnet = decodesOn(address, NETWORKS.testnet)
  if (!onTestnet && decodesOn(address, NETWORKS.regtest)) return 'regtest'
  if (onTestnet) return 'testnet'
  if (decodesOn(address, NETWORKS.mainnet)) return 'mainnet'
  return null
}

/** Whether `destination` is payable on `network` (regtest also takes base58 test addresses). */
export function destinationFitsNetwork(destination: string, network: PayoutNetwork): boolean {
  const decoded = decodeAddressNetwork(destination)
  return decoded === network || (network === 'regtest' && decoded === 'testnet' && decodesOn(destination, NETWORKS.regtest))
}

/** Output script of a destination on its network; throws when it does not decode there. */
export function destinationScript(destination: string, network: PayoutNetwork): Buffer {
  return Buffer.from(bitcoin.address.toOutputScript(destination, NETWORKS[network]))
}

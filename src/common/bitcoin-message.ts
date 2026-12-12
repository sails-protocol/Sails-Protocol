/**
 * Bitcoin signed-message verification (BIP-137, P2WPKH only). It is what `account.sign()` of @tetherto/wdk-wallet-btc
 * produces for a BIP-84 account: 65 bytes in base64, a header byte 39..42, and the standard message envelope. Proof of
 * control of the key behind an address; it is not a transaction signature and cannot move funds.
 *
 * Deliberately narrow: bech32 v0 (P2WPKH) addresses of the stated network, compressed keys, a non-empty message of at most
 * 1000 bytes (length encoded as a Bitcoin CompactSize; a 341-byte message signed by the real WDK is in the tests). Anything else is `false`, never an exception, so a caller has exactly one refusal.
 */
import { secp256k1 } from '@noble/curves/secp256k1'
import { ripemd160 } from '@noble/hashes/ripemd160'
import { sha256 } from '@noble/hashes/sha256'
import * as bitcoin from 'bitcoinjs-lib'

export type MessageNetwork = 'mainnet' | 'testnet' | 'regtest'
const HRP: Record<MessageNetwork, string> = { mainnet: 'bc', testnet: 'tb', regtest: 'bcrt' }
const PREFIX = Buffer.from('\x18Bitcoin Signed Message:\n', 'latin1')
const P2WPKH_HEADER_BASE = 39 // 39 + recovery id (0..3)
const MAX_MESSAGE_BYTES = 1000

/** Bitcoin CompactSize for the lengths accepted here (< 0x10000). */
const compactSize = (n: number) => (n < 253 ? Buffer.from([n]) : Buffer.from([0xfd, n & 0xff, n >> 8]))

export function verifyBitcoinMessage(message: string, address: string, signatureBase64: string, network: MessageNetwork): boolean {
  try {
    const body = Buffer.from(message, 'utf8')
    const sig = Buffer.from(signatureBase64, 'base64')
    // Strict base64: a different encoding of the same bytes is not the signature that was produced.
    if (body.length === 0 || body.length > MAX_MESSAGE_BYTES || sig.length !== 65 || sig.toString('base64') !== signatureBase64) return false
    const recovery = sig[0]! - P2WPKH_HEADER_BASE
    if (recovery < 0 || recovery > 3) return false

    const decoded = bitcoin.address.fromBech32(address)
    if (decoded.prefix !== HRP[network] || decoded.version !== 0 || decoded.data.length !== 20) return false
    if (bitcoin.address.toBech32(Buffer.from(decoded.data), 0, decoded.prefix) !== address) return false // canonical lower-case only

    const digest = sha256(sha256(Buffer.concat([PREFIX, compactSize(body.length), body])))
    const publicKey = secp256k1.Signature.fromCompact(sig.subarray(1)).addRecoveryBit(recovery).recoverPublicKey(digest).toRawBytes(true)
    return Buffer.compare(Buffer.from(ripemd160(sha256(publicKey))), Buffer.from(decoded.data)) === 0
  } catch {
    return false
  }
}

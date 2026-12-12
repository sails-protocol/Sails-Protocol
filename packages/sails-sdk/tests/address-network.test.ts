/**
 * decodeBitcoinAddressNetwork(): the network comes from a full decode, never from the prefix (STG-001-C).
 * Addresses are built here from one fixed key with bitcoinjs-lib, so every positive vector is a real, checksummed
 * address of its network.
 */
import * as bitcoin from 'bitcoinjs-lib'
import * as ecc from '@bitcoinerlab/secp256k1'
import { secp256k1 } from '@noble/curves/secp256k1.js'
import { decodeBitcoinAddressNetwork } from '../src/modules/wallet-verification'

bitcoin.initEccLib(ecc)

const pubkey = Buffer.from(secp256k1.getPublicKey(Uint8Array.from(Buffer.alloc(32, 7)), true))
const xOnly = pubkey.subarray(1, 33)

function addressesOn(network: bitcoin.Network) {
  return {
    p2wpkh: bitcoin.payments.p2wpkh({ pubkey, network }).address!,
    p2tr: bitcoin.payments.p2tr({ internalPubkey: xOnly, network }).address!,
    p2pkh: bitcoin.payments.p2pkh({ pubkey, network }).address!,
    p2sh: bitcoin.payments.p2sh({ redeem: bitcoin.payments.p2wpkh({ pubkey, network }), network }).address!,
  }
}

const main = addressesOn(bitcoin.networks.bitcoin)
const test = addressesOn(bitcoin.networks.testnet)
const reg = addressesOn(bitcoin.networks.regtest)

describe("decodeBitcoinAddressNetwork", () => {
  it("reports mainnet for bc1q, bc1p, upper-case BC1, 1… and 3…", () => {
    expect(main.p2wpkh.startsWith('bc1q')).toBe(true)
    expect(main.p2tr.startsWith('bc1p')).toBe(true)
    for (const a of [main.p2wpkh, main.p2tr, main.p2wpkh.toUpperCase(), main.p2pkh, main.p2sh]) {
      expect(decodeBitcoinAddressNetwork(a)).toBe('mainnet')
    }
    expect(main.p2pkh.startsWith('1')).toBe(true)
    expect(main.p2sh.startsWith('3')).toBe(true)
  })

  it("reports testnet for tb1q, tb1p and the base58 test forms m…/n… and 2…", () => {
    for (const a of [test.p2wpkh, test.p2tr, test.p2pkh, test.p2sh]) {
      expect(decodeBitcoinAddressNetwork(a)).toBe('testnet')
    }
    expect(/^[mn]/.test(test.p2pkh)).toBe(true)
    expect(test.p2sh.startsWith('2')).toBe(true)
  })

  it("reports regtest only for bech32 bcrt1q and bcrt1p", () => {
    expect(decodeBitcoinAddressNetwork(reg.p2wpkh)).toBe('regtest')
    expect(decodeBitcoinAddressNetwork(reg.p2tr)).toBe('regtest')
  })

  it("reports a base58 regtest address as testnet, since the two networks share version bytes", () => {
    expect(reg.p2pkh).toBe(test.p2pkh)
    expect(decodeBitcoinAddressNetwork(reg.p2pkh)).toBe('testnet')
    expect(decodeBitcoinAddressNetwork(reg.p2sh)).toBe('testnet')
  })

  it("returns null for mixed case, bad checksum, empty, a valid prefix with an invalid body, and another coin", () => {
    const mixed = main.p2wpkh.slice(0, 6) + main.p2wpkh.slice(6).toUpperCase()
    const last = main.p2wpkh.slice(-1)
    const badChecksum = main.p2wpkh.slice(0, -1) + (last === 'q' ? 'p' : 'q')
    const badBase58 = test.p2pkh.slice(0, -1) + (test.p2pkh.endsWith('1') ? '2' : '1')
    const litecoin = bitcoin.payments.p2wpkh({ pubkey, network: { ...bitcoin.networks.bitcoin, bech32: 'ltc' } }).address!
    expect(litecoin.startsWith('ltc1')).toBe(true)
    for (const a of [mixed, badChecksum, badBase58, '', 'bc1qzzzzzzzz', 'tb1q', 'bcrt1qinvalid', litecoin]) {
      expect(decodeBitcoinAddressNetwork(a)).toBeNull()
    }
  })
})

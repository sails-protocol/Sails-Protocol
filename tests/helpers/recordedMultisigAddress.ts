/**
 * Test fixtures: give an escrow the deposit address its three keys derive (2-of-3 P2WSH over the sorted keys, on the
 * configured network), the value submitParticipantKey() records as multisigAddr. Derived independently of the
 * provider. A fixture that already sets multisigAddr (even null), or whose keys do not parse, is returned unchanged,
 * so it still reaches the provider's own refusal.
 */
import * as bitcoin from 'bitcoinjs-lib'

const NETWORKS: Record<string, bitcoin.Network> = {
  mainnet: bitcoin.networks.bitcoin, bitcoin: bitcoin.networks.bitcoin, testnet: bitcoin.networks.testnet, regtest: bitcoin.networks.regtest,
}

type Keyed = { buyerPubkey?: string | null; sellerPubkey?: string | null; arbiterPubkey?: string | null; multisigAddr?: string | null }

export function recordedAddress<T>(escrow: T): T {
  const e = escrow as T & Keyed
  if (!e || e.multisigAddr !== undefined) return escrow
  try {
    const pubkeys = [e.buyerPubkey, e.sellerPubkey, e.arbiterPubkey].map((hex) => Buffer.from(hex as string, 'hex')).sort(Buffer.compare)
    const network = NETWORKS[process.env.MULTISIG_NETWORK ?? 'testnet'] ?? bitcoin.networks.testnet
    const address = bitcoin.payments.p2wsh({ redeem: bitcoin.payments.p2ms({ m: 2, pubkeys, network }), network }).address
    return address ? { ...escrow, multisigAddr: address } : escrow
  } catch {
    return escrow
  }
}

/**
 * WDK BTC wallet in the browser (trial, Draft). Everything is lazy: the module loads only on the wallet screen.
 * The seed lives in this closure only; the server never sees it. Network defaults to regtest.
 */
import { EsploraClient } from './esploraClient'

export type BtcNetwork = 'regtest' | 'testnet' | 'bitcoin'

export async function createSeed(): Promise<string> {
  const { generateMnemonic } = await import('bip39')
  return generateMnemonic()
}

export async function isValidSeed(seed: string): Promise<boolean> {
  const { validateMnemonic } = await import('bip39')
  return validateMnemonic(seed)
}

async function open(seed: string, network: BtcNetwork, client: EsploraClient) {
  const { default: WalletManagerBtc } = await import('@tetherto/wdk-wallet-btc')
  const wallet = new WalletManagerBtc(seed, { network, bip: 84, client })
  return { wallet, account: await wallet.getAccount(0) }
}

/** The receiving address (public). */
export async function addressOf(seed: string, network: BtcNetwork, client: EsploraClient): Promise<string> {
  const { wallet, account } = await open(seed, network, client)
  try { return await account.getAddress() } finally { wallet.dispose() }
}

/** Signs the server's one-time challenge with the address key; proves control without moving any key. */
export async function proveControl(seed: string, network: BtcNetwork, client: EsploraClient, message: string) {
  const { wallet, account } = await open(seed, network, client)
  try {
    const signature = await account.sign(message)
    return { address: await account.getAddress(), signature, verified: await account.verify(message, signature) }
  } finally { wallet.dispose() }
}

export async function balanceOf(seed: string, network: BtcNetwork, client: EsploraClient): Promise<bigint> {
  const { wallet, account } = await open(seed, network, client)
  try { return await account.getBalance() } finally { wallet.dispose() }
}

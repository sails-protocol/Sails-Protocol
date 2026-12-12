/**
 * "Ver na blockchain" (#885): the link is built from the recorded hash, with no explorer API. Keyed by NETWORK, never
 * by asset (USDT alone does not say which explorer). Unlisted networks, regtest included, get no link. A link says
 * nothing about confirmation: that status comes from Sails' reconciliation.
 */
const EXPLORERS = new Map<string, { base: string; hash: RegExp }>([
  ['bitcoin', { base: 'https://mempool.space/tx/', hash: /^[0-9a-f]{64}$/i }],
  ['ethereum', { base: 'https://etherscan.io/tx/', hash: /^0x[0-9a-f]{64}$/i }],
  ['tron', { base: 'https://tronscan.org/#/transaction/', hash: /^[0-9a-f]{64}$/i }],
])

export function explorerTxUrl(network: string, txid: string | undefined): string | null {
  const explorer = EXPLORERS.get(network)
  return explorer && txid && explorer.hash.test(txid) ? explorer.base + txid : null
}

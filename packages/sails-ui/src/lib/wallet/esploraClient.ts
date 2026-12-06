/**
 * Esplora HTTP client for the WDK BTC module (IBtcClient shape). The WDK default is Electrum over TCP, which a browser
 * cannot open; the regtest rehearsal serves the Esplora API (docs/SAILS regtest compose). Reads only, plus broadcast.
 */
type Fetcher = (url: string, init?: RequestInit) => Promise<Response>

export interface EsploraAddress {
  chain_stats: { funded_txo_sum: number; spent_txo_sum: number }
  mempool_stats: { funded_txo_sum: number; spent_txo_sum: number }
}

export class EsploraClient {
  constructor(private readonly baseUrl: string, private readonly fetcher: Fetcher = (u, i) => fetch(u, i)) {}

  private async get<T>(path: string): Promise<T> {
    const res = await this.fetcher(`${this.baseUrl}${path}`)
    if (!res.ok) throw new Error(`esplora ${path} ${res.status}`)
    return (await res.json()) as T
  }

  async connect() {}
  async close() {}
  async reconnect() {}

  async getBalance(address: string) {
    const a = await this.get<EsploraAddress>(`/address/${address}`)
    return {
      confirmed: a.chain_stats.funded_txo_sum - a.chain_stats.spent_txo_sum,
      unconfirmed: a.mempool_stats.funded_txo_sum - a.mempool_stats.spent_txo_sum,
    }
  }

  async listUnspent(address: string) {
    const utxos = await this.get<{ txid: string; vout: number; value: number; status: { confirmed: boolean; block_height?: number } }[]>(`/address/${address}/utxo`)
    return utxos.map((u) => ({ tx_hash: u.txid, tx_pos: u.vout, value: u.value, height: u.status.confirmed ? (u.status.block_height ?? 0) : 0 }))
  }

  async getHistory(address: string) {
    const txs = await this.get<{ txid: string; status: { confirmed: boolean; block_height?: number } }[]>(`/address/${address}/txs`)
    return txs.map((t) => ({ tx_hash: t.txid, height: t.status.confirmed ? (t.status.block_height ?? 0) : 0 }))
  }

  async getBlockHeight() {
    return Number(await (await this.fetcher(`${this.baseUrl}/blocks/tip/height`)).text())
  }

  async getTransaction(txHash: string) {
    return await (await this.fetcher(`${this.baseUrl}/tx/${txHash}/hex`)).text()
  }

  async broadcast(rawTx: string) {
    const res = await this.fetcher(`${this.baseUrl}/tx`, { method: 'POST', body: rawTx })
    if (!res.ok) throw new Error(`esplora broadcast ${res.status}`)
    return (await res.text()).trim()
  }

  // shortcut: fixed 2 sat/vB in BTC/kB; a fresh regtest has no estimate (AUX2). Real fee source is the signing path (D1), not this client.
  async estimateFee(_blocks: number) {
    return 0.00002
  }
}

/** What the statement shows for one received transaction: TXID from the node, never from the page. */
export async function receivedTx(client: EsploraClient, address: string) {
  const [history, tip] = await Promise.all([client.getHistory(address), client.getBlockHeight()])
  return history.map((h) => ({ txid: h.tx_hash, confirmations: h.height > 0 ? tip - h.height + 1 : 0 }))
}

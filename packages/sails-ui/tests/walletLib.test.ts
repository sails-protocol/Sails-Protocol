import { EsploraClient, receivedTx } from '../src/lib/wallet/esploraClient'
import { decryptBackup, encryptBackup } from '../src/lib/wallet/backup'

const json = (body: unknown) => Promise.resolve(new Response(JSON.stringify(body), { status: 200 }))

describe("EsploraClient", () => {
  it("reads the balance from the node, confirmed and unconfirmed apart", async () => {
    const c = new EsploraClient('http://n', () => json({ chain_stats: { funded_txo_sum: 150000, spent_txo_sum: 50000 }, mempool_stats: { funded_txo_sum: 700, spent_txo_sum: 0 } }))
    expect(await c.getBalance('bcrt1qx')).toEqual({ confirmed: 100000, unconfirmed: 700 })
  })

  it("lists received transactions with confirmations counted from the node tip, never invented", async () => {
    const f = (url: string) => (url.endsWith('/txs') ? json([{ txid: 'aa', status: { confirmed: true, block_height: 98 } }, { txid: 'bb', status: { confirmed: false } }]) : Promise.resolve(new Response('100')))
    expect(await receivedTx(new EsploraClient('http://n', f), 'bcrt1qx')).toEqual([{ txid: 'aa', confirmations: 3 }, { txid: 'bb', confirmations: 0 }])
  })

  it("fails loudly when the node answers an error (the screen then says unavailable, not zero)", async () => {
    const c = new EsploraClient('http://n', () => Promise.resolve(new Response('x', { status: 500 })))
    await expect(c.getBalance('bcrt1qx')).rejects.toThrow('esplora')
  })
})

describe("seed backup", () => {
  it("round-trips with the right passphrase and refuses a wrong one", async () => {
    const blob = await encryptBackup('seed words here', 'p1')
    expect(blob).not.toContain('seed')
    expect(await decryptBackup(blob, 'p1')).toBe('seed words here')
    await expect(decryptBackup(blob, 'p2')).rejects.toThrow()
  })

  it("refuses a damaged backup", async () => {
    await expect(decryptBackup('abc', 'p1')).rejects.toThrow('backup format')
  })
})

// The pre-deploy check of migration 20261205120000 (scripts/db/predeploy-multisig-funds-check.js), with the database
// queries and the explorer simulated: no network, no database.
const { check, explorerFetcher } = require('../scripts/db/predeploy-multisig-funds-check.js')

type Escrow = { id: string; multisigAddr: string; txLockId: string | null }
type Rows = { others?: number; funded?: any[]; pending?: any[]; escrows?: Escrow[] }

function queryFor(rows: Rows) {
  return async (sql: string) => {
    if (sql.includes('pg_stat_activity')) return [{ n: rows.others ?? 0 }]
    if (sql.includes('escrow_pending_transactions')) return rows.pending ?? []
    // The address query: honours a txLockId filter if one is present, so dropping coverage of locked or settled escrows is visible.
    if (sql.includes('"multisigAddr" IS NOT NULL')) return (rows.escrows ?? []).filter((e) => !sql.includes('"txLockId" IS NULL') || e.txLockId === null)
    if (sql.includes('"status"::text = ANY')) return rows.funded ?? []
    throw new Error(`unexpected query: ${sql}`)
  }
}

const escrows: Escrow[] = [{ id: 'e1', multisigAddr: 'bcrt1qaddr1', txLockId: null }, { id: 'e2', multisigAddr: 'bcrt1qaddr2', txLockId: null }]

describe("pre-deploy MULTISIG funds check", () => {
  it("passes when the application is stopped, nothing is funded or pending, and the explorer lists no UTXO", async () => {
    const r = await check({ query: queryFor({ escrows }), fetchUtxos: async () => [] })
    expect(r).toEqual({ pass: true, failures: [], checkedAddresses: 2 })
  })

  it("fails on any UTXO at the address of an escrow without a recorded lock, confirmed or not", async () => {
    const r = await check({
      query: queryFor({ escrows }),
      fetchUtxos: async (a: string) => (a === 'bcrt1qaddr2' ? [{ txid: 'ab'.repeat(32), vout: 1, value: 100001, status: { confirmed: false } }] : []),
    })
    expect(r.pass).toBe(false)
    expect(r.failures).toEqual([`unregistered deposit ${'ab'.repeat(32)}:1 = 100001 sats at bcrt1qaddr2 (escrow e2)`])
  })

  it("a settled MULTISIG escrow with a stray UTXO fails", async () => {
    const settled: Escrow = { id: 'e-settled', multisigAddr: 'bcrt1qsettled', txLockId: 'cd'.repeat(32) }
    const r = await check({
      query: queryFor({ escrows: [...escrows, settled] }),
      fetchUtxos: async (a: string) => (a === 'bcrt1qsettled' ? [{ txid: 'ef'.repeat(32), vout: 0, value: 5000 }] : []),
    })
    expect(r.checkedAddresses).toBe(3)
    expect(r.failures).toEqual([`unregistered deposit ${'ef'.repeat(32)}:0 = 5000 sats at bcrt1qsettled (escrow e-settled)`])
  })

  it("fails, without a verdict of empty, when an explorer request errors", async () => {
    const r = await check({
      query: queryFor({ escrows }),
      fetchUtxos: async (a: string) => { if (a === 'bcrt1qaddr1') throw new Error('HTTP 503'); return [] },
    })
    expect(r.pass).toBe(false)
    expect(r.failures).toEqual(['explorer check failed for escrow e1 (bcrt1qaddr1): HTTP 503'])
  })

  it("fails when the explorer answers something that is not a UTXO list", async () => {
    const r = await check({ query: queryFor({ escrows: [escrows[0]] }), fetchUtxos: async () => ({ error: 'rate limited' }) })
    expect(r.failures).toEqual(['explorer answered a non-list for escrow e1 (bcrt1qaddr1)'])
  })

  it("fails while another client is connected (the application is not stopped)", async () => {
    const r = await check({ query: queryFor({ others: 1 }), fetchUtxos: async () => [] })
    expect(r.failures).toEqual(['1 other client connection(s) to the database: stop the application first'])
  })

  it("fails on a funded MULTISIG escrow and on a pending MULTISIG round", async () => {
    const r = await check({
      query: queryFor({ funded: [{ id: 'f1', status: 'EXPIRED' }], pending: [{ id: 'p1', kind: 'refund' }] }),
      fetchUtxos: async () => [],
    })
    expect(r.failures).toEqual(['funded MULTISIG escrow f1 (EXPIRED)', 'pending refund round on MULTISIG escrow p1'])
  })

  it("names the schema of every application table it reads", async () => {
    const asked: string[] = []
    await check({ query: async (sql: string) => { asked.push(sql); return queryFor({})(sql) }, fetchUtxos: async () => [] })
    const tables = asked.join(' ').match(/(?:FROM|JOIN) \S*"escrow\w*"/g) ?? []
    expect(tables).toHaveLength(4)
    for (const t of tables) expect(t).toMatch(/ public\."/)
  })

  it("asks the explorer for each address's UTXO list and treats a non-200 answer as a failure", async () => {
    const calls: string[] = []
    const ok = explorerFetcher('https://explorer.test/api/', 1000, async (url: string) => { calls.push(url); return { ok: true, json: async () => [] } })
    expect(await ok('bcrt1qaddr1')).toEqual([])
    expect(calls).toEqual(['https://explorer.test/api/address/bcrt1qaddr1/utxo'])
    const bad = explorerFetcher('https://explorer.test/api', 1000, async () => ({ ok: false, status: 429 }))
    await expect(bad('bcrt1qaddr1')).rejects.toThrow('HTTP 429')
  })
})

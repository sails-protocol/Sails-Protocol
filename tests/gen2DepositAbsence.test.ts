// Offer capacity L5: the explorer read behind a deposit absence fact. Conclusive only for a 2xx answer, for the address asked,
// with integer counts >= 0; anything else throws (nothing is recorded, the reservation stays). Never built on addressIsPaid or
// fetchAddressUtxos (the first turns a failure into "not paid", the second misses a deposit already spent).
import { readFileSync } from 'fs'
import { join } from 'path'

jest.mock('../src/config', () => ({
  config: { multisig: { explorerApiUrl: 'https://explorer.test/api', explorerRequestTimeoutMs: 1000 } },
}))
jest.mock('../src/common/database', () => ({ prisma: {} }))

import { fetchAddressActivity } from '../src/modules/open-settlement/gen2-deposit-absence'

const ADDR = 'bcrt1pexampleaddress'
const fetchMock = jest.fn()
beforeEach(() => { fetchMock.mockReset(); (global as any).fetch = fetchMock })
const answer = (status: number, body: unknown) => fetchMock.mockResolvedValue({ ok: status >= 200 && status < 300, status, json: async () => body })

describe("fetchAddressActivity: conclusive or it throws", () => {
  it("reads the confirmed and mempool counts of the address it asked for, from the address endpoint", async () => {
    answer(200, { address: ADDR, chain_stats: { tx_count: 0 }, mempool_stats: { tx_count: 2 } })
    await expect(fetchAddressActivity(ADDR)).resolves.toEqual({ chainTxCount: 0, mempoolTxCount: 2 })
    expect(fetchMock.mock.calls[0][0]).toBe(`https://explorer.test/api/address/${ADDR}`)
  })

  it("an explorer failure is never read as absence", async () => {
    answer(404, {})
    await expect(fetchAddressActivity(ADDR)).rejects.toThrow(/explorer returned 404/)
  })

  it("an answer for another address is refused", async () => {
    answer(200, { address: 'bcrt1psomeoneelse', chain_stats: { tx_count: 0 }, mempool_stats: { tx_count: 0 } })
    await expect(fetchAddressActivity(ADDR)).rejects.toThrow(/another address/)
  })

  it.each([
    ["missing chain stats", { address: ADDR, mempool_stats: { tx_count: 0 } }],
    ["negative count", { address: ADDR, chain_stats: { tx_count: -1 }, mempool_stats: { tx_count: 0 } }],
    ["fractional count", { address: ADDR, chain_stats: { tx_count: 0.5 }, mempool_stats: { tx_count: 0 } }],
    ["string count", { address: ADDR, chain_stats: { tx_count: '0' }, mempool_stats: { tx_count: 0 } }],
    ["null body", null],
  ])("a malformed body is refused (%s)", async (_label, body) => {
    answer(200, body)
    await expect(fetchAddressActivity(ADDR)).rejects.toThrow()
  })

  it("the module never reuses addressIsPaid or fetchAddressUtxos", () => {
    const src = readFileSync(join(__dirname, '../src/modules/open-settlement/gen2-deposit-absence.ts'), 'utf8')
    const code = src.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/.*$/gm, '')
    expect(code).not.toMatch(/addressIsPaid|fetchAddressUtxos/)
  })
})

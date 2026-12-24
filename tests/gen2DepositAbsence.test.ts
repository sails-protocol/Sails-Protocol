// Offer capacity L5: the explorer read behind a deposit absence fact. Conclusive only for a 2xx answer, for the address asked,
// with integer counts >= 0; anything else throws (nothing is recorded, the reservation stays). Never built on addressIsPaid or
// fetchAddressUtxos (the first turns a failure into "not paid", the second misses a deposit already spent).
import { readFileSync } from 'fs'
import { join } from 'path'

let mockConfig: any
const baseConfig = () => ({ multisig: { network: 'regtest', explorerApiUrl: 'https://explorer.test/api', explorerRequestTimeoutMs: 1000 }, features: {} })
jest.mock('../src/config', () => ({ get config() { return mockConfig } }))
const mockDb = {
  gen2EscrowPolicy: { findUnique: jest.fn() },
  gen2EscrowPublicPolicy: { findUnique: jest.fn() },
  $queryRaw: jest.fn(),
}
jest.mock('../src/common/database', () => ({ get prisma() { return mockDb } }))
jest.mock('../src/common/redis', () => ({ redis: {} }))
jest.mock('../src/common/logger', () => ({ childLogger: () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn() }) }))
jest.mock('../src/common/redis/atomic-consume', () => ({ atomicConsume: jest.fn() }))
const mockGenesis = jest.fn()
jest.mock('../src/modules/open-settlement/multisig.provider', () => ({
  fetchChainTipHeight: async () => 200,
  fetchBlockHashAtHeight: (h: number) => mockGenesis(h),
}))

import { fetchAddressActivity, recordGen2DepositAbsence } from '../src/modules/open-settlement/gen2-deposit-absence'
import { GEN2_SIGNET } from '../src/modules/open-settlement/gen2-gate'

const ADDR = 'bcrt1pexampleaddress'
const fetchMock = jest.fn()
beforeEach(() => {
  fetchMock.mockReset(); (global as any).fetch = fetchMock
  mockConfig = baseConfig()
  mockGenesis.mockReset(); mockDb.$queryRaw.mockReset(); mockDb.gen2EscrowPolicy.findUnique.mockReset(); mockDb.gen2EscrowPublicPolicy.findUnique.mockReset()
})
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

describe("recordGen2DepositAbsence: the policy's network and the explorer's chain are checked before any read", () => {
  const ESCROW = 'esc-absence-1'
  const policy = (network: string) => { mockDb.gen2EscrowPolicy.findUnique.mockResolvedValue(null); mockDb.gen2EscrowPublicPolicy.findUnique.mockResolvedValue({ address: ADDR, network }) }
  const signet = () => { mockConfig = { ...baseConfig(), multisig: { ...baseConfig().multisig, network: 'testnet' }, features: { gen2RehearsalNetwork: 'signet' } } }
  const nothingReadNorRecorded = () => { expect(fetchMock).not.toHaveBeenCalled(); expect(mockDb.$queryRaw).not.toHaveBeenCalled() }

  it("control, regtest: the policy is for the node's network, so the address is read and the fact recorded", async () => {
    policy('regtest')
    answer(200, { address: ADDR, chain_stats: { tx_count: 0 }, mempool_stats: { tx_count: 0 } })
    mockDb.$queryRaw.mockResolvedValue([{ id: 'fact-1' }])
    await expect(recordGen2DepositAbsence(ESCROW)).resolves.toEqual({ kind: 'RECORDED', id: 'fact-1', chainTxCount: 0, mempoolTxCount: 0 })
    expect(mockGenesis).not.toHaveBeenCalled() // regtest: no rehearsal chain to confirm
  })

  it("control, signet rehearsal: the explorer serves the public signet, so the address is read and the fact recorded", async () => {
    signet(); policy('signet'); mockGenesis.mockResolvedValue(GEN2_SIGNET.genesisHash)
    answer(200, { address: ADDR, chain_stats: { tx_count: 0 }, mempool_stats: { tx_count: 0 } })
    mockDb.$queryRaw.mockResolvedValue([{ id: 'fact-2' }])
    await expect(recordGen2DepositAbsence(ESCROW)).resolves.toMatchObject({ kind: 'RECORDED', id: 'fact-2' })
    expect(mockGenesis).toHaveBeenCalledWith(0)
  })

  it("signet rehearsal with an explorer on another chain (same address format): refused, nothing read nor recorded", async () => {
    signet(); policy('signet'); mockGenesis.mockResolvedValue('00'.repeat(32))
    await expect(recordGen2DepositAbsence(ESCROW)).rejects.toThrow(/does not serve the public signet/)
    nothingReadNorRecorded()
  })

  it("signet rehearsal with the explorer's chain unconfirmable (temporary failure): refused, nothing read nor recorded", async () => {
    signet(); policy('signet'); mockGenesis.mockRejectedValue(new Error('timeout'))
    await expect(recordGen2DepositAbsence(ESCROW)).rejects.toThrow(/could not be confirmed/)
    nothingReadNorRecorded()
  })

  it("a policy made for another network than the node runs Gen-2 on: refused, nothing read nor recorded", async () => {
    policy('testnet')
    await expect(recordGen2DepositAbsence(ESCROW)).rejects.toThrow(/policy is for testnet, this node runs Gen-2 on regtest/)
    nothingReadNorRecorded()
  })

  it("a node that does not run Gen-2 on a listed network: refused, nothing read nor recorded", async () => {
    mockConfig = { ...baseConfig(), multisig: { ...baseConfig().multisig, network: 'mainnet' } }
    policy('mainnet')
    await expect(recordGen2DepositAbsence(ESCROW)).rejects.toThrow(/do not run on mainnet/)
    nothingReadNorRecorded()
  })

  it("no deposit address ever existed: NO_ADDRESS, with no chain read at all", async () => {
    mockDb.gen2EscrowPolicy.findUnique.mockResolvedValue(null); mockDb.gen2EscrowPublicPolicy.findUnique.mockResolvedValue(null)
    await expect(recordGen2DepositAbsence(ESCROW)).resolves.toEqual({ kind: 'NO_ADDRESS' })
    nothingReadNorRecorded()
  })
})

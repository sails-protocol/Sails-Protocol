const findMany = jest.fn()
const tip = jest.fn()
const status = jest.fn()
jest.mock('../src/common/database', () => ({ prisma: { feeObligation: { findMany } } }))
jest.mock('../src/modules/open-settlement/multisig.provider', () => ({
  fetchChainTipHeight: tip,
  fetchTransactionConfirmationStatus: status,
}))

import { MAX_EXPLORER_STATUS_READS, withSettlementConfirmations } from '../src/modules/open-settlement/settlement-confirmations'

const trade = (id: string, txReleaseId: string | null = `tx-${id}`, type = 'MULTISIG') => ({ id, escrow: { id: `e-${id}`, type, txReleaseId } })

beforeEach(() => {
  jest.clearAllMocks()
  findMany.mockResolvedValue([])
  tip.mockResolvedValue(100)
  status.mockResolvedValue({ confirmed: true, blockHeight: 98 })
})

it('counts from one tip, answers 0 only for a read unconfirmed transaction, and null when a read fails', async () => {
  status.mockImplementation(async (txid: string) => {
    if (txid === 'tx-mempool') return { confirmed: false, blockHeight: null }
    if (txid === 'tx-broken') throw new Error('explorer down')
    if (txid === 'tx-ahead') return { confirmed: true, blockHeight: 101 }
    return { confirmed: true, blockHeight: 98 }
  })
  const out = await withSettlementConfirmations([trade('ok'), trade('mempool'), trade('broken'), trade('ahead'), trade('evm', 'tx', 'SAFE_GUARD_EVM')])
  expect(out.map((t) => t.settlement!.confirmations)).toEqual([3, 0, null, null, null])
  expect(tip).toHaveBeenCalledTimes(1)
  expect(status).toHaveBeenCalledTimes(4)
})

it('answers null for every row when the tip cannot be read, without asking for statuses', async () => {
  tip.mockRejectedValue(new Error('down'))
  const out = await withSettlementConfirmations([trade('a')])
  expect(out[0].settlement!.confirmations).toBeNull()
  expect(status).not.toHaveBeenCalled()
})

it('caps explorer reads per page', async () => {
  const out = await withSettlementConfirmations(Array.from({ length: MAX_EXPLORER_STATUS_READS + 3 }, (_, i) => trade(String(i))))
  expect(status).toHaveBeenCalledTimes(MAX_EXPLORER_STATUS_READS)
  expect(out[MAX_EXPLORER_STATUS_READS].settlement!.confirmations).toBeNull()
})

it('attaches the fee only when its broadcast is this very transaction', async () => {
  const obligation = (escrowId: string, txid: string) => ({ escrowId, collectionStatus: 'IN_PROGRESS', feePolicyVersion: { requiredConfirmations: 6 }, evidence: [{ txid }] })
  findMany.mockResolvedValue([obligation('e-a', 'tx-a'), obligation('e-b', 'another')])
  const out = await withSettlementConfirmations([trade('a'), trade('b')])
  expect(out[0].settlement!.fee).toEqual({ requiredConfirmations: 6, collectionStatus: 'IN_PROGRESS' })
  expect(out[1].settlement!.fee).toBeNull()
})

it('reads nothing for a page without a sent transaction', async () => {
  const out = await withSettlementConfirmations([trade('a', null), { id: 'b', escrow: null }])
  expect(out.map((t) => t.settlement)).toEqual([null, null])
  expect(findMany).not.toHaveBeenCalled()
  expect(tip).not.toHaveBeenCalled()
})

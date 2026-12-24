// tests/interruptedLockSweep.test.ts
//
// The sweep that completes a deposit record an interrupted lock left half written: which reader it uses, what it reports,
// and that escrows it cannot complete never keep the others waiting. What is written is proven in escrowProviderWiring
// (per status) and against real PostgreSQL in tests/integration/settlementWriteBoundaries.test.ts.
jest.mock('../src/config', () => ({
  config: { multisig: { network: 'testnet' }, escrowCircuitBreaker: { failureThreshold: 5, windowMs: 30_000, cooldownMs: 120_000 } },
}))
const mockFindMany = jest.fn()
const mockPolicy = jest.fn()
jest.mock('../src/common/database', () => ({ prisma: {
  escrow: { findMany: (...a: unknown[]) => mockFindMany(...a) },
  gen2EscrowPolicy: { findUnique: async () => null },
  gen2EscrowPublicPolicy: { findUnique: (...a: unknown[]) => mockPolicy(...a) },
} }))
const mockGen1Read = jest.fn()
const mockUtxos = jest.fn()
jest.mock('../src/modules/open-settlement/multisig.provider', () => ({
  multisigProvider: { lockFunds: (...a: unknown[]) => mockGen1Read(...a) },
  fetchAddressUtxos: (...a: unknown[]) => mockUtxos(...a),
}))
const mockGen2Read = jest.fn()
const mockChain = jest.fn()
jest.mock('../src/modules/open-settlement/gen2-escrow.service', () => ({
  gen2LockFunds: (...a: unknown[]) => mockGen2Read(...a),
  assertGen2Chain: () => mockChain(),
  gen2DepositAddress: async () => null, // what it answers while a proof is missing: the sweep must not rely on it
}))
const mockRecord = jest.fn()
jest.mock('../src/modules/open-settlement/escrow-lifecycle', () => ({
  recordObservedDeposit: (...a: unknown[]) => mockRecord(...a),
  loadParticipantPubkeys: async () => ({ buyerPubkey: 'b', sellerPubkey: 's', arbiterPubkey: 'a' }),
}))
jest.mock('../src/modules/open-settlement/wdk-settlement.provider', () => ({ wdkSettlementProvider: {} }))

import { reconcileInterruptedLocks, resetInterruptedLockCursor, type ReconciliationReport } from '../src/modules/open-settlement/escrow-settlement-reconciliation.service'
import { AppError, EscrowError } from '../src/common/errors'

const SEEN = { txId: 'a'.repeat(64), vout: 0, address: 'tb1q', fundedAmount: 100_000 }
const row = (id: string, over: Record<string, unknown> = {}) =>
  ({ id, tradeId: `t-${id}`, type: 'MULTISIG', status: 'FUNDS_LOCKED', multisigAddr: 'tb1q', txLockId: null, txLockVout: null, ...over })
const recordedDeposit = { txLockId: SEEN.txId, txLockVout: 0 }

async function sweep() {
  const report = { depositsRecovered: [], requiresManualReview: [], alreadyClaimedConcurrently: [], failed: [] } as unknown as ReconciliationReport
  await reconcileInterruptedLocks(report, 0)
  return report
}

beforeEach(() => {
  jest.resetAllMocks()
  resetInterruptedLockCursor()
  mockGen1Read.mockResolvedValue(SEEN)
  mockGen2Read.mockResolvedValue(SEEN)
  mockPolicy.mockResolvedValue({ address: 'bc1p' })
  mockUtxos.mockResolvedValue([{ txid: SEEN.txId, vout: 0, value: 1 }])
})
afterEach(() => jest.restoreAllMocks())

describe("interrupted deposit records", () => {
  it.each([['MULTISIG', mockGen1Read, mockGen2Read], ['MULTISIG_TAPROOT', mockGen2Read, mockGen1Read]])("reads a %s deposit with its own reader and records it from the status it was read in", async (type, own, other) => {
    mockFindMany.mockResolvedValue([row('e1', { type }), row('e2', { type, status: 'DISPUTED', ...recordedDeposit })])
    expect(await sweep()).toMatchObject({ depositsRecovered: ['e1', 'e2'], requiresManualReview: [] })
    // Without a recorded output any one exact deposit is read; with one, only that same output.
    expect(own.mock.calls.map((c) => c[1])).toEqual([undefined, { txid: SEEN.txId, vout: 0 }])
    expect(other).not.toHaveBeenCalled()
    expect(mockRecord.mock.calls.map((c) => [c[0], c[2], c[3]])).toEqual([['e1', 'system:funding-recovery', 'FUNDS_LOCKED'], ['e2', 'system:funding-recovery', 'DISPUTED']])
  })

  it.each(['MULTISIG', 'MULTISIG_TAPROOT'])("records a deposit found at a cancelled %s trade's address, and says nothing about an empty one", async (type) => {
    mockFindMany.mockResolvedValue([row('paid', { type, status: 'CREATED' }), row('empty', { type, status: 'CREATED' })])
    mockUtxos.mockResolvedValueOnce([{ value: 100_000 }]).mockResolvedValueOnce([])
    expect(await sweep()).toMatchObject({ depositsRecovered: ['paid'], requiresManualReview: [], failed: [] })
  })

  it("reports a cancelled Gen-2 trade whose address was paid before every proof existed, and an explorer of another chain", async () => {
    const cancelled = (id: string) => row(id, { type: 'MULTISIG_TAPROOT', status: 'CREATED', multisigAddr: null })
    mockFindMany.mockResolvedValue([cancelled('early'), cancelled('other-chain')])
    mockGen2Read.mockRejectedValue(new EscrowError('a proof is missing'))
    mockChain.mockResolvedValueOnce(undefined).mockRejectedValueOnce(new EscrowError('another genesis block'))
    const report = await sweep()
    expect(report.requiresManualReview.map((r) => r.escrowId)).toEqual(['early', 'other-chain'])
    expect(mockUtxos.mock.calls).toEqual([['bc1p']])
    expect(mockRecord).not.toHaveBeenCalled()
  })

  it("reports, and leaves as it is, anything it cannot positively read", async () => {
    mockFindMany.mockResolvedValue([row('wrong', { status: 'CREATED' }), row('down', { status: 'CREATED' }), row('gone'), row('ok')])
    mockUtxos.mockResolvedValueOnce([{ value: 5 }]).mockRejectedValueOnce(new EscrowError('explorer unavailable'))
    mockGen1Read
      .mockRejectedValueOnce(new AppError('another value', 409, 'FUNDING_AMOUNT_MISMATCH'))
      .mockRejectedValueOnce(new EscrowError('No funding UTXO found'))
    const report = await sweep()
    expect(report.requiresManualReview.map((r) => [r.escrowId, r.reason.split(':')[0]])).toEqual([
      ['wrong', 'FUNDING_AMOUNT_MISMATCH'], ['down', 'DEPOSIT_RECORD_INCOMPLETE'], ['gone', 'DEPOSIT_RECORD_INCOMPLETE'],
    ])
    expect(report.depositsRecovered).toEqual(['ok'])
    expect(mockRecord).toHaveBeenCalledTimes(1)
  })

  it("leaves an escrow that moved on meanwhile to whoever moved it", async () => {
    mockFindMany.mockResolvedValue([row('e1')])
    mockRecord.mockRejectedValue(new EscrowError('Escrow e1 was already transitioned by a concurrent request'))
    expect(await sweep()).toMatchObject({ alreadyClaimedConcurrently: ['e1'], requiresManualReview: [], depositsRecovered: [] })
  })

  it("reaches an escrow behind a full page of escrows it cannot complete, then starts over", async () => {
    const all = [...Array.from({ length: 50 }, (_, i) => row(`a${String(i).padStart(2, '0')}`)), row('b')]
    mockFindMany.mockImplementation(async ({ where, take }: any) => all.filter((e) => !where.id || e.id > where.id.gt).slice(0, take))
    mockGen1Read.mockImplementation(async (e: { id: string }) => { if (e.id !== 'b') throw new EscrowError('nothing found'); return SEEN })
    expect((await sweep()).depositsRecovered).toEqual([])
    expect((await sweep()).depositsRecovered).toEqual(['b'])
    expect((await sweep()).requiresManualReview).toHaveLength(50)
  })

  it("stops at its time budget and resumes with the next escrow", async () => {
    let now = 1_000_000
    jest.spyOn(Date, 'now').mockImplementation(() => now)
    const all = [row('e1'), row('e2')]
    mockFindMany.mockImplementation(async ({ where }: any) => all.filter((e) => !where.id || e.id > where.id.gt))
    mockGen1Read.mockImplementation(async () => { now += 16_000; return SEEN })
    expect((await sweep()).depositsRecovered).toEqual(['e1'])
    expect((await sweep()).depositsRecovered).toEqual(['e2'])
  })
})

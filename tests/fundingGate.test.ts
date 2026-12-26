// Funding closed by default (src/common/funding-gate.ts): while FUNDING_OPEN is not the literal "true", no new escrow,
// no deposit address and no custodial lock; reading a recorded address and recording a deposit already sent still work.
export {}

let fundingOpenFlag: boolean | undefined = false
jest.mock('../src/config', () => ({
  get config() {
    return {
      isProduction: false,
      features: { fundingOpen: fundingOpenFlag, mockEscrow: false, enforceCapabilities: false, requireDualApprovalForRelease: false },
      trade: { defaultTimelockHours: 24 },
      settlement: { trustedArbitrators: [] },
      multisig: { network: 'testnet' },
      arkade: { seed: '' },
    }
  },
}))

jest.mock('@tetherto/wdk-wallet-evm', () => ({ __esModule: true, default: class FakeWalletManagerEvm {} }))
jest.mock('@arkade-os/sdk', () => ({
  SeedIdentity: { fromSeed: jest.fn() },
  MultisigTapscript: { encode: jest.fn() },
  CSVMultisigTapscript: { encode: jest.fn() },
  VtxoScript: class FakeVtxoScript {},
  RestArkProvider: class FakeRestArkProvider {},
  RestIndexerProvider: class FakeRestIndexerProvider {},
}))
jest.mock('@scure/btc-signer', () => ({ Transaction: { fromPSBT: jest.fn() } }))

const mockGetDepositAddress = jest.fn()
const mockObserveDeposits = jest.fn()
jest.mock('../src/modules/open-settlement/multisig.provider', () => ({
  multisigProvider: {
    name: 'MULTISIG',
    custodyModel: 'client-held-buyer-seller-keys-server-held-arbiter',
    getDepositAddress: (...args: unknown[]) => mockGetDepositAddress(...args),
    observeDeposits: (...args: unknown[]) => mockObserveDeposits(...args),
    lockFunds: jest.fn(),
  },
}))

const mockEscrowFindUnique = jest.fn()
const mockEscrowCreate = jest.fn()
const mockEscrowUpdate = jest.fn()
const mockEscrowUpdateMany = jest.fn()
const mockTradeFindUnique = jest.fn()
const mockParticipantKeyUpsert = jest.fn()
const mockTransaction = jest.fn()
jest.mock('../src/common/database', () => ({
  prisma: {
    escrow: {
      findUnique: (...args: unknown[]) => mockEscrowFindUnique(...args),
      create: (...args: unknown[]) => mockEscrowCreate(...args),
      update: (...args: unknown[]) => mockEscrowUpdate(...args),
      updateMany: (...args: unknown[]) => mockEscrowUpdateMany(...args),
    },
    trade: { findUnique: (...args: unknown[]) => mockTradeFindUnique(...args) },
    escrowParticipantKey: { upsert: (...args: unknown[]) => mockParticipantKeyUpsert(...args) },
    $transaction: (...args: unknown[]) => mockTransaction(...args),
  },
}))

import { escrowService } from '../src/modules/open-settlement/escrow.service'

const SELLER_PUBKEY = '038e41e2cb09677fd4bde9f232871533925c4b628c25efdb9d572546293850ddd4'
const closed = expect.objectContaining({ code: 'FUNDING_CLOSED', statusCode: 409 })
const noWrites = () => {
  expect(mockEscrowCreate).not.toHaveBeenCalled()
  expect(mockEscrowUpdate).not.toHaveBeenCalled()
  expect(mockEscrowUpdateMany).not.toHaveBeenCalled()
  expect(mockParticipantKeyUpsert).not.toHaveBeenCalled()
  expect(mockTransaction).not.toHaveBeenCalled()
}

beforeEach(() => {
  jest.clearAllMocks()
  fundingOpenFlag = false
})

describe("funding closed by default: nothing new can be funded", () => {
  it.each([false, undefined])("createEscrow refuses before reading the trade or writing (fundingOpen=%s)", async (flag) => {
    fundingOpenFlag = flag
    await expect(escrowService.createEscrow({ tradeId: 'trade-1', lockedAmount: '0.001', asset: 'BTC' } as any, 'seller-1')).rejects.toEqual(closed)
    expect(mockTradeFindUnique).not.toHaveBeenCalled()
    noWrites()
  })

  it("submitParticipantKey refuses before reading the escrow: no deposit address is derived or recorded", async () => {
    await expect(escrowService.submitParticipantKey('escrow-1', 'seller-1', SELLER_PUBKEY)).rejects.toEqual(closed)
    expect(mockEscrowFindUnique).not.toHaveBeenCalled()
    expect(mockGetDepositAddress).not.toHaveBeenCalled()
    noWrites()
  })

  it("lockFunds refuses a custodial escrow, whose lock moves the funds itself", async () => {
    mockEscrowFindUnique.mockResolvedValue({ id: 'escrow-2', tradeId: 'trade-2', type: 'WDK_USDT_EVM', status: 'CREATED', lockedAmount: '5' })
    await expect(escrowService.lockFunds('escrow-2', 'seller-1')).rejects.toEqual(closed)
    expect(mockTradeFindUnique).not.toHaveBeenCalled()
    noWrites()
  })
})

describe("funding closed: an address already recorded stays observable", () => {
  it("lockFunds on a MULTISIG escrow is not refused by the gate (it only records a deposit already sent)", async () => {
    mockEscrowFindUnique.mockResolvedValue({ id: 'escrow-3', tradeId: 'trade-3', type: 'MULTISIG', status: 'CREATED', lockedAmount: '0.001', multisigAddr: 'tb1qrecorded' })
    mockTradeFindUnique.mockResolvedValue(null)
    const err = await escrowService.lockFunds('escrow-3', 'seller-1').catch((e) => e)
    expect(err.code).not.toBe('FUNDING_CLOSED')
    expect(mockTradeFindUnique).toHaveBeenCalled()
  })

  it("lockFunds on a MULTISIG_TAPROOT escrow is not refused by the gate either (it only records a deposit already sent)", async () => {
    mockEscrowFindUnique.mockResolvedValue({ id: 'escrow-4', tradeId: 'trade-4', type: 'MULTISIG_TAPROOT', status: 'CREATED', lockedAmount: '0.001' })
    mockTradeFindUnique.mockResolvedValue(null)
    const err = await escrowService.lockFunds('escrow-4', 'seller-1').catch((e) => e)
    expect(err.code).not.toBe('FUNDING_CLOSED')
    expect(mockTradeFindUnique).toHaveBeenCalled()
  })

  it("getDeposits still reads the deposits at the recorded address", async () => {
    const view = { source: { available: true, checkedAt: 'now' }, expectedSats: 100000, requiredConfirmations: 1, deposits: [] }
    mockEscrowFindUnique.mockResolvedValue({ id: 'escrow-3', tradeId: 'trade-3', type: 'MULTISIG', status: 'CREATED', lockedAmount: '0.001', multisigAddr: 'tb1qrecorded' })
    mockObserveDeposits.mockResolvedValue(view)
    await expect(escrowService.getDeposits('escrow-3')).resolves.toBe(view)
    noWrites()
  })
})

describe("FUNDING_OPEN accepts only the literal \"true\"", () => {
  const read = (value: string | undefined): boolean => {
    const saved = process.env.FUNDING_OPEN
    if (value === undefined) delete process.env.FUNDING_OPEN
    else process.env.FUNDING_OPEN = value
    try {
      let open = false
      jest.isolateModules(() => { open = jest.requireActual('../src/config').config.features.fundingOpen })
      return open
    } finally {
      if (saved === undefined) delete process.env.FUNDING_OPEN
      else process.env.FUNDING_OPEN = saved
    }
  }

  it.each([undefined, '', 'false', 'TRUE', 'True', '1', 'yes', ' true'])("FUNDING_OPEN=%p keeps funding closed", (value) => {
    expect(read(value)).toBe(false)
  })

  it("FUNDING_OPEN=true opens funding", () => {
    expect(read('true')).toBe(true)
  })
})

// tests/tradeCancellationRule.test.ts
//
// When a party may cancel a trade that already has an escrow: what is read on the chain before, what is read again under
// the lock, and what a cancelled trade stops giving out. The order against a concurrent key registration is proven on
// real PostgreSQL in tests/integration.
const mockPolicy = jest.fn()
const mockPublicPolicy = jest.fn()
const mockAttempts = jest.fn()
const mockTrade = jest.fn()
const mockDb = {
  gen2EscrowPolicy: { findUnique: (...a: unknown[]) => mockPolicy(...a) },
  gen2EscrowPublicPolicy: { findUnique: (...a: unknown[]) => mockPublicPolicy(...a) },
  wdkTransferAttempt: { findMany: (...a: unknown[]) => mockAttempts(...a) },
  trade: { findUnique: (...a: unknown[]) => mockTrade(...a) },
}
jest.mock('../src/common/database', () => ({ prisma: mockDb }))
const mockObserve = jest.fn()
const mockUtxos = jest.fn()
jest.mock('../src/modules/open-settlement/multisig.provider', () => ({
  multisigProvider: { observeDeposits: (...a: unknown[]) => mockObserve(...a) },
  fetchAddressUtxos: (...a: unknown[]) => mockUtxos(...a),
}))
const mockChain = jest.fn()
jest.mock('../src/modules/open-settlement/gen2-escrow.service', () => ({ assertGen2Chain: () => mockChain() }))

import { assertTradeNotCancelled, hideCancelledAddress, readBeforeCancel, revocationBlocker } from '../src/modules/open-settlement/unilateral-revocation'

const escrow = (over: Record<string, unknown> = {}) =>
  ({ id: 'e1', tradeId: 't1', type: 'MULTISIG', status: 'CREATED', multisigAddr: 'addr', txLockId: null, lockedAmount: '0.001', ...over }) as any
const RAILS = ['MULTISIG', 'MULTISIG_TAPROOT']
/** The same outputs, in the form each rail reads them. */
function onChain(values: number[], confirmed = false) {
  mockUtxos.mockResolvedValue(values.map((value) => ({ value, status: { confirmed } })))
  mockObserve.mockResolvedValue({ source: { available: true }, deposits: values.map((sats) => ({ sats, confirmations: confirmed ? 1 : 0, classification: sats === 100_000 ? 'EXACT_CANDIDATE' : 'AMOUNT_MISMATCH' })) })
}

beforeEach(() => {
  jest.resetAllMocks()
  mockPolicy.mockResolvedValue(null)
  mockPublicPolicy.mockResolvedValue({ address: 'addr' })
  onChain([])
})

describe.each(RAILS)("cancelling a trade with a %s escrow", (type) => {
  it("reads nothing while there is no address", async () => {
    mockPublicPolicy.mockResolvedValue(null)
    expect(await readBeforeCancel(escrow({ type, multisigAddr: null }))).toBeNull()
    expect(mockObserve).not.toHaveBeenCalled()
    expect(mockUtxos).not.toHaveBeenCalled()
  })

  it("goes on with an empty address, and with another amount there", async () => {
    expect(await readBeforeCancel(escrow({ type }))).toBe('addr')
    onChain([546, 99_999])
    expect(await readBeforeCancel(escrow({ type }))).toBe('addr')
  })

  it.each([['unconfirmed', [100_000], false], ['confirmed', [100_000], true], ['sent twice', [100_000, 100_000], true], ['beside dust', [546, 100_000], false]])("is refused with the exact amount %s", async (_n, values, confirmed) => {
    onChain(values as number[], confirmed as boolean)
    await expect(readBeforeCancel(escrow({ type }))).rejects.toMatchObject({ statusCode: 409, code: 'TRADE_DEPOSIT_FOUND' })
  })

  it("is refused when the chain cannot be read", async () => {
    mockObserve.mockResolvedValue({ source: { available: false }, deposits: [] })
    mockUtxos.mockRejectedValue(new Error('down'))
    await expect(readBeforeCancel(escrow({ type }))).rejects.toMatchObject({ statusCode: 503, code: 'TRADE_DEPOSIT_UNREADABLE' })
  })

  it("is refused under the lock when anything changed since the read", async () => {
    const tx = mockDb as any
    expect(await revocationBlocker(tx, escrow({ type }), 'addr')).toBeNull()
    expect(await revocationBlocker(tx, escrow({ type }), null)).toMatch(/created meanwhile/)
    expect(await revocationBlocker(tx, escrow({ type, txLockId: 'a' }), 'addr')).toMatch(/recorded deposit/)
    expect(await revocationBlocker(tx, escrow({ type, status: 'FUNDS_LOCKED' }), 'addr')).toMatch(/FUNDS_LOCKED/)
  })
})

it("cancelling a Gen-2 trade is refused while the explorer serves another chain, even if it answers an empty address", async () => {
  mockChain.mockRejectedValue(new Error('another genesis block'))
  await expect(readBeforeCancel(escrow({ type: 'MULTISIG_TAPROOT' }))).rejects.toMatchObject({ statusCode: 503, code: 'TRADE_DEPOSIT_UNREADABLE' })
  expect(mockUtxos).not.toHaveBeenCalled()
})

describe("cancelling a trade on another rail", () => {
  it.each([
    ['MOCK', {}, [], true], ['MOCK', { status: 'FUNDS_LOCKED' }, [], false],
    ['LIGHTNING_HODL', { multisigAddr: null }, [], true], ['LIGHTNING_HODL', {}, [], false],
    ['WDK_USDT_EVM', {}, ['PREPARED', 'REVERTED'], true], ['WDK_USDT_EVM', {}, ['SUBMISSION_UNKNOWN'], false],
    ['SAFE_GUARD_EVM', {}, [], false],
  ])("%s %j with attempts %j: allowed = %s", async (type, over, attempts, allowed) => {
    mockAttempts.mockResolvedValue((attempts as string[]).map((status) => ({ status })))
    expect(await readBeforeCancel(escrow({ type, ...(over as object) }))).toBeNull()
    expect((await revocationBlocker(mockDb as any, escrow({ type, ...(over as object) }), null)) === null).toBe(allowed)
  })
})

describe("a cancelled trade", () => {
  it("takes no key and creates no address", async () => {
    mockTrade.mockResolvedValue({ status: 'CANCELLED' })
    await expect(assertTradeNotCancelled(mockDb as any, 't1')).rejects.toMatchObject({ statusCode: 409, code: 'TRADE_CANCELLED' })
    mockTrade.mockResolvedValue({ status: 'ACTIVE' })
    await expect(assertTradeNotCancelled(mockDb as any, 't1')).resolves.toBeUndefined()
  })

  it("gives no address out, except the one of a recorded deposit", () => {
    expect(hideCancelledAddress('CANCELLED', escrow()).multisigAddr).toBeNull()
    expect(hideCancelledAddress('CANCELLED', escrow({ txLockId: 'a' })).multisigAddr).toBe('addr')
    expect(hideCancelledAddress('ACTIVE', escrow()).multisigAddr).toBe('addr')
    expect(hideCancelledAddress('CANCELLED', null)).toBeNull()
  })
})

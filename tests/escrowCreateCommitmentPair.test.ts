/**
 * F4 / invariant 3b, A1 (CTO Despacho 021): createEscrow() binds the new escrow to the COMMITTED pair of the trade's OWN Intent, in the
 * transaction that takes the pair lock FIRST. Every type but MOCK refuses without a ready pair; MOCK takes a pair when there is one and
 * otherwise leaves the decision to the database trigger. Unit level (mocks); the database side is proven in the F4 integration suites.
 */
const mockLock = jest.fn()
jest.mock('../src/modules/open-p2p/commitment-pair.service', () => ({ lockPairForEffect: (...a: unknown[]) => mockLock(...a) }))

const order: string[] = []
const mockPolicyFind = jest.fn(async (): Promise<unknown> => null)
const mockPayoutFind = jest.fn(async (): Promise<unknown[]> => [])
const mockOperators = (operatorIds: string[]) => {
  const operatorPublicKeys = ['1', '2', '3'].map((c) => c.repeat(64))
  return { digest: jest.requireActual('../src/modules/open-settlement/gen2-gate').gen2OperatorSetDigest(operatorIds, operatorPublicKeys) as string, operatorIds, operatorPublicKeys }
}
let mockSet: ReturnType<typeof mockOperators>
let mockUsers: { id: string; publicKey: string }[]
beforeEach(() => {
  mockSet = mockOperators(['op-1', 'op-2', 'op-3'])
  mockUsers = [{ id: 'buyer-1', publicKey: 'b'.repeat(64) }, { id: 'seller-1', publicKey: 'c'.repeat(64) }, { id: 'judge', publicKey: '9'.repeat(64) }]
})
const txMarker = { marker: 'tx', feePolicyVersion: { findUnique: (...a: unknown[]) => (mockPolicyFind as any)(...a) }, payoutAddress: { findMany: (...a: unknown[]) => (mockPayoutFind as any)(...a) },
  // What the role check reads: the signed pair, its recorded operators and the holders of the party and ruling keys.
  commitmentPair: { findUnique: async () => ({ rail: 'MULTISIG_TAPROOT', policy: { policyVersion: `sails-arbitration-gen2-quorum-v1/${mockSet.digest}` }, trade: { commitmentVersion: 3 }, arbitration: { arbiterRef: '9'.repeat(64) } }) },
  gen2OperatorSet: { findUnique: async () => mockSet },
  user: { findMany: async () => mockUsers } }
jest.mock('../src/common/database', () => ({
  prisma: { $transaction: async (fn: (tx: unknown) => Promise<unknown>) => { order.push('tx:open'); const r = await fn(txMarker); order.push('tx:close'); return r } },
}))

const mockFindById = jest.fn()
jest.mock('../src/modules/open-p2p/trade-repository', () => ({ tradeRepository: { findById: (...a: unknown[]) => mockFindById(...a) } }))
jest.mock('../src/modules/open-settlement/escrow-fee-snapshot.service', () => ({ escrowFeeSnapshotService: { computeSnapshotFields: jest.fn(async () => null), computeCommittedSnapshotFields: jest.fn(async () => null) } }))
jest.mock('../src/common/events/event-bus', () => ({ eventBus: { emit: jest.fn(async () => undefined) } }))
jest.mock('../src/config', () => ({ get config() { return { isProduction: false, features: { fundingOpen: true, gen2TaprootEscrow: true, multisigReleaseReorgSweeper: true, mockEscrow: false, enforceCapabilities: false, requireDualApprovalForRelease: false }, trade: { defaultTimelockHours: 24 }, settlement: { trustedArbitrators: [] }, multisig: { network: 'regtest' }, arkade: { seed: '' } } } }))
jest.mock('@tetherto/wdk-wallet-evm', () => ({ __esModule: true, default: class FakeWalletManagerEvm {} }))
jest.mock('@arkade-os/sdk', () => ({ SeedIdentity: { fromSeed: jest.fn() }, MultisigTapscript: { encode: jest.fn() }, CSVMultisigTapscript: { encode: jest.fn() }, VtxoScript: class {} }))
// New Gen-1 (MULTISIG) creation is closed by code: the real type of these binding checks is MULTISIG_TAPROOT, whose floor is out of scope here.
jest.mock('../src/modules/open-settlement/gen2-floor', () => ({ assertGen2AmountViable: jest.fn(async () => undefined) }))
jest.mock('@scure/btc-signer', () => ({ Transaction: { fromPSBT: jest.fn() } }))

import { EscrowService } from '../src/modules/open-settlement/escrow.service'
import { EscrowError } from '../src/common/errors'

const trade = (extra: Record<string, unknown> = {}) => ({ id: 'trade-1', buyerId: 'buyer-1', sellerId: 'seller-1', escrowId: null, asset: 'BTC', amount: '0.001', ...extra })
// A committed pair row whose stored terms match input(): asset/amount of the trade, rail of the resolved escrow type.
// A Gen-2 pair carries V3 terms (the payment window both parties signed); a V2 pair on that rail is refused (see below).
const pair = (id: string, rail: string, terms: Record<string, unknown> = {}) => ({ id, rail, trade: { asset: 'BTC', amount: '0.001', ...(rail === 'MULTISIG_TAPROOT' ? { commitmentVersion: 3 } : {}), ...terms } })
const input = (type: string) => ({ tradeId: 'trade-1', type, lockedAmount: '0.001', asset: 'BTC' }) as any

describe('createEscrow() A1: bound to the COMMITTED pair of the trade\'s own Intent, pair lock first', () => {
  let repoCreate: jest.Mock
  let service: EscrowService
  beforeEach(() => {
    order.length = 0
    mockLock.mockReset(); mockFindById.mockReset()
    repoCreate = jest.fn(async (data: any) => { order.push('repo.create'); return { id: 'escrow-1', tradeId: data.tradeId, type: data.type, asset: 'BTC', lockedAmount: '0.001' } })
    service = new EscrowService({ create: repoCreate } as any)
  })

  it('a ready pair: the escrow is created in the SAME transaction, AFTER the pair lock, carrying the pair id', async () => {
    mockFindById.mockResolvedValue(trade({ tradeIntentId: 'anchor-1' }))
    mockLock.mockImplementation(async () => { order.push('lock'); return { row: pair('pair-7', 'MULTISIG_TAPROOT'), readiness: { ok: true }, t: new Date() } })
    await service.createEscrow(input('MULTISIG_TAPROOT'), 'buyer-1')
    expect(mockLock).toHaveBeenCalledWith(txMarker, { anchorRef: 'anchor-1' })
    expect(order).toEqual(['tx:open', 'lock', 'repo.create', 'tx:close'])
    expect(repoCreate.mock.calls[0][0]).toMatchObject({ type: 'MULTISIG_TAPROOT', commitmentPairId: 'pair-7' })
    expect(repoCreate.mock.calls[0][1]).toBe(txMarker) // the INSERT runs on the transaction that holds the lock
  })

  it.each(['buyer-1', 'seller-1'])("refuses a pair whose signed roles include %s twice, under the pair lock: nothing is created", async (party) => {
    mockFindById.mockResolvedValue(trade({ tradeIntentId: 'anchor-1' }))
    mockLock.mockResolvedValue({ row: pair('pair-7', 'MULTISIG_TAPROOT'), readiness: { ok: true }, t: new Date() })
    mockSet = mockOperators(['op-1', party, 'op-3'])
    await expect(service.createEscrow(input('MULTISIG_TAPROOT'), 'buyer-1')).rejects.toMatchObject({ statusCode: 409, code: 'ROLE_CONFLICT' })
    mockSet = mockOperators(['op-1', 'op-2', 'op-3'])
    mockUsers = mockUsers.filter((u) => u.id !== 'judge').map((u) => (u.id === party ? { id: party, publicKey: '9'.repeat(64) } : u))
    await expect(service.createEscrow(input('MULTISIG_TAPROOT'), 'buyer-1')).rejects.toMatchObject({ code: 'ROLE_CONFLICT' })
    expect(repoCreate).not.toHaveBeenCalled()
  })

  it('a real type refuses when the pair is not ready (any readiness code), and when the trade has no anchor: nothing is created', async () => {
    mockFindById.mockResolvedValue(trade({ tradeIntentId: 'anchor-1' }))
    mockLock.mockResolvedValue({ row: null, readiness: { ok: false, code: 'E25_COMMITMENT_MISSING' }, t: new Date() })
    await expect(service.createEscrow(input('MULTISIG_TAPROOT'), 'buyer-1')).rejects.toThrow(/no executable commitment pair \(E25_COMMITMENT_MISSING\)/)
    mockLock.mockResolvedValue({ row: pair('p', 'MULTISIG_TAPROOT'), readiness: { ok: false, code: 'E25_NOT_COMMITTED' }, t: new Date() })
    await expect(service.createEscrow(input('MULTISIG_TAPROOT'), 'buyer-1')).rejects.toThrow(/E25_NOT_COMMITTED/)
    mockFindById.mockResolvedValue(trade()) // no tradeIntentId
    mockLock.mockClear()
    await expect(service.createEscrow(input('MULTISIG_TAPROOT'), 'buyer-1')).rejects.toThrow(EscrowError)
    expect(mockLock).not.toHaveBeenCalled()
    expect(repoCreate).not.toHaveBeenCalled()
  })

  it('MOCK: takes the pair when there is one; with none it still goes to the repository WITHOUT a pair id (the database trigger decides, fail-closed in production)', async () => {
    mockFindById.mockResolvedValue(trade({ tradeIntentId: 'anchor-1' }))
    mockLock.mockResolvedValueOnce({ row: pair('pair-9', 'MOCK'), readiness: { ok: true }, t: new Date() })
    await service.createEscrow(input('MOCK'), 'buyer-1')
    expect(repoCreate.mock.calls[0][0].commitmentPairId).toBe('pair-9')
    mockLock.mockResolvedValueOnce({ row: null, readiness: { ok: false, code: 'E25_COMMITMENT_MISSING' }, t: new Date() })
    await service.createEscrow(input('MOCK'), 'buyer-1')
    expect(repoCreate.mock.calls[1][0].commitmentPairId).toBeUndefined()
  })

  it('the escrow period is the node-configured one: a caller-supplied timelockHours is ignored', async () => {
    mockFindById.mockResolvedValue(trade({ tradeIntentId: 'anchor-1' }))
    // Gen-1 creation is closed (gen1-creation.ts): the period rule is proved on the open rail.
    mockLock.mockResolvedValue({ row: pair('pair-7', 'MULTISIG_TAPROOT'), readiness: { ok: true }, t: new Date() })
    await service.createEscrow({ ...input('MULTISIG_TAPROOT'), timelockHours: 9999 }, 'buyer-1')
    await service.createEscrow({ ...input('MULTISIG_TAPROOT'), timelockHours: 1 }, 'buyer-1')
    const { config } = jest.requireMock('../src/config')
    expect(config.trade.defaultTimelockHours).toBeGreaterThan(0)
    expect(repoCreate.mock.calls[0][0].timelockHours).toBe(config.trade.defaultTimelockHours)
    expect(repoCreate.mock.calls[1][0].timelockHours).toBe(config.trade.defaultTimelockHours)
  })

  it('a trade the caller is not a party to is refused BEFORE any pair lock (no lock without authorization)', async () => {
    mockFindById.mockResolvedValue(trade({ tradeIntentId: 'anchor-1' }))
    await expect(service.createEscrow(input('MULTISIG_TAPROOT'), 'stranger')).rejects.toThrow(/not a counterparty/)
    expect(mockLock).not.toHaveBeenCalled()
  })
})

describe("createEscrow(): its asset/amount are the trade's and its committed pair's, never the caller's own (ESCROW_TERMS_MISMATCH)", () => {
  let repoCreate: jest.Mock
  let service: EscrowService
  beforeEach(() => {
    mockLock.mockReset(); mockFindById.mockReset()
    repoCreate = jest.fn(async (data: any) => ({ id: 'escrow-1', tradeId: data.tradeId, type: data.type, asset: data.asset, lockedAmount: data.lockedAmount }))
    service = new EscrowService({ create: repoCreate } as any)
    mockLock.mockResolvedValue({ row: pair('pair-1', 'MULTISIG_TAPROOT'), readiness: { ok: true }, t: new Date() })
  })

  it('refuses an input asset different from the trade asset, before any pair lock: nothing is created', async () => {
    mockFindById.mockResolvedValue(trade({ tradeIntentId: 'anchor-1', asset: 'USDT' }))
    await expect(service.createEscrow(input('MULTISIG_TAPROOT'), 'buyer-1')).rejects.toMatchObject({ code: 'ESCROW_TERMS_MISMATCH' })
    expect(mockLock).not.toHaveBeenCalled()
    expect(repoCreate).not.toHaveBeenCalled()
  })

  it('refuses an input lockedAmount different from the trade amount (0.002 vs 0.001): nothing is created', async () => {
    mockFindById.mockResolvedValue(trade({ tradeIntentId: 'anchor-1' }))
    await expect(service.createEscrow({ ...input('MULTISIG_TAPROOT'), lockedAmount: '0.002' }, 'buyer-1')).rejects.toMatchObject({ code: 'ESCROW_TERMS_MISMATCH' })
    expect(repoCreate).not.toHaveBeenCalled()
  })

  it('refuses when the committed pair amount differs from the input even though the trade matches: nothing is created', async () => {
    mockFindById.mockResolvedValue(trade({ tradeIntentId: 'anchor-1' }))
    mockLock.mockResolvedValue({ row: pair('pair-1', 'MULTISIG_TAPROOT', { amount: '0.002' }), readiness: { ok: true }, t: new Date() })
    await expect(service.createEscrow(input('MULTISIG_TAPROOT'), 'buyer-1')).rejects.toMatchObject({ code: 'ESCROW_TERMS_MISMATCH' })
    expect(repoCreate).not.toHaveBeenCalled()
  })

  it('refuses when the committed pair rail differs from the resolved escrow type: nothing is created', async () => {
    mockFindById.mockResolvedValue(trade({ tradeIntentId: 'anchor-1' }))
    mockLock.mockResolvedValue({ row: pair('pair-1', 'LIGHTNING_HODL'), readiness: { ok: true }, t: new Date() })
    await expect(service.createEscrow(input('MULTISIG_TAPROOT'), 'buyer-1')).rejects.toMatchObject({ code: 'ESCROW_TERMS_MISMATCH' })
    expect(repoCreate).not.toHaveBeenCalled()
  })

  it.each<[string, Record<string, unknown>]>([['a V2 pair', { commitmentVersion: 2 }], ['a pair without a version (V1)', { commitmentVersion: undefined }]])("a Gen-2 escrow on %s is refused with E25_COMMITMENT_VERSION_REQUIRED before it (and its deposit address) exists: no fallback to V2", async (_n, terms) => {
    mockFindById.mockResolvedValue(trade({ tradeIntentId: 'anchor-1' }))
    mockLock.mockResolvedValue({ row: pair('pair-1', 'MULTISIG_TAPROOT', terms), readiness: { ok: true }, t: new Date() })
    await expect(service.createEscrow(input('MULTISIG_TAPROOT'), 'buyer-1')).rejects.toMatchObject({ statusCode: 409, code: 'E25_COMMITMENT_VERSION_REQUIRED', message: expect.stringMatching(/payment window/) })
    expect(repoCreate).not.toHaveBeenCalled()
  })

  it('refuses when the committed pair ASSET differs from the input even though the trade matches: nothing is created', async () => {
    mockFindById.mockResolvedValue(trade({ tradeIntentId: 'anchor-1' }))
    mockLock.mockResolvedValue({ row: pair('pair-1', 'MULTISIG_TAPROOT', { asset: 'USDT_ERC20' }), readiness: { ok: true }, t: new Date() })
    await expect(service.createEscrow(input('MULTISIG_TAPROOT'), 'buyer-1')).rejects.toMatchObject({ code: 'ESCROW_TERMS_MISMATCH' })
    expect(repoCreate).not.toHaveBeenCalled()
  })

  // The trade check alone: the input equals the committed pair (0.002) but not the trade (0.001).
  it('refuses an input that matches the committed pair amount but not the trade amount: nothing is created', async () => {
    mockFindById.mockResolvedValue(trade({ tradeIntentId: 'anchor-1' }))
    mockLock.mockResolvedValue({ row: pair('pair-1', 'MULTISIG_TAPROOT', { amount: '0.002' }), readiness: { ok: true }, t: new Date() })
    await expect(service.createEscrow({ ...input('MULTISIG_TAPROOT'), lockedAmount: '0.002' }, 'buyer-1')).rejects.toMatchObject({ code: 'ESCROW_TERMS_MISMATCH' })
    expect(repoCreate).not.toHaveBeenCalled()
  })

  it('refuses one satoshi less than the trade amount (0.00099999 vs 0.001): nothing is created', async () => {
    mockFindById.mockResolvedValue(trade({ tradeIntentId: 'anchor-1' }))
    await expect(service.createEscrow({ ...input('MULTISIG_TAPROOT'), lockedAmount: '0.00099999' }, 'buyer-1')).rejects.toMatchObject({ code: 'ESCROW_TERMS_MISMATCH' })
    expect(repoCreate).not.toHaveBeenCalled()
  })

  it('refuses the trade amount written in satoshis instead of BTC (100000 vs 0.001, a 1e8 scale error): nothing is created', async () => {
    mockFindById.mockResolvedValue(trade({ tradeIntentId: 'anchor-1' }))
    await expect(service.createEscrow({ ...input('MULTISIG_TAPROOT'), lockedAmount: '100000' }, 'buyer-1')).rejects.toMatchObject({ code: 'ESCROW_TERMS_MISMATCH' })
    expect(repoCreate).not.toHaveBeenCalled()
  })

  it('accepts amounts equal as decimals but written differently (0.00100000 vs 0.001)', async () => {
    mockFindById.mockResolvedValue(trade({ tradeIntentId: 'anchor-1' }))
    await service.createEscrow({ ...input('MULTISIG_TAPROOT'), lockedAmount: '0.00100000' }, 'buyer-1')
    expect(repoCreate.mock.calls[0][0]).toMatchObject({ type: 'MULTISIG_TAPROOT', commitmentPairId: 'pair-1', lockedAmount: '0.00100000' })
  })
})

describe('createEscrow(): with break-even, registered payout addresses must be of a type the COMMITTED policy allows', () => {
  const { escrowFeeSnapshotService } = require('../src/modules/open-settlement/escrow-fee-snapshot.service')
  const breakEven = { fMaxSatPerVb: 25, vBytes: 43, dMaxSats: 330, collectionDustSats: 330, allowedPayoutTypes: ['P2WPKH', 'P2WSH', 'P2TR'] }
  let repoCreate: jest.Mock
  let service: EscrowService
  beforeEach(() => {
    mockLock.mockReset(); mockFindById.mockReset(); mockPolicyFind.mockReset(); mockPayoutFind.mockReset()
    repoCreate = jest.fn(async (data: any) => ({ id: 'escrow-1', tradeId: data.tradeId, type: data.type, asset: data.asset, lockedAmount: data.lockedAmount }))
    service = new EscrowService({ create: repoCreate } as any)
    mockFindById.mockResolvedValue(trade({ tradeIntentId: 'anchor-1' }))
    mockLock.mockResolvedValue({ row: pair('pair-1', 'MULTISIG_TAPROOT'), readiness: { ok: true }, t: new Date() })
    escrowFeeSnapshotService.computeCommittedSnapshotFields.mockResolvedValueOnce({ feePolicyVersionId: 'committed-1' })
    mockPolicyFind.mockResolvedValue({ smallTradeRule: { breakEven } })
  })

  it('a registered P2PKH payout address is refused (409 PAYOUT_TYPE_NOT_ALLOWED), read from the committed policy: nothing is created', async () => {
    mockPayoutFind.mockResolvedValue([{ address: 'bcrt1qw508d6qejxtdg4y5r3zarvary0c5xw7kygt080' }, { address: 'mipcBbFg9gMiCh81Kj8tqqdgoZub1ZJRfn' }])
    await expect(service.createEscrow(input('MULTISIG_TAPROOT'), 'buyer-1')).rejects.toMatchObject({ code: 'PAYOUT_TYPE_NOT_ALLOWED', message: expect.stringMatching(/of type P2PKH/) })
    expect((mockPolicyFind.mock.calls[0] as any)[0]).toMatchObject({ where: { id: 'committed-1' } })
    expect((mockPayoutFind.mock.calls[0] as any)[0]).toMatchObject({ where: { participantId: { in: ['buyer-1', 'seller-1'] }, asset: 'BTC' } })
    expect(repoCreate).not.toHaveBeenCalled()
  })

  it('allowed types pass; a policy without breakEven checks nothing', async () => {
    mockPayoutFind.mockResolvedValue([{ address: 'bcrt1qw508d6qejxtdg4y5r3zarvary0c5xw7kygt080' }])
    await service.createEscrow(input('MULTISIG_TAPROOT'), 'buyer-1')
    expect(repoCreate).toHaveBeenCalledTimes(1)
    escrowFeeSnapshotService.computeCommittedSnapshotFields.mockResolvedValueOnce({ feePolicyVersionId: 'committed-2' })
    mockPolicyFind.mockResolvedValue({ smallTradeRule: {} })
    mockPayoutFind.mockClear()
    await service.createEscrow(input('MULTISIG_TAPROOT'), 'buyer-1')
    expect(mockPayoutFind).not.toHaveBeenCalled()
  })
})

describe('createEscrow(): a refusal of the committed fee snapshot is propagated, and nothing is stored', () => {
  const { escrowFeeSnapshotService } = require('../src/modules/open-settlement/escrow-fee-snapshot.service')
  const { AppError } = require('../src/common/errors')

  it("a committed rate above the node's ceiling: createEscrow rejects with the same 409 FEE_RATE_ABOVE_CEILING and never calls repo.create", async () => {
    mockLock.mockReset(); mockFindById.mockReset(); mockPolicyFind.mockReset(); mockPayoutFind.mockReset()
    const repoCreate = jest.fn()
    const service = new EscrowService({ create: repoCreate } as any)
    mockFindById.mockResolvedValue(trade({ tradeIntentId: 'anchor-1' }))
    mockLock.mockResolvedValue({ row: { ...pair('pair-1', 'MULTISIG_TAPROOT'), feePolicyVersionId: 'committed-1' }, readiness: { ok: true }, t: new Date() })
    escrowFeeSnapshotService.computeCommittedSnapshotFields.mockRejectedValueOnce(new AppError("escrow refused: the committed fee rate is above this node's ceiling", 409, 'FEE_RATE_ABOVE_CEILING'))

    await expect(service.createEscrow(input('MULTISIG_TAPROOT'), 'buyer-1')).rejects.toMatchObject({ statusCode: 409, code: 'FEE_RATE_ABOVE_CEILING' })
    expect(escrowFeeSnapshotService.computeCommittedSnapshotFields).toHaveBeenLastCalledWith('MULTISIG_TAPROOT', '0.001', 'committed-1', txMarker)
    expect(repoCreate).not.toHaveBeenCalled()
  })
})

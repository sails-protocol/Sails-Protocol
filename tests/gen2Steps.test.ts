// Gen-2 escrow steps: the caller's own steps and next action, to resume the same escrow. In-memory tables only.
import { Prisma } from '@prisma/client'
import { EscrowError, ForbiddenError, NotFoundError, ValidationError } from '../src/common/errors'

const ESCROW_ID = '5d1f7a0e-3c2b-4e8f-9a6d-2b7c4e1f0a93'
const FUNDED = 'cd'.repeat(32)
const BUYER_ADDR = 'bcrt1q6rz28mcfaxtmd6v789l9rrlrusdprr9pz3cppk'
const SELLER_ADDR = 'bcrt1qw508d6qejxtdg4y5r3zarvary0c5xw7kygt080'

type Row = Record<string, any>
let mockConfig: any
let escrowRow: Row | null
let tables: Record<string, Row[]>
const matches = (r: Row, where: Row) => Object.entries(where).every(([k, v]) => (v && typeof v === 'object' && 'in' in v ? (v.in as unknown[]).includes(r[k]) : r[k] === v))
const table = (name: string) => ({
  findMany: async ({ where }: { where: Row }) => tables[name].filter((r) => matches(r, where)),
  findUnique: async ({ where }: { where: Row }) => tables[name].find((r) => matches(r, where)) ?? null,
})
const mockDb: any = {
  escrow: { findUnique: async () => escrowRow },
  gen2EscrowPolicy: table('policies'),
  gen2EscrowPublicPolicy: table('publicPolicies'),
  gen2EscrowKey: table('keys'),
  gen2EscrowLeafKey: table('leafKeys'),
  gen2KeyPossession: table('possessions'),
  gen2DescriptorConfirmation: table('confirmations'),
  gen2DestinationAuthorization: table('destinations'),
  gen2SpendPlan: table('plans'),
  gen2SpendSignature: table('signatures'),
  gen2SpendBroadcast: table('broadcasts'),
  gen2RecoveryFileRecord: {
    ...table('recoveryFiles'),
    findUnique: async ({ where }: { where: Row }) => tables.recoveryFiles.find((r) => r.escrowId === where.escrowId_role.escrowId && r.role === where.escrowId_role.role) ?? null,
    create: async ({ data }: { data: Row }) => {
      if (mockRace) { tables.recoveryFiles.push(data); throw new Prisma.PrismaClientKnownRequestError('unique', { code: 'P2002', clientVersion: 'test' }) }
      tables.recoveryFiles.push(data)
      return data
    },
  },
}
let mockRace = false
jest.mock('../src/common/logger', () => ({ childLogger: () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn() }) }))
jest.mock('../src/config', () => ({ get config() { return mockConfig } }))
jest.mock('../src/common/database', () => ({ get prisma() { return mockDb } }))
jest.mock('../src/common/redis', () => ({ redis: {} }))
jest.mock('../src/common/redis/atomic-consume', () => ({ atomicConsume: async () => null }))
// The explorer as the steps read sees it: per txid, its block height (null = unconfirmed) and whether the explorer knows it.
let mockChain: { tip: number; txs: Record<string, { height: number | null; exists: boolean }>; down: boolean; utxos: Record<string, { confirmed: boolean; value?: number }[]> }
jest.mock('../src/modules/open-settlement/multisig.provider', () => ({
  fetchChainTipHeight: async () => mockChain.tip,
  fetchAddressUtxos: async (address: string) => {
    if (mockChain.down) throw new Error('explorer API returned 503')
    return (mockChain.utxos[address] ?? []).map((u, vout) => ({ txid: FUNDED, vout, value: u.value ?? 100000, status: { confirmed: u.confirmed } }))
  },
  fetchTransactionConfirmationStatus: async (txid: string) => {
    if (mockChain.down) throw new Error('explorer API returned 503')
    const t = mockChain.txs[txid]
    return { confirmed: t?.height != null, blockHeight: t?.height ?? null } // an unknown txid reads "unconfirmed", like the real explorer
  },
  fetchTransactionExistence: async (txid: string) => ({ exists: !!mockChain.txs[txid]?.exists, confirmed: mockChain.txs[txid]?.height != null }),
  fetchFeeRateSatsPerVByte: async () => { if (mockFee === null) throw new Error('no estimate'); return mockFee },
}))
// The network fee estimate the amount floor reads (sat/vB; null = unavailable), and the due spend's fee state.
let mockFee: number | null = 2
let mockSpendFee: unknown = null
let mockSigning: any = null
let mockSeen: { txid: string; seen: boolean; unavailable: boolean } | null = null
jest.mock('../src/modules/open-settlement/gen2-spend.service', () => ({ gen2SpendFeeView: async () => mockSpendFee, gen2SpendSigningView: async () => mockSigning, gen2SpendSeen: async () => mockSeen }))
// The payment window (gen2-window.ts) and the funding certainty it reads: no window and certain funding unless a test sets them.
let mockWindow: { minutes: number; startsAt: Date; endsAt: Date; open: boolean } | null = null
let mockUncertain = false
jest.mock('../src/modules/open-settlement/gen2-window', () => ({ gen2PaymentWindow: async () => mockWindow }))
jest.mock('../src/modules/open-settlement/escrow-funding-evidence.service', () => ({ escrowFundingEvidenceService: { isFundingUnproven: async () => mockUncertain } }))
jest.mock('../src/modules/open-settlement/gen2-gate', () => ({
  ...jest.requireActual('../src/modules/open-settlement/gen2-gate'),
  gen2OperatorsOfPair: async () => ['arb-1', 'arb-2', 'arb-3'],
}))

import { gen2StepsFor, recordGen2RecoveryFile } from '../src/modules/open-settlement/gen2-steps.service'
import { resetGen2FeeEstimateCache } from '../src/modules/open-settlement/gen2-floor'
import { buildGen2Policy, gen2EscrowFromPolicy } from '../src/modules/open-settlement/gen2-btc'
import type { EscrowStepsView } from '../packages/sails-sdk/src/modules/settlement'

// The SDK's public type for GET …/steps is the service's real result: a change on either side fails type checking.
type StepsResult = Awaited<ReturnType<typeof gen2StepsFor>>
export const stepsTypeMatches: [StepsResult extends EscrowStepsView ? true : false, EscrowStepsView['roles'][number]['next'] extends StepsResult['roles'][number]['next'] ? true : false, EscrowStepsView['release']['state'] extends StepsResult['release']['state'] ? true : false] = [true, true, true]

const row = (role: string, extra: Row = {}) => ({ escrowId: ESCROW_ID, role, ...extra })
const nextOf = async (participantId: string, role = participantId.startsWith('buyer') ? 'BUYER' : participantId.startsWith('seller') ? 'SELLER' : 'ARBITER_1') =>
  (await gen2StepsFor(ESCROW_ID, participantId)).roles.find((r: Row) => r.role === role)!.next

beforeEach(() => {
  mockSeen = null
  mockWindow = null
  mockUncertain = false
  mockConfig = { features: { gen2TaprootEscrow: true, fundingOpen: true }, multisig: { network: 'regtest', requiredConfirmations: 2 } }
  mockFee = 2
  mockSpendFee = null
  mockSigning = null
  resetGen2FeeEstimateCache()
  mockChain = { tip: 100, txs: {}, down: false, utxos: {} }
  escrowRow = { id: ESCROW_ID, type: 'MULTISIG_TAPROOT', status: 'CREATED', commitmentPairId: 'pair-1', lockedAmount: '0.001', asset: 'BTC', txLockId: null, txLockVout: null, trade: { buyerId: 'buyer-1', sellerId: 'seller-1' } }
  tables = { policies: [], publicPolicies: [], keys: [], leafKeys: [], possessions: [], confirmations: [], destinations: [], plans: [], signatures: [], broadcasts: [], recoveryFiles: [] }
  mockRace = false
})

// A real recorded policy (five test account keys), so the deposit rule itself runs: the node rebuilds it and compares checksums.
const FIVE = [
  'tpubDE1nChiZPpv5nFyAfJrQ81Hf98A8P4AvG4JDiJeWgtuwRchEQ9MZQ8yEhCxAVSyET56NqrdfFpMD1PfATccffxJXPqnhqj5oi8udne296H1',
  'tpubDF3e1f7CuDY6DSgFWWWVrsobRR6sEavEAe5uxZAJwNb1Aqfakvq9nGENTvFKn1PyLCGuypt7FhBxKZ5ftXxFUiFQF4oS2Yucvw3NXPGQDH9',
  'tpubDDvEMFzrnV4SS8acCUbCNske7eKbqER2DXm6Vu1wme4zer8D1kyMeF3zC76KaDDUkRWrsDjg2nwkNMPbneb8FRd5TDdVLHgxRBaaQYHEuHd',
  'tpubDEpNs2qGFD7Xur9XNo6DhkcMCr31FQbjoxrk27j8hQEdnmMP61gpaJaBtWZYmj4UAitCyT43QHnGqeP3gpHZfx2PBWG99ei41VMjJHhz1CQ',
  'tpubDFUyVnrY5CGR7aRtQMrEmqwyZRSS2AtQHetEtZatT7M884KaF6yjDzcrb98iQHqPD7oKxu9KkNsJ7aPSnjkQAnZjKHDSBUDDC8JAmPw4uc7',
]
const POLICY = buildGen2Policy({ buyer: FIVE[0], seller: FIVE[1], arbiters: [FIVE[2], FIVE[3], FIVE[4]] }, 'regtest')
const OUT = gen2EscrowFromPolicy(POLICY, 'regtest')
const ESCROW_ADDR = OUT.address
const CHECKSUM = OUT.descriptor.slice(-8)
const policyRow = () => ({ escrowId: ESCROW_ID, network: 'regtest', template: POLICY.template, keys: POLICY.keys, descriptorChecksum: CHECKSUM, address: OUT.address, outputScript: OUT.outputScript })
const ALL_ROLES = ['BUYER', 'SELLER', 'ARBITER_1', 'ARBITER_2', 'ARBITER_3']
const readyForDeposit = () => {
  tables.policies.push(policyRow())
  for (const r of ALL_ROLES) { tables.keys.push(row(r)); tables.possessions.push(row(r)) }
  tables.confirmations.push(row('BUYER', { descriptorChecksum: CHECKSUM }), row('SELLER', { descriptorChecksum: CHECKSUM }))
}

describe("gen-2 steps: deposit, binding and the payment mark", () => {
  it("the deposit address is offered only by the deposit rule itself: every role proved its key and both parties confirmed this policy's checksum", async () => {
    tables.policies.push(policyRow())
    for (const r of ALL_ROLES) tables.keys.push(row(r))
    for (const r of ALL_ROLES.slice(0, 4)) tables.possessions.push(row(r))
    tables.confirmations.push(row('BUYER', { descriptorChecksum: CHECKSUM }), row('SELLER', { descriptorChecksum: CHECKSUM }))
    expect((await gen2StepsFor(ESCROW_ID, 'buyer-1')).deposit).toBeNull() // one arbiter has not proved its key
    tables.possessions.push(row('ARBITER_3'))
    tables.confirmations.pop()
    expect((await gen2StepsFor(ESCROW_ID, 'buyer-1')).deposit).toBeNull() // the seller has not confirmed the descriptor
    tables.confirmations.push(row('SELLER', { descriptorChecksum: 'qqqqqqqq' }))
    expect((await gen2StepsFor(ESCROW_ID, 'buyer-1')).deposit).toBeNull() // a confirmation of another checksum does not count
    tables.confirmations.pop()
    tables.confirmations.push(row('SELLER', { descriptorChecksum: CHECKSUM }))
    expect((await gen2StepsFor(ESCROW_ID, 'buyer-1')).deposit).toEqual({ address: ESCROW_ADDR, amount: '0.00100000', asset: 'BTC' })
    expect((await gen2StepsFor(ESCROW_ID, 'arb-1')).deposit).toEqual({ address: ESCROW_ADDR, amount: '0.00100000', asset: 'BTC' })
  })

  it("the seller is asked to bind once a confirmed output pays the address; unconfirmed, the buyer, or a failing explorer still wait", async () => {
    readyForDeposit()
    expect(await nextOf('seller-1')).toBe('wait-for-funding')
    mockChain.utxos[ESCROW_ADDR] = [{ confirmed: false }]
    expect(await nextOf('seller-1')).toBe('wait-for-funding') // seen in the mempool only: binding would be refused for depth
    mockChain.utxos[ESCROW_ADDR] = [{ confirmed: true }]
    expect(await nextOf('seller-1')).toBe('bind-deposit')
    expect(await nextOf('buyer-1')).toBe('wait-for-funding') // only the seller locks
    expect(await nextOf('arb-1')).toBe('wait-for-funding')
    mockChain.down = true
    expect(await nextOf('seller-1')).toBe('wait-for-funding') // no reading is not a deposit, and the steps still answer
    mockChain.down = false
    Object.assign(escrowRow!, { status: 'FUNDS_LOCKED', txLockId: FUNDED, txLockVout: 0 })
    expect(await nextOf('seller-1')).toBe('authorize-destination') // bound: the address is no longer read
  })

  it("while funding is closed the address is not given for a new deposit, and one already sent is still bound", async () => {
    readyForDeposit()
    mockConfig.features.fundingOpen = false
    mockChain.utxos[ESCROW_ADDR] = [{ confirmed: true }]
    expect(await gen2StepsFor(ESCROW_ID, 'seller-1')).toMatchObject({ deposit: { address: ESCROW_ADDR }, depositObserved: 'confirmed' })
    expect(await nextOf('seller-1')).toBe('bind-deposit')
    for (const nothingOfTheAmount of [{}, { [ESCROW_ADDR]: [{ confirmed: true, value: 99000 }] }]) {
      mockChain.utxos = nothingOfTheAmount
      for (const who of ['buyer-1', 'seller-1']) {
        expect(await gen2StepsFor(ESCROW_ID, who)).toMatchObject({ deposit: null, depositRefusal: { code: 'FUNDING_CLOSED' } })
      }
    }
    mockChain.down = true
    expect(await gen2StepsFor(ESCROW_ID, 'seller-1')).toMatchObject({ deposit: null, depositRefusal: { code: 'FUNDING_CLOSED' } })
  })

  it("a cancelled trade is never offered the payment nor its mark; its refund and its dispute stay", async () => {
    readyForDeposit()
    Object.assign(escrowRow!, { status: 'FUNDS_LOCKED', txLockId: FUNDED, txLockVout: 0 })
    tables.destinations.push(row('SELLER', { address: SELLER_ADDR, fundingTxid: FUNDED, fundingVout: 0 }))
    Object.assign(escrowRow!.trade, { status: 'CANCELLED' })
    expect(await nextOf('buyer-1')).toBe('authorize-destination') // the refund needs both payout addresses first
    tables.destinations.push(row('BUYER', { address: BUYER_ADDR, fundingTxid: FUNDED, fundingVout: 0 }))
    expect((await gen2StepsFor(ESCROW_ID, 'buyer-1')).allowed).toEqual({ canPay: false, canMark: false, canRequestRefund: true, canSignRefund: true, canDispute: true })
    expect(await nextOf('buyer-1')).toBe('wait-for-spend')
    Object.assign(escrowRow!.trade, { status: 'ACTIVE' })
    expect(await nextOf('buyer-1')).toBe('mark-payment')
  })

  it("a cancelled trade gives no deposit address, even with the deposit already there; the seller can still record it", async () => {
    readyForDeposit()
    Object.assign(escrowRow!.trade, { status: 'CANCELLED' })
    expect(await gen2StepsFor(ESCROW_ID, 'seller-1')).toMatchObject({ deposit: null, depositRefusal: { code: 'TRADE_CANCELLED' } })
    expect(await nextOf('seller-1')).toBe('wait-for-funding')
    mockChain.utxos[ESCROW_ADDR] = [{ confirmed: true, value: 100000 }]
    expect(await gen2StepsFor(ESCROW_ID, 'seller-1')).toMatchObject({ deposit: null, depositObserved: 'confirmed', depositRefusal: { code: 'TRADE_CANCELLED' } })
    expect(await nextOf('seller-1')).toBe('bind-deposit')
    tables.keys = []
    expect(await nextOf('buyer-1')).toBe('wait-for-funding') // no key is asked for
  })

  it("the deposit address is held back, with the node's reason by code, while the amount does not clear the floor", async () => {
    readyForDeposit()
    escrowRow!.lockedAmount = '0.00005' // 5,000 sats: under the floor at 2 sat/vB with the margin
    const s = await gen2StepsFor(ESCROW_ID, 'seller-1')
    expect(s.deposit).toBeNull()
    expect(s.depositRefusal).toMatchObject({ code: 'GEN2_FEE_TOO_HIGH_FOR_AMOUNT', details: [expect.objectContaining({ amountSats: '5000', state: 'ok' })] })
    expect(s.roles[0].next).toBe('wait-for-funding')
    escrowRow!.lockedAmount = '0.001'
    expect(await gen2StepsFor(ESCROW_ID, 'seller-1')).toMatchObject({ deposit: { address: ESCROW_ADDR }, depositRefusal: null })
  })

  it("a confirmed deposit of another value is reported (expected and seen, in sats) and never offered for binding; unconfirmed or exact is not", async () => {
    readyForDeposit()
    mockChain.utxos[ESCROW_ADDR] = [{ confirmed: false, value: 99000 }]
    expect(await gen2StepsFor(ESCROW_ID, 'seller-1')).toMatchObject({ depositMismatch: null })
    mockChain.utxos[ESCROW_ADDR] = [{ confirmed: true, value: 99000 }, { confirmed: true, value: 1000 }]
    const s = await gen2StepsFor(ESCROW_ID, 'seller-1')
    expect(s).toMatchObject({ depositMismatch: { expectedSats: '100000', seenSats: ['99000', '1000'] }, depositRefusal: null })
    expect(s.roles[0].next).toBe('wait-for-funding')
    expect((await gen2StepsFor(ESCROW_ID, 'buyer-1')).depositMismatch).toBeNull() // only the seller, who binds
    mockChain.utxos[ESCROW_ADDR] = [{ confirmed: true, value: 99000 }, { confirmed: true, value: 100000 }]
    const exact = await gen2StepsFor(ESCROW_ID, 'seller-1')
    expect(exact).toMatchObject({ depositMismatch: null })
    expect(exact.roles[0].next).toBe('bind-deposit')
  })

  it("a deposit of the exact amount is 'detected' while unconfirmed and 'confirmed' after, for every role; never held back, never bound before", async () => {
    readyForDeposit()
    escrowRow!.lockedAmount = '0.00005' // under the floor: a detected deposit is still never shown as held back
    expect(await gen2StepsFor(ESCROW_ID, 'seller-1')).toMatchObject({ depositObserved: null, deposit: null, depositRefusal: { code: 'GEN2_FEE_TOO_HIGH_FOR_AMOUNT' } })
    mockChain.utxos[ESCROW_ADDR] = [{ confirmed: false, value: 5000 }]
    const detected = await gen2StepsFor(ESCROW_ID, 'seller-1')
    expect(detected).toMatchObject({ depositObserved: 'detected', depositRefusal: null, deposit: { address: ESCROW_ADDR }, funded: null })
    expect(detected.roles[0].next).toBe('wait-for-funding')
    expect(await gen2StepsFor(ESCROW_ID, 'buyer-1')).toMatchObject({ depositObserved: 'detected', depositRefusal: null })
    mockChain.utxos[ESCROW_ADDR] = [{ confirmed: false, value: 4999 }] // another value, unconfirmed: nothing detected
    expect(await gen2StepsFor(ESCROW_ID, 'seller-1')).toMatchObject({ depositObserved: null, depositMismatch: null })
    mockChain.utxos[ESCROW_ADDR] = [{ confirmed: true, value: 5000 }]
    const confirmed = await gen2StepsFor(ESCROW_ID, 'seller-1')
    expect(confirmed).toMatchObject({ depositObserved: 'confirmed', depositRefusal: null })
    expect(confirmed.roles[0].next).toBe('bind-deposit')
    Object.assign(escrowRow!, { status: 'FUNDS_LOCKED', txLockId: FUNDED, txLockVout: 0 })
    expect(await gen2StepsFor(ESCROW_ID, 'seller-1')).toMatchObject({ depositObserved: null, funded: { txid: FUNDED } })
  })

  it("a failed read of the deposit address says so to every role, before and after the deposit was seen; an empty answer does not; nothing else in the answer changes", async () => {
    readyForDeposit()
    const read = async (who: string) => (await gen2StepsFor(ESCROW_ID, who)) as Record<string, unknown>
    const empty = await read('seller-1')
    expect(empty).toMatchObject({ depositCheckUnavailable: false, depositObserved: null, deposit: { address: ESCROW_ADDR } })
    mockChain.down = true
    const failed = await read('seller-1')
    expect(failed).toEqual({ ...empty, depositCheckUnavailable: true }) // the address, the refusal, the next step and what is allowed are the same
    expect(JSON.stringify(failed)).not.toContain('503') // the fact only, never the error
    for (const who of ['buyer-1', 'arb-1']) expect(await read(who)).toMatchObject({ depositCheckUnavailable: true, depositObserved: null })
    for (const confirmed of [false, true]) {
      mockChain.utxos[ESCROW_ADDR] = [{ confirmed }]
      mockChain.down = false
      expect(await read('seller-1')).toMatchObject({ depositCheckUnavailable: false, depositObserved: confirmed ? 'confirmed' : 'detected' })
      mockChain.down = true
      expect(await read('seller-1')).toMatchObject({ depositCheckUnavailable: true, depositObserved: null, depositMismatch: null })
    }
    Object.assign(escrowRow!, { status: 'FUNDS_LOCKED', txLockId: FUNDED, txLockVout: 0 })
    expect(await read('seller-1')).toMatchObject({ depositCheckUnavailable: false, funded: { txid: FUNDED } }) // bound: that address is no longer read (depositChain says its own)
  })

  it("a cancelled trade keeps its own refusal while the read fails: no address, and the failure is said too", async () => {
    readyForDeposit()
    escrowRow!.trade.status = 'CANCELLED'
    for (const down of [false, true]) {
      mockChain.down = down
      expect(await gen2StepsFor(ESCROW_ID, 'seller-1')).toMatchObject({ deposit: null, depositRefusal: { code: 'TRADE_CANCELLED' }, depositCheckUnavailable: down })
    }
  })

  it("before there is a deposit address nothing was read, so nothing failed", async () => {
    mockChain.down = true
    expect(await gen2StepsFor(ESCROW_ID, 'seller-1')).toMatchObject({ deposit: null, depositCheckUnavailable: false })
  })

  it("third-party dust, another value or two exact outputs before the deposit do not count as paid: the floor still holds the address back", async () => {
    readyForDeposit()
    escrowRow!.lockedAmount = '0.00005' // under the floor
    for (const utxos of [[{ confirmed: true, value: 546 }], [{ confirmed: false, value: 4999 }], [{ confirmed: false, value: 5000 }, { confirmed: false, value: 5000 }]]) {
      mockChain.utxos[ESCROW_ADDR] = utxos
      expect(await gen2StepsFor(ESCROW_ID, 'seller-1')).toMatchObject({ deposit: null, depositRefusal: { code: 'GEN2_FEE_TOO_HIGH_FOR_AMOUNT' } })
    }
    mockChain.utxos[ESCROW_ADDR] = [{ confirmed: true, value: 546 }, { confirmed: false, value: 5000 }] // then the right deposit arrives
    expect(await gen2StepsFor(ESCROW_ID, 'seller-1')).toMatchObject({ deposit: { address: ESCROW_ADDR }, depositRefusal: null, depositObserved: 'detected' })
  })

  it("no fee reading holds the address back with its own code; the steps still answer", async () => {
    readyForDeposit()
    mockFee = null
    const s = await gen2StepsFor(ESCROW_ID, 'buyer-1')
    expect(s).toMatchObject({ deposit: null, depositRefusal: { code: 'GEN2_FEE_ESTIMATE_UNAVAILABLE' } })
  })

  it("never once a deposit is seen or bound: money already sent is always bound", async () => {
    readyForDeposit()
    escrowRow!.lockedAmount = '0.00005'
    mockChain.utxos[ESCROW_ADDR] = [{ confirmed: true, value: 5000 }]
    const seen = await gen2StepsFor(ESCROW_ID, 'seller-1')
    expect(seen).toMatchObject({ deposit: { address: ESCROW_ADDR }, depositRefusal: null })
    expect(seen.roles[0].next).toBe('bind-deposit')
    Object.assign(escrowRow!, { status: 'FUNDS_LOCKED', txLockId: FUNDED, txLockVout: 0 })
    mockFee = 30 // above the cap
    expect(await gen2StepsFor(ESCROW_ID, 'seller-1')).toMatchObject({ depositRefusal: null, funded: { txid: FUNDED } })
  })

  it("the due spend's fee state is reported before its plan, and not once a spend is recorded", async () => {
    readyForDeposit()
    Object.assign(escrowRow!, { status: 'PAYMENT_PENDING', txLockId: FUNDED, txLockVout: 0 })
    mockSpendFee = { kind: 'RELEASE', path: 'BILATERAL', state: 'GEN2_FEE_TOO_HIGH_FOR_AMOUNT', nothingSent: true, chain: { feeRateSatPerVb: 2 } }
    expect((await gen2StepsFor(ESCROW_ID, 'buyer-1')).spendFee).toEqual(mockSpendFee)
    tables.broadcasts.push({ escrowId: ESCROW_ID, txid: 'cd'.repeat(32) })
    expect((await gen2StepsFor(ESCROW_ID, 'buyer-1')).spendFee).toBeNull()
  })

  it("a buyer who signed this deposit's refund is not asked to mark the payment (the node refuses it): it waits for the refund", async () => {
    const { Psbt } = require('bitcoinjs-lib')
    const refundOf = new Psbt(); refundOf.addInput({ hash: FUNDED, index: 0 })
    readyForDeposit()
    Object.assign(escrowRow!, { status: 'FUNDS_LOCKED', txLockId: FUNDED, txLockVout: 0 })
    tables.destinations.push(row('BUYER', { address: BUYER_ADDR, fundingTxid: FUNDED, fundingVout: 0 }), row('SELLER', { address: SELLER_ADDR, fundingTxid: FUNDED, fundingVout: 0 }))
    tables.plans.push({ escrowId: ESCROW_ID, kind: 'REFUND', path: 'BILATERAL', txid: 'ab'.repeat(32), psbt: refundOf.toBase64() })
    tables.signatures.push(row('BUYER', { txid: 'ab'.repeat(32), path: 'BILATERAL', pubkey: '11'.repeat(32), signature: 'ee'.repeat(64) }))
    expect(await nextOf('buyer-1')).toBe('wait-for-spend')
    expect(await nextOf('seller-1')).toBe('sign-spend') // the seller can still complete the refund
  })

  it("during a dispute no party is asked to sign a cooperative plan: only the ruling's spend is signed", async () => {
    readyForDeposit()
    Object.assign(escrowRow!, { status: 'DISPUTED', txLockId: FUNDED, txLockVout: 0 })
    tables.destinations.push(row('BUYER', { address: BUYER_ADDR, fundingTxid: FUNDED, fundingVout: 0 }), row('SELLER', { address: SELLER_ADDR, fundingTxid: FUNDED, fundingVout: 0 }))
    tables.plans.push({ escrowId: ESCROW_ID, kind: 'REFUND', path: 'BILATERAL', txid: 'ab'.repeat(32) }, { escrowId: ESCROW_ID, kind: 'RELEASE', path: 'BILATERAL', txid: 'ac'.repeat(32) })
    for (const who of ['buyer-1', 'seller-1']) {
      const mine = (await gen2StepsFor(ESCROW_ID, who)).roles[0]
      expect(mine).toMatchObject({ pending: [] })
      expect(mine.next).not.toBe('sign-spend')
    }
    escrowRow!.status = 'FUNDS_LOCKED' // outside the dispute the same plans are offered again
    expect((await gen2StepsFor(ESCROW_ID, 'buyer-1')).roles[0].pending).toEqual([{ kind: 'REFUND', path: 'BILATERAL', txid: 'ab'.repeat(32) }, { kind: 'RELEASE', path: 'BILATERAL', txid: 'ac'.repeat(32) }])
  })

  it("after both destinations the buyer marks the payment and the seller waits; a spend asked for comes first", async () => {
    readyForDeposit()
    Object.assign(escrowRow!, { status: 'FUNDS_LOCKED', txLockId: FUNDED, txLockVout: 0 })
    tables.destinations.push(row('BUYER', { address: BUYER_ADDR, fundingTxid: FUNDED, fundingVout: 0 }))
    expect(await nextOf('buyer-1')).toBe('wait-for-other-destination') // the seller's payout address is still missing: no payment yet
    expect(await nextOf('seller-1')).toBe('authorize-destination')
    tables.destinations.pop()
    tables.destinations.push(row('BUYER', { address: BUYER_ADDR, fundingTxid: FUNDED, fundingVout: 0 }), row('SELLER', { address: SELLER_ADDR, fundingTxid: FUNDED, fundingVout: 0 }))
    expect(await nextOf('buyer-1')).toBe('mark-payment')
    expect(await nextOf('seller-1')).toBe('wait-for-payment')
    expect(await nextOf('arb-1')).toBe('wait-for-spend')
    tables.plans.push({ escrowId: ESCROW_ID, kind: 'REFUND', path: 'BILATERAL', txid: 'ab'.repeat(32) })
    expect(await nextOf('buyer-1')).toBe('sign-spend')
    // Once the payment is marked, that refund can no longer be signed (the node refuses it): not a step any more.
    escrowRow!.status = 'PAYMENT_PENDING'
    expect(await nextOf('buyer-1')).toBe('wait-for-spend')
    expect((await gen2StepsFor(ESCROW_ID, 'buyer-1')).roles[0]).toMatchObject({ pending: [] })
    // The seller who signed it still sees it as signed: the history is kept.
    tables.signatures.push(row('SELLER', { txid: 'ab'.repeat(32), path: 'BILATERAL', pubkey: '22'.repeat(32), signature: 'ff'.repeat(64) }))
    expect((await gen2StepsFor(ESCROW_ID, 'seller-1')).roles[0]).toMatchObject({ signed: [{ kind: 'REFUND', path: 'BILATERAL', txid: 'ab'.repeat(32) }], pending: [] })
    tables.signatures.pop()
    escrowRow!.status = 'FUNDS_LOCKED'
    tables.plans.pop()
    escrowRow!.status = 'PAYMENT_PENDING'
    expect(await nextOf('buyer-1')).toBe('wait-for-spend')
    expect(await nextOf('seller-1')).toBe('wait-for-spend')
  })

  it("deadlines and allowed (prazos v6 §1.2-1.7): the window as the node derives it, and what it allows now", async () => {
    readyForDeposit()
    Object.assign(escrowRow!, { status: 'FUNDS_LOCKED', txLockId: FUNDED, txLockVout: 0 })
    tables.destinations.push(row('BUYER', { address: BUYER_ADDR, fundingTxid: FUNDED, fundingVout: 0 }), row('SELLER', { address: SELLER_ADDR, fundingTxid: FUNDED, fundingVout: 0 }))
    const startsAt = new Date('2026-12-19T10:00:00.000Z'); const endsAt = new Date('2026-12-19T10:30:00.000Z')
    // No window (V2 terms or an escrow from before): today's behaviour; paying is allowed as the mark-payment step says.
    let s = await gen2StepsFor(ESCROW_ID, 'buyer-1')
    expect(s.deadlines).toBeNull()
    expect(s.allowed).toEqual({ canPay: true, canMark: true, canRequestRefund: true, canSignRefund: true, canDispute: true })
    // Window open: the buyer may pay; the seller's refund is not offered (the node refuses its signature).
    mockWindow = { minutes: 30, startsAt, endsAt, open: true }
    s = await gen2StepsFor(ESCROW_ID, 'seller-1')
    expect(s.deadlines).toEqual({ windowMinutes: 30, windowStartsAt: startsAt.toISOString(), windowEndsAt: endsAt.toISOString(), windowOpen: true })
    expect(s.allowed).toEqual({ canPay: true, canMark: true, canRequestRefund: false, canSignRefund: false, canDispute: true })
    // The buyer signed the refund (gave up): no payment, no mark; the seller may sign it.
    tables.plans.push({ escrowId: ESCROW_ID, kind: 'REFUND', path: 'BILATERAL', txid: 'ab'.repeat(32) })
    tables.signatures.push({ escrowId: ESCROW_ID, role: 'BUYER', txid: 'ab'.repeat(32), path: 'BILATERAL' })
    s = await gen2StepsFor(ESCROW_ID, 'seller-1')
    expect(s.allowed).toMatchObject({ canPay: false, canMark: false, canRequestRefund: false, canSignRefund: true })
    tables.signatures.pop(); tables.plans.pop()
    // Window ended: no new payment is asked for (a late mark stays possible); the seller may ask for and sign the refund.
    mockWindow = { minutes: 30, startsAt, endsAt, open: false }
    s = await gen2StepsFor(ESCROW_ID, 'buyer-1')
    expect(s.allowed).toEqual({ canPay: false, canMark: true, canRequestRefund: true, canSignRefund: true, canDispute: true })
    // Uncertain funding (4.1-12/13): never pay, never mark, whatever the window.
    mockWindow = { minutes: 30, startsAt, endsAt, open: true }
    mockUncertain = true
    s = await gen2StepsFor(ESCROW_ID, 'buyer-1')
    expect(s.allowed).toMatchObject({ canPay: false, canMark: false })
    mockUncertain = false
    // After the mark: nothing to pay; the dispute stays open (the window never closes it).
    escrowRow!.status = 'PAYMENT_PENDING'
    s = await gen2StepsFor(ESCROW_ID, 'buyer-1')
    expect(s.allowed).toEqual({ canPay: false, canMark: false, canRequestRefund: false, canSignRefund: false, canDispute: true })
  })

  it("allowed offers the mark and the refund only with the payout authorizations those actions require, for the funded outpoint", async () => {
    readyForDeposit()
    Object.assign(escrowRow!, { status: 'FUNDS_LOCKED', txLockId: FUNDED, txLockVout: 0 })
    const allowed = async (who: string) => (await gen2StepsFor(ESCROW_ID, who)).allowed
    // No authorization: markPaymentSent (GEN2_PAYOUT_ADDRESSES_REQUIRED) and the refund's facts() would refuse.
    expect(await allowed('buyer-1')).toEqual({ canPay: false, canMark: false, canRequestRefund: false, canSignRefund: false, canDispute: true })
    expect(await nextOf('buyer-1')).toBe('authorize-destination')
    // Only the seller (the refund's payee): the refund is offered, the mark is not.
    tables.destinations.push(row('SELLER', { address: SELLER_ADDR, fundingTxid: FUNDED, fundingVout: 0 }))
    expect(await allowed('seller-1')).toEqual({ canPay: false, canMark: false, canRequestRefund: true, canSignRefund: true, canDispute: true })
    // The buyer's authorization for another outpoint of the deposit counts for nothing.
    tables.destinations.push(row('BUYER', { address: BUYER_ADDR, fundingTxid: FUNDED, fundingVout: 1 }))
    expect(await allowed('buyer-1')).toMatchObject({ canPay: false, canMark: false })
    expect(await nextOf('buyer-1')).toBe('wait-for-other-destination')
    // The seller's authorization for another outpoint, with the buyer's for this one: no refund, no mark.
    tables.destinations.length = 0
    tables.destinations.push(row('BUYER', { address: BUYER_ADDR, fundingTxid: FUNDED, fundingVout: 0 }), row('SELLER', { address: SELLER_ADDR, fundingTxid: FUNDED, fundingVout: 1 }))
    expect(await allowed('seller-1')).toEqual({ canPay: false, canMark: false, canRequestRefund: false, canSignRefund: false, canDispute: true })
    // Both for the funded outpoint: everything the actions accept.
    tables.destinations.length = 0
    tables.destinations.push(row('BUYER', { address: BUYER_ADDR, fundingTxid: FUNDED, fundingVout: 0 }), row('SELLER', { address: SELLER_ADDR, fundingTxid: FUNDED, fundingVout: 0 }))
    expect(await allowed('buyer-1')).toEqual({ canPay: true, canMark: true, canRequestRefund: true, canSignRefund: true, canDispute: true })
  })

  it("request-spend: the seller for the due cooperative release, the favoured party after a ruling; never the buyer, the loser or an operator; never while the fee is refused", async () => {
    readyForDeposit()
    Object.assign(escrowRow!, { status: 'PAYMENT_PENDING', txLockId: FUNDED, txLockVout: 0 })
    tables.destinations.push(row('BUYER', { address: BUYER_ADDR, fundingTxid: FUNDED, fundingVout: 0 }), row('SELLER', { address: SELLER_ADDR, fundingTxid: FUNDED, fundingVout: 0 }))
    mockSigning = { due: { kind: 'RELEASE', path: 'BILATERAL', payee: 'BUYER' }, plan: null }
    mockSpendFee = { kind: 'RELEASE', path: 'BILATERAL', state: 'ok', chain: {} }
    expect(await nextOf('seller-1')).toBe('request-spend')
    expect(await nextOf('buyer-1')).toBe('wait-for-spend')
    expect(await nextOf('arb-1')).toBe('wait-for-spend')
    expect((await gen2StepsFor(ESCROW_ID, 'seller-1')).spendSigning).toBeNull()
    // Only a fee read as fitting now offers the request: any refusal, or no reading at all, offers nothing.
    for (const state of ['GEN2_FEE_RATE_ABOVE_CAP', 'GEN2_FEE_TOO_HIGH_FOR_AMOUNT', 'GEN2_FEE_ESTIMATE_UNAVAILABLE', 'GEN2_FEE_ESTIMATE_STALE']) {
      mockSpendFee = { kind: 'RELEASE', path: 'BILATERAL', state, nothingSent: true, chain: {} }
      expect(await nextOf('seller-1')).toBe('wait-for-spend')
    }
    mockSpendFee = null
    expect(await nextOf('seller-1')).toBe('wait-for-spend')
    mockSpendFee = { kind: 'RELEASE', path: 'BILATERAL', state: 'ok', chain: {} }
    expect(await nextOf('seller-1')).toBe('request-spend')

    escrowRow!.status = 'DISPUTED'
    mockSigning = { due: { kind: 'REFUND', path: 'SELLER_WITH_QUORUM', payee: 'SELLER' }, plan: null }
    expect(await nextOf('seller-1')).toBe('request-spend')
    expect(await nextOf('buyer-1')).toBe('wait-for-spend') // the loser
    mockSigning = { due: { kind: 'RELEASE', path: 'BUYER_WITH_QUORUM', payee: 'BUYER' }, plan: null }
    expect(await nextOf('buyer-1')).toBe('request-spend')
    expect(await nextOf('seller-1')).toBe('wait-for-spend') // the loser
  })

  it("spendSigning: the due plan's signers as roles and counts, a top-level field apart from spend; null once a spend is sent", async () => {
    readyForDeposit()
    Object.assign(escrowRow!, { status: 'PAYMENT_PENDING', txLockId: FUNDED, txLockVout: 0 })
    tables.destinations.push(row('BUYER', { address: BUYER_ADDR, fundingTxid: FUNDED, fundingVout: 0 }), row('SELLER', { address: SELLER_ADDR, fundingTxid: FUNDED, fundingVout: 0 }))
    const plan = { kind: 'RELEASE', path: 'BILATERAL', txid: 'ee'.repeat(32), signedBy: ['BUYER'], awaitingParties: ['SELLER'], operatorsNeeded: 0 }
    mockSigning = { due: { kind: 'RELEASE', path: 'BILATERAL', payee: 'BUYER' }, plan }
    const s = await gen2StepsFor(ESCROW_ID, 'buyer-1')
    expect(s).toMatchObject({ spend: null, spendSigning: plan })
    expect(await nextOf('seller-1')).not.toBe('request-spend') // a plan exists: nobody asks again
    tables.broadcasts.push({ escrowId: ESCROW_ID, txid: 'ee'.repeat(32) })
    expect(await gen2StepsFor(ESCROW_ID, 'buyer-1')).toMatchObject({ spend: { txid: 'ee'.repeat(32) }, spendSigning: null })
  })

  it("refundSigning: who already signed the cooperative refund of THIS deposit, roles only, for the two parties; an operator and a plan of another output see nothing", async () => {
    const { Psbt } = require('bitcoinjs-lib')
    const psbtOn = (txid: string, vout: number) => { const p = new Psbt(); p.addInput({ hash: txid, index: vout }); return p.toBase64() }
    readyForDeposit()
    Object.assign(escrowRow!, { status: 'FUNDS_LOCKED', txLockId: FUNDED, txLockVout: 1 })
    tables.destinations.push(row('SELLER', { address: SELLER_ADDR, fundingTxid: FUNDED, fundingVout: 1 }))
    expect((await gen2StepsFor(ESCROW_ID, 'seller-1')).refundSigning).toBeNull() // no plan yet
    tables.plans.push({ escrowId: ESCROW_ID, kind: 'REFUND', path: 'BILATERAL', txid: 'f1'.repeat(32), psbt: psbtOn(FUNDED, 1) })
    tables.signatures.push({ escrowId: ESCROW_ID, txid: 'f1'.repeat(32), path: 'BILATERAL', role: 'SELLER', signature: 'aa'.repeat(64), pubkey: 'bb'.repeat(32) })
    const view = { kind: 'REFUND', path: 'BILATERAL', txid: 'f1'.repeat(32), signedBy: ['SELLER'], awaitingParties: ['BUYER'] }
    // Both parties see the same roles; nothing else of the other party travels (no signature, key or transaction).
    for (const who of ['buyer-1', 'seller-1']) {
      const r = (await gen2StepsFor(ESCROW_ID, who)).refundSigning
      expect(r).toEqual(view)
      expect(JSON.stringify(r)).not.toMatch(/aa{20}|bb{20}|cHNidP/)
    }
    // An operator is not shown the parties' refund round.
    expect((await gen2StepsFor(ESCROW_ID, 'arb-1')).refundSigning).toBeNull()
    // A plan whose input is another output of the deposit transaction (or another transaction) is not this deposit's.
    for (const [txid, vout] of [[FUNDED, 0], ['aa'.repeat(32), 1]] as const) {
      tables.plans[0].psbt = psbtOn(txid, vout)
      expect((await gen2StepsFor(ESCROW_ID, 'seller-1')).refundSigning).toBeNull()
    }
    tables.plans[0].psbt = psbtOn(FUNDED, 1)
    // Once the payment is marked the refund cannot happen: nothing to show; nor once a spend was sent.
    escrowRow!.status = 'PAYMENT_PENDING'
    expect((await gen2StepsFor(ESCROW_ID, 'seller-1')).refundSigning).toBeNull()
    escrowRow!.status = 'DISPUTED'
    expect((await gen2StepsFor(ESCROW_ID, 'seller-1')).refundSigning).toBeNull() // during a dispute only the ruling's spend
    escrowRow!.status = 'FUNDS_LOCKED'
    expect((await gen2StepsFor(ESCROW_ID, 'seller-1')).refundSigning).toEqual(view)
    tables.broadcasts.push({ escrowId: ESCROW_ID, txid: 'f1'.repeat(32) })
    expect((await gen2StepsFor(ESCROW_ID, 'seller-1')).refundSigning).toBeNull()
  })
})

describe("gen-2 steps: the recovery file is shown, recorded once and never a step", () => {
  const funded = () => { readyForDeposit(); Object.assign(escrowRow!, { status: 'FUNDS_LOCKED', txLockId: FUNDED, txLockVout: 0 }) }

  it("each party sees whether its signer reported the file generated; the next step is the payout address either way, so 'later' never loops", async () => {
    funded()
    let s = await gen2StepsFor(ESCROW_ID, 'buyer-1')
    expect(s.roles[0]).toMatchObject({ role: 'BUYER', recoveryFile: 'not-generated', next: 'authorize-destination' })
    expect((await gen2StepsFor(ESCROW_ID, 'arb-1')).roles[0]).not.toHaveProperty('recoveryFile') // parties only
    expect(await nextOf('arb-1')).toBe('wait-for-spend')
    tables.destinations.push(row('BUYER', { address: BUYER_ADDR, fundingTxid: FUNDED, fundingVout: 0 }), row('SELLER', { address: SELLER_ADDR, fundingTxid: FUNDED, fundingVout: 0 }))
    s = await gen2StepsFor(ESCROW_ID, 'buyer-1')
    expect(s.roles[0]).toMatchObject({ recoveryFile: 'not-generated', next: 'mark-payment' }) // never blocks
    tables.recoveryFiles.push(row('SELLER'))
    expect((await gen2StepsFor(ESCROW_ID, 'seller-1')).roles[0]).toMatchObject({ recoveryFile: 'generated', next: 'wait-for-payment' })
  })

  it("records the signer's report only for the caller's own party role and the escrow's recorded deposit", async () => {
    funded()
    await expect(recordGen2RecoveryFile(ESCROW_ID, 'SELLER', 'buyer-1', { txid: FUNDED, vout: 0 })).rejects.toBeInstanceOf(ForbiddenError)
    await expect(recordGen2RecoveryFile(ESCROW_ID, 'ARBITER_1' as never, 'arb-1', { txid: FUNDED, vout: 0 })).rejects.toBeInstanceOf(ForbiddenError) // an arbiter acting as itself
    await expect(recordGen2RecoveryFile(ESCROW_ID, 'BUYER', 'buyer-1', { txid: 'ef'.repeat(32), vout: 0 })).rejects.toBeInstanceOf(ValidationError)
    await expect(recordGen2RecoveryFile(ESCROW_ID, 'BUYER', 'buyer-1', { txid: FUNDED, vout: 1 })).rejects.toBeInstanceOf(ValidationError)
    expect(tables.recoveryFiles).toEqual([])
    Object.assign(escrowRow!, { txLockId: null, txLockVout: null })
    await expect(recordGen2RecoveryFile(ESCROW_ID, 'BUYER', 'buyer-1', { txid: FUNDED, vout: 0 })).rejects.toBeInstanceOf(EscrowError)
  })

  it("is idempotent: the first report creates the record, a repeat or a concurrent one returns it", async () => {
    funded()
    expect(await recordGen2RecoveryFile(ESCROW_ID, 'BUYER', 'buyer-1', { txid: FUNDED, vout: 0 })).toEqual({ escrowId: ESCROW_ID, role: 'BUYER', recoveryFile: 'generated', created: true })
    expect(tables.recoveryFiles).toEqual([{ escrowId: ESCROW_ID, role: 'BUYER', fundingTxid: FUNDED, fundingVout: 0 }])
    expect(await recordGen2RecoveryFile(ESCROW_ID, 'BUYER', 'buyer-1', { txid: FUNDED, vout: 0 })).toMatchObject({ created: false })
    expect(tables.recoveryFiles).toHaveLength(1)
    mockRace = true
    expect(await recordGen2RecoveryFile(ESCROW_ID, 'SELLER', 'seller-1', { txid: FUNDED, vout: 0 })).toMatchObject({ role: 'SELLER', created: false })
  })
})

describe("gen-2 steps: resume the same escrow from recorded facts", () => {
  it("a role registered without an account key counts once both its leaf keys are recorded", async () => {
    tables.leafKeys.push(row('SELLER', { slot: 0 }))
    expect(await nextOf('seller-1')).toBe('register-key')
    tables.leafKeys.push(row('SELLER', { slot: 2 }))
    expect(await nextOf('seller-1')).toBe('wait-for-other-keys')
    expect((await gen2StepsFor(ESCROW_ID, 'seller-1')).roles[0]).toMatchObject({ role: 'SELLER', keyRegistered: true })
  })

  it("walks a party from its key to the payout, one next step at a time", async () => {
    expect(await nextOf('buyer-1')).toBe('register-key')
    tables.keys.push(row('BUYER'))
    expect(await nextOf('buyer-1')).toBe('wait-for-other-keys')
    tables.policies.push({ escrowId: ESCROW_ID })
    expect(await nextOf('buyer-1')).toBe('prove-possession')
    tables.possessions.push(row('BUYER'))
    expect(await nextOf('buyer-1')).toBe('confirm-descriptor')
    tables.confirmations.push(row('BUYER'))
    expect(await nextOf('buyer-1')).toBe('wait-for-funding')
    Object.assign(escrowRow!, { status: 'FUNDS_LOCKED', txLockId: FUNDED, txLockVout: 1 })
    expect(await nextOf('buyer-1')).toBe('authorize-destination')
    tables.destinations.push(row('BUYER', { address: BUYER_ADDR, fundingTxid: FUNDED, fundingVout: 1, signature: 'aa'.repeat(64) }))
    expect(await nextOf('buyer-1')).toBe('wait-for-other-destination')
    tables.destinations.push(row('SELLER', { address: SELLER_ADDR, fundingTxid: FUNDED, fundingVout: 1, signature: 'bb'.repeat(64) }))
    expect(await nextOf('buyer-1')).toBe('mark-payment')
    escrowRow!.status = 'PAYMENT_PENDING'
    expect(await nextOf('buyer-1')).toBe('wait-for-spend')
    tables.plans.push({ escrowId: ESCROW_ID, kind: 'RELEASE', path: 'BILATERAL', txid: 'ee'.repeat(32), psbt: 'cHNidP8', address: BUYER_ADDR })
    const asked = await gen2StepsFor(ESCROW_ID, 'buyer-1')
    expect(asked.roles[0]).toMatchObject({ next: 'sign-spend', pending: [{ kind: 'RELEASE', path: 'BILATERAL', txid: 'ee'.repeat(32) }], signed: [] })
    expect(JSON.stringify(asked)).not.toContain('cHNidP8') // the plan itself comes from the spend request, not from here
    tables.signatures.push(row('BUYER', { txid: 'ee'.repeat(32), path: 'BILATERAL', pubkey: '11'.repeat(32), signature: 'bb'.repeat(64) }))
    expect(await nextOf('buyer-1')).toBe('wait-for-spend')
    tables.broadcasts.push({ escrowId: ESCROW_ID, txid: 'ee'.repeat(32), rawHex: '00' })
    expect(await gen2StepsFor(ESCROW_ID, 'buyer-1')).toMatchObject({ spend: { txid: 'ee'.repeat(32) }, roles: [{ next: 'wait-for-confirmations' }] })
    // Prazos v6 4.1-16: spend.seen comes only from gen2SpendSeen; release.state 'broadcast' = recorded for sending, unchanged.
    mockSeen = { txid: 'ee'.repeat(32), seen: false, unavailable: false }
    expect(await gen2StepsFor(ESCROW_ID, 'buyer-1')).toMatchObject({ spend: { txid: 'ee'.repeat(32), seen: false, unavailable: false }, release: { state: 'broadcast' } })
    mockSeen = { txid: 'ee'.repeat(32), seen: false, unavailable: true }
    expect(await gen2StepsFor(ESCROW_ID, 'buyer-1')).toMatchObject({ spend: { seen: false, unavailable: true }, release: { state: 'broadcast' } })
    mockSeen = { txid: 'ee'.repeat(32), seen: true, unavailable: false }
    expect(await gen2StepsFor(ESCROW_ID, 'buyer-1')).toMatchObject({ spend: { seen: true, unavailable: false } })
    escrowRow!.status = 'COMPLETED'
    expect(await nextOf('buyer-1')).toBe('done')
  })

  it("deposit and release confirmations are read from the chain, apart from the payment between the parties", async () => {
    tables.policies.push({ escrowId: ESCROW_ID })
    let s = await gen2StepsFor(ESCROW_ID, 'buyer-1')
    expect(s.depositChain).toBeNull()
    expect(s.release).toEqual({ state: 'not-broadcast', txid: null, confirmations: 0, required: 3 }) // the spend's own rule, not the deposit's
    expect(JSON.stringify(s)).not.toMatch(/payment|fiat|paid/i)
    Object.assign(escrowRow!, { status: 'FUNDS_LOCKED', txLockId: FUNDED, txLockVout: 1 })
    mockChain.txs[FUNDED] = { height: null, exists: true }
    expect((await gen2StepsFor(ESCROW_ID, 'buyer-1')).depositChain).toEqual({ confirmations: 0, required: 2, state: 'unconfirmed' })
    mockChain.txs[FUNDED] = { height: 99, exists: true }
    expect((await gen2StepsFor(ESCROW_ID, 'buyer-1')).depositChain).toEqual({ confirmations: 2, required: 2, state: 'confirmed' })
    const spend = 'ee'.repeat(32)
    tables.broadcasts.push({ escrowId: ESCROW_ID, txid: spend, rawHex: '00' })
    mockChain.txs[spend] = { height: null, exists: true }
    expect((await gen2StepsFor(ESCROW_ID, 'buyer-1')).release).toEqual({ state: 'broadcast', txid: spend, confirmations: 0, required: 3 })
    mockChain.txs[spend] = { height: 100, exists: true }
    expect((await gen2StepsFor(ESCROW_ID, 'buyer-1')).release).toMatchObject({ state: 'broadcast', confirmations: 1 })
    mockChain.tip = 101
    s = await gen2StepsFor(ESCROW_ID, 'buyer-1')
    expect(s.release).toMatchObject({ state: 'broadcast', confirmations: 2 }) // the deposit's 2 is not enough for the spend
    expect(s.depositChain).toEqual({ confirmations: 3, required: 2, state: 'confirmed' })
    mockChain.tip = 102
    s = await gen2StepsFor(ESCROW_ID, 'buyer-1')
    expect(s.release).toMatchObject({ state: 'confirmed', confirmations: 3, required: 3 })
    mockChain.txs[spend] = { height: null, exists: true } // a reorg takes the spend out of its block: the count goes down
    expect((await gen2StepsFor(ESCROW_ID, 'buyer-1')).release).toMatchObject({ state: 'broadcast', confirmations: 0 })
  })

  it("a transaction the explorer does not know, or an explorer that fails, gives no count instead of 0, and the steps still answer", async () => {
    tables.policies.push({ escrowId: ESCROW_ID })
    Object.assign(escrowRow!, { status: 'FUNDS_LOCKED', txLockId: FUNDED, txLockVout: 1 })
    tables.broadcasts.push({ escrowId: ESCROW_ID, txid: 'ee'.repeat(32), rawHex: '00' })
    let s = await gen2StepsFor(ESCROW_ID, 'buyer-1')
    expect(s.depositChain).toEqual({ confirmations: null, required: 2, state: 'missing' }) // a successful read that no longer knows the bound deposit
    expect(s.release).toEqual({ state: 'broadcast', txid: 'ee'.repeat(32), confirmations: null, required: 3 })
    mockChain.down = true
    mockChain.txs[FUNDED] = { height: 50, exists: true }
    s = await gen2StepsFor(ESCROW_ID, 'buyer-1')
    expect(s.depositChain).toEqual({ confirmations: null, required: 2, state: 'unknown' }) // a failed read is never 'missing'
    expect(s.roles[0]!.next).toBe('wait-for-confirmations')
  })

  it("an operator sees its own steps and only the spends it can sign", async () => {
    Object.assign(escrowRow!, { status: 'DISPUTED', txLockId: FUNDED, txLockVout: 1 })
    tables.policies.push({ escrowId: ESCROW_ID })
    tables.keys.push(row('ARBITER_1'))
    tables.possessions.push(row('ARBITER_1'))
    tables.plans.push({ escrowId: ESCROW_ID, kind: 'REFUND', path: 'BILATERAL', txid: 'a1'.repeat(32) }, { escrowId: ESCROW_ID, kind: 'RELEASE', path: 'BUYER_WITH_QUORUM', txid: 'b2'.repeat(32) })
    const s = await gen2StepsFor(ESCROW_ID, 'arb-1')
    expect(s.roles).toEqual([{ role: 'ARBITER_1', keyRegistered: true, possessionVerified: true, signed: [], pending: [{ kind: 'RELEASE', path: 'BUYER_WITH_QUORUM', txid: 'b2'.repeat(32) }], next: 'sign-spend' }])
  })
})

describe("gen-2 steps: who may read them", () => {
  it("a failure while resolving the roles is not turned into a refusal", async () => {
    const gate = require('../src/modules/open-settlement/gen2-gate')
    const spy = jest.spyOn(gate, 'gen2OperatorsOfPair').mockRejectedValueOnce(new Error('database unavailable'))
    await expect(gen2StepsFor(ESCROW_ID, 'buyer-1')).rejects.toThrow('database unavailable')
    spy.mockRestore()
  })

  it("a third party is refused; an unknown escrow is not found", async () => {
    await expect(gen2StepsFor(ESCROW_ID, 'someone-else')).rejects.toBeInstanceOf(ForbiddenError)
    escrowRow = null
    await expect(gen2StepsFor(ESCROW_ID, 'buyer-1')).rejects.toBeInstanceOf(NotFoundError)
  })

  it("each party sees only its own role: nothing of the counterparty's key, proof, signature or destination", async () => {
    Object.assign(escrowRow!, { status: 'FUNDS_LOCKED', txLockId: FUNDED, txLockVout: 1 })
    tables.policies.push({ escrowId: ESCROW_ID })
    for (const role of ['BUYER', 'SELLER']) {
      tables.keys.push(row(role)); tables.possessions.push(row(role)); tables.confirmations.push(row(role))
    }
    tables.destinations.push(row('SELLER', { address: SELLER_ADDR, fundingTxid: FUNDED, fundingVout: 1, signature: 'cc'.repeat(64) }))
    tables.plans.push({ escrowId: ESCROW_ID, kind: 'REFUND', path: 'BILATERAL', txid: 'dd'.repeat(32) })
    tables.signatures.push(row('SELLER', { txid: 'dd'.repeat(32), path: 'BILATERAL', pubkey: '22'.repeat(32), signature: 'ff'.repeat(64) }))
    tables.recoveryFiles.push(row('SELLER', { fundingTxid: FUNDED, fundingVout: 1 })) // the seller's report is not the buyer's
    expect((await gen2StepsFor(ESCROW_ID, 'buyer-1')).roles[0]).toMatchObject({ recoveryFile: 'not-generated', next: 'authorize-destination' })
    tables.recoveryFiles.push(row('BUYER', { fundingTxid: FUNDED, fundingVout: 1 }))
    const buyer = await gen2StepsFor(ESCROW_ID, 'buyer-1')
    expect(buyer.roles.map((r: Row) => r.role)).toEqual(['BUYER'])
    expect(buyer.roles[0]).toMatchObject({ destination: null, signed: [], pending: [{ txid: 'dd'.repeat(32) }], next: 'authorize-destination' })
    const text = JSON.stringify(buyer)
    for (const secret of [SELLER_ADDR, 'cc'.repeat(64), 'ff'.repeat(64), '22'.repeat(32), 'SELLER']) expect(text).not.toContain(secret)
    const seller = await gen2StepsFor(ESCROW_ID, 'seller-1')
    expect(seller.roles).toEqual([expect.objectContaining({ role: 'SELLER', destination: { address: SELLER_ADDR, funded: { txid: FUNDED, vout: 1 } }, signed: [{ kind: 'REFUND', path: 'BILATERAL', txid: 'dd'.repeat(32) }] })])
    expect(JSON.stringify(seller)).not.toContain('cc'.repeat(64)) // its own destination signature is not echoed either
  })
})

describe("gen-2 steps: network and creation flag", () => {
  it("is refused off regtest", async () => {
    mockConfig.multisig.network = 'testnet'
    await expect(gen2StepsFor(ESCROW_ID, 'buyer-1')).rejects.toThrow(/do not run on/)
  })

  it("with new Gen-2 escrows turned off, an existing regtest escrow can still be resumed", async () => {
    mockConfig.features.gen2TaprootEscrow = false
    tables.keys.push(row('BUYER'))
    tables.policies.push({ escrowId: ESCROW_ID })
    expect(await nextOf('buyer-1')).toBe('prove-possession')
  })
})

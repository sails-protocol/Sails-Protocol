// Gen-2 escrow steps: the caller's own steps and next action, to resume the same escrow. In-memory tables only.
import { ForbiddenError, NotFoundError } from '../src/common/errors'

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
}
jest.mock('../src/config', () => ({ get config() { return mockConfig } }))
jest.mock('../src/common/database', () => ({ get prisma() { return mockDb } }))
jest.mock('../src/common/redis', () => ({ redis: {} }))
jest.mock('../src/common/redis/atomic-consume', () => ({ atomicConsume: async () => null }))
// The explorer as the steps read sees it: per txid, its block height (null = unconfirmed) and whether the explorer knows it.
let mockChain: { tip: number; txs: Record<string, { height: number | null; exists: boolean }>; down: boolean; utxos: Record<string, { confirmed: boolean }[]> }
jest.mock('../src/modules/open-settlement/multisig.provider', () => ({
  fetchChainTipHeight: async () => mockChain.tip,
  fetchAddressUtxos: async (address: string) => {
    if (mockChain.down) throw new Error('explorer API returned 503')
    return (mockChain.utxos[address] ?? []).map((u, vout) => ({ txid: FUNDED, vout, value: 100000, status: u }))
  },
  fetchTransactionConfirmationStatus: async (txid: string) => {
    if (mockChain.down) throw new Error('explorer API returned 503')
    const t = mockChain.txs[txid]
    return { confirmed: t?.height != null, blockHeight: t?.height ?? null } // an unknown txid reads "unconfirmed", like the real explorer
  },
  fetchTransactionExistence: async (txid: string) => ({ exists: !!mockChain.txs[txid]?.exists, confirmed: mockChain.txs[txid]?.height != null }),
}))
jest.mock('../src/modules/open-settlement/gen2-gate', () => ({
  ...jest.requireActual('../src/modules/open-settlement/gen2-gate'),
  gen2OperatorsOfPair: async () => ['arb-1', 'arb-2', 'arb-3'],
}))

import { gen2StepsFor } from '../src/modules/open-settlement/gen2-steps.service'
import { buildGen2Policy, gen2EscrowFromPolicy } from '../src/modules/open-settlement/gen2-btc'
import type { EscrowStepsView } from '../packages/sails-sdk/src/modules/settlement'

// The SDK's public type for GET …/steps is the service's real result: a change on either side fails type checking.
type StepsResult = Awaited<ReturnType<typeof gen2StepsFor>>
export const stepsTypeMatches: [StepsResult extends EscrowStepsView ? true : false, EscrowStepsView['roles'][number]['next'] extends StepsResult['roles'][number]['next'] ? true : false, EscrowStepsView['release']['state'] extends StepsResult['release']['state'] ? true : false] = [true, true, true]

const row = (role: string, extra: Row = {}) => ({ escrowId: ESCROW_ID, role, ...extra })
const nextOf = async (participantId: string, role = participantId.startsWith('buyer') ? 'BUYER' : participantId.startsWith('seller') ? 'SELLER' : 'ARBITER_1') =>
  (await gen2StepsFor(ESCROW_ID, participantId)).roles.find((r: Row) => r.role === role)!.next

beforeEach(() => {
  mockConfig = { features: { gen2TaprootEscrow: true, fundingOpen: true }, multisig: { network: 'regtest', requiredConfirmations: 2 } }
  mockChain = { tip: 100, txs: {}, down: false, utxos: {} }
  escrowRow = { id: ESCROW_ID, type: 'MULTISIG_TAPROOT', status: 'CREATED', commitmentPairId: 'pair-1', lockedAmount: '0.001', asset: 'BTC', txLockId: null, txLockVout: null, trade: { buyerId: 'buyer-1', sellerId: 'seller-1' } }
  tables = { policies: [], publicPolicies: [], keys: [], leafKeys: [], possessions: [], confirmations: [], destinations: [], plans: [], signatures: [], broadcasts: [] }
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
    tables.plans.pop()
    escrowRow!.status = 'PAYMENT_PENDING'
    expect(await nextOf('buyer-1')).toBe('wait-for-spend')
    expect(await nextOf('seller-1')).toBe('wait-for-spend')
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
    expect((await gen2StepsFor(ESCROW_ID, 'buyer-1')).depositChain).toEqual({ confirmations: 0, required: 2 })
    mockChain.txs[FUNDED] = { height: 99, exists: true }
    expect((await gen2StepsFor(ESCROW_ID, 'buyer-1')).depositChain).toEqual({ confirmations: 2, required: 2 })
    const spend = 'ee'.repeat(32)
    tables.broadcasts.push({ escrowId: ESCROW_ID, txid: spend, rawHex: '00' })
    mockChain.txs[spend] = { height: null, exists: true }
    expect((await gen2StepsFor(ESCROW_ID, 'buyer-1')).release).toEqual({ state: 'broadcast', txid: spend, confirmations: 0, required: 3 })
    mockChain.txs[spend] = { height: 100, exists: true }
    expect((await gen2StepsFor(ESCROW_ID, 'buyer-1')).release).toMatchObject({ state: 'broadcast', confirmations: 1 })
    mockChain.tip = 101
    s = await gen2StepsFor(ESCROW_ID, 'buyer-1')
    expect(s.release).toMatchObject({ state: 'broadcast', confirmations: 2 }) // the deposit's 2 is not enough for the spend
    expect(s.depositChain).toEqual({ confirmations: 3, required: 2 })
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
    expect(s.depositChain).toEqual({ confirmations: null, required: 2 })
    expect(s.release).toEqual({ state: 'broadcast', txid: 'ee'.repeat(32), confirmations: null, required: 3 })
    mockChain.down = true
    mockChain.txs[FUNDED] = { height: 50, exists: true }
    s = await gen2StepsFor(ESCROW_ID, 'buyer-1')
    expect(s.depositChain).toEqual({ confirmations: null, required: 2 })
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

// Gen-2 escrow route wiring: session required, strict bodies, the session participant passed on (never a body identity),
// and challenge issuance behind its rate limit. The service rules are proved in tests/gen2EscrowService.test.ts.
import Fastify from 'fastify'
import * as bitcoin from 'bitcoinjs-lib'

jest.mock('../src/common/middleware/auth', () => ({
  requireAuth: async (req: any, reply: any) => {
    if (!req.headers['x-participant']) return reply.code(401).send()
    req.participantId = req.headers['x-participant']
  },
}))
const limited: string[] = []
jest.mock('../src/common/middleware/redis-rate-limit', () => ({
  createSharedRateLimit: (o: { keyPrefix: string }) => async (req: any) => { limited.push(`${o.keyPrefix}:${req.url}`) },
}))
jest.mock('../src/config', () => ({ config: { rateLimit: { authMax: 5, authWindowMs: 1000 } } }))
const fns = {
  registerGen2AccountKey: jest.fn(async (id: string, role: string) => ({ escrowId: id, role, policy: null })),
  issueGen2LeafKeyChallenge: jest.fn(async (..._a: unknown[]) => ({ challenge: 'c' })),
  submitGen2LeafKey: jest.fn(async (id: string, role: string, _p: string, slot: number) => ({ escrowId: id, role, slot, policy: null })),
  issueGen2PossessionChallenge: jest.fn(async (..._a: unknown[]) => ({ challenge: 'c' })),
  submitGen2Possession: jest.fn(async (..._a: unknown[]) => ({ verified: true })),
  confirmGen2Descriptor: jest.fn(async (..._a: unknown[]) => ({ confirmed: true })),
  gen2DepositOffer: jest.fn(async (..._a: unknown[]) => ({ address: 'a' })),
  gen2DestinationRequestFor: jest.fn(async (..._a: unknown[]) => ({ message: 'm' })),
  submitGen2Destination: jest.fn(async (..._a: unknown[]) => ({ authorized: true })),
  issueGen2LeafKeyRound: jest.fn(async (..._a: unknown[]) => ({ challenges: ['c', 'd'] })),
  submitGen2LeafKeyRound: jest.fn(async (..._a: unknown[]) => ({ policyBuilt: false })),
}
jest.mock('../src/modules/open-settlement/gen2-escrow.service', () => fns)
const spendFns = {
  gen2SpendRequestFor: jest.fn(async (..._a: unknown[]) => ({ psbt: 'p' })),
  submitGen2SpendSignature: jest.fn(async (..._a: unknown[]) => ({ complete: false })),
}
jest.mock('../src/modules/open-settlement/gen2-spend.service', () => spendFns)
const stepsFns = { gen2StepsFor: jest.fn(async (id: string) => ({ escrowId: id, roles: [] })), gen2PublicPolicyFor: jest.fn(async (id: string) => ({ escrowId: id })), gen2DepositTxFor: jest.fn(async (id: string) => ({ escrowId: id })), gen2PolicyConfirmationRequestFor: jest.fn(async (id: string) => ({ escrowId: id })), gen2DepositRecordRequestFor: jest.fn(async (id: string) => ({ escrowId: id })), recordGen2RecoveryFile: jest.fn(async (id: string, role: string) => ({ escrowId: id, role, recoveryFile: 'saved', created: stepsCreated })) }
let stepsCreated = true
jest.mock('../src/modules/open-settlement/gen2-steps.service', () => stepsFns)
const minimum = { asset: 'BTC', state: 'ok', minAmount: '0.00016000', fetchedAt: '2026-12-13T00:00:00.000Z', serverTime: '2026-12-13T00:00:30.000Z', chain: { minAmountSats: '16000' } }
const floorFns = { gen2MinimumAmount: jest.fn(async () => minimum) }
jest.mock('../src/modules/open-settlement/gen2-floor', () => floorFns)
let mockRailOpen = true
jest.mock('../src/modules/open-settlement/gen2-gate', () => ({
  assertGen2CreationOpen: () => { if (!mockRailOpen) throw Object.assign(new Error('Gen-2 Taproot escrow creation is turned off on this node.'), { statusCode: 409 }) },
}))

import { gen2EscrowRoutes } from '../src/modules/open-settlement/gen2-escrow.routes'
import type { issueGen2LeafKeyRound, submitGen2LeafKeyRound, confirmGen2Descriptor, issueGen2PossessionChallenge, submitGen2Possession, gen2DestinationRequestFor, submitGen2Destination } from '../src/modules/open-settlement/gen2-escrow.service'
import type { gen2SpendRequestFor, submitGen2SpendSignature } from '../src/modules/open-settlement/gen2-spend.service'
import type { gen2DepositTxFor, gen2PolicyConfirmationRequestFor, gen2DepositRecordRequestFor } from '../src/modules/open-settlement/gen2-steps.service'
import type { SailsSettlementGen2Calls } from '../packages/sails-sdk/src/modules/settlement-gen2'
import type { EscrowMinimumAmount } from '../packages/sails-sdk/src/modules/settlement'
import type { gen2MinimumAmount } from '../src/modules/open-settlement/gen2-floor'

// Each SDK call's result type is what its route's service really returns: a change on either side fails type checking.
type Served<F extends (...a: never[]) => unknown> = Awaited<ReturnType<F>>
type Sdk<K extends keyof SailsSettlementGen2Calls> = Awaited<ReturnType<SailsSettlementGen2Calls[K]>>
type Same<A, B> = [A] extends [B] ? ([B] extends [A] ? true : false) : false
export const sdkTypesMatch: [
  Served<typeof issueGen2LeafKeyRound> extends Sdk<'keyRound'> ? true : false,
  Same<Served<typeof submitGen2LeafKeyRound>['policyBuilt'], Sdk<'answerKeyRound'>['policyBuilt']>,
  Served<typeof confirmGen2Descriptor> extends Sdk<'confirmPolicy'> ? true : false,
  Served<typeof gen2PolicyConfirmationRequestFor> extends Sdk<'policyConfirmationRequest'> ? true : false,
  Served<typeof gen2DepositRecordRequestFor> extends Sdk<'depositRecordRequest'> ? true : false,
  Served<typeof gen2DepositTxFor> extends Sdk<'depositTransaction'> ? true : false,
  Served<typeof gen2SpendRequestFor> extends Sdk<'spendRequest'> ? true : false,
  Served<typeof submitGen2SpendSignature> extends Sdk<'submitSpend'> ? true : false,
  Served<typeof issueGen2PossessionChallenge> extends Sdk<'possessionRequest'> ? true : false,
  Served<typeof submitGen2Possession> extends Sdk<'proveKeyPossession'> ? true : false,
  Served<typeof gen2DestinationRequestFor> extends Sdk<'destinationRequest'> ? true : false,
  Served<typeof submitGen2Destination> extends Sdk<'authorizeDestination'> ? true : false,
] = [true, true, true, true, true, true, true, true, true, true, true, true]
// The SDK's minimum is the route's real result.
export const minimumTypeMatches: Awaited<ReturnType<typeof gen2MinimumAmount>> extends EscrowMinimumAmount ? true : false = true

const ID = '123e4567-e89b-12d3-a456-426614174000'
const XPUB = 'tpub' + 'x'.repeat(107)
const base = `/v1/settlement/gen2/escrows/${ID}`
const PSBT = 'cHNidP8B' + 'A'.repeat(60)
const PAYOUT = 'bcrt1q6rz28mcfaxtmd6v789l9rrlrusdprr9pz3cppk'
const ADDR = 'bcrt1p25x7ljygs76jf4cktln885gpxmnn0mhxhr6duln7ukervgz92xzq9lm7ul'
const bodies: Record<string, object> = {
  keys: { role: 'ARBITER_2', accountXpub: XPUB },
  'possession-challenge': { role: 'ARBITER_1' },
  'leaf-key-challenge': { role: 'SELLER', slot: 2, key: 'd'.repeat(64) },
  'leaf-keys': { role: 'BUYER', slot: 0, key: 'e'.repeat(64), challenge: 'a'.repeat(64), signature: 'b'.repeat(128) },
  'leaf-key-round': { role: 'ARBITER_2' },
  'leaf-key-round/answer': { role: 'SELLER', challenges: ['a'.repeat(64), 'f'.repeat(64)], keys: ['d'.repeat(64), 'e'.repeat(64)], signatures: ['b'.repeat(128), 'c'.repeat(128)] },
  possession: { role: 'ARBITER_3', challenge: 'a'.repeat(64), signature: 'b'.repeat(128) },
  'descriptor-confirmation': { role: 'BUYER', descriptorChecksum: 'ayfkaxte' },
  'deposit-offer': { clientAddress: ADDR },
  'destination-request': { role: 'SELLER', address: PAYOUT },
  destination: { role: 'BUYER', address: PAYOUT, signature: 'c'.repeat(128) },
  'spend-request': { kind: 'RELEASE' },
  'spend-signature': { psbt: PSBT, cooperative: true },
}

describe("gen-2 escrow routes", () => {
  const app = Fastify()
  beforeAll(async () => { await app.register(gen2EscrowRoutes); await app.ready() })
  afterAll(async () => { await app.close() })
  beforeEach(() => { [...Object.values(fns), ...Object.values(spendFns)].forEach((f) => f.mockClear()); limited.length = 0 })
  const post = (path: string, payload: object, participant?: string) =>
    app.inject({ method: 'POST', url: `${base}/${path}`, payload, headers: participant ? { 'x-participant': participant } : {} })

  it("steps: a read that needs a session and passes only the session participant and the path id", async () => {
    stepsFns.gen2StepsFor.mockClear()
    expect((await app.inject({ method: 'GET', url: `${base}/steps` })).statusCode).toBe(401)
    expect(stepsFns.gen2StepsFor).not.toHaveBeenCalled()
    const r = await app.inject({ method: 'GET', url: `${base}/steps?participantId=u2`, headers: { 'x-participant': 'u1' } })
    expect(r.statusCode).toBe(200)
    expect(stepsFns.gen2StepsFor).toHaveBeenCalledWith(ID, 'u1')
    expect((await app.inject({ method: 'GET', url: '/v1/settlement/gen2/escrows/not-a-uuid/steps', headers: { 'x-participant': 'u1' } })).statusCode).toBeGreaterThanOrEqual(400)
  })

  it("policy: a read that needs a session and passes only the session participant and the path id; a public checksum confirms", async () => {
    stepsFns.gen2PublicPolicyFor.mockClear()
    expect((await app.inject({ method: 'GET', url: `${base}/policy` })).statusCode).toBe(401)
    expect(stepsFns.gen2PublicPolicyFor).not.toHaveBeenCalled()
    const r = await app.inject({ method: 'GET', url: `${base}/policy?participantId=u2`, headers: { 'x-participant': 'u1' } })
    expect(r.statusCode).toBe(200)
    expect(stepsFns.gen2PublicPolicyFor).toHaveBeenCalledWith(ID, 'u1')
    fns.confirmGen2Descriptor.mockClear()
    const c = await app.inject({ method: 'POST', url: `${base}/descriptor-confirmation`, headers: { 'x-participant': 'u1' }, payload: { role: 'SELLER', publicDescriptorChecksum: 'q9z8x7w6' } })
    expect(c.statusCode).toBe(201)
    expect(fns.confirmGen2Descriptor).toHaveBeenCalledWith(ID, 'SELLER', 'u1', undefined, 'q9z8x7w6')
  })

  it("minimum amount: public (no session), behind its own rate limit; refused while the rail is closed", async () => {
    const r = await app.inject({ method: 'GET', url: '/v1/settlement/gen2/minimum-amount' })
    expect(r.statusCode).toBe(200)
    expect(r.json()).toEqual({ success: true, data: minimum })
    expect(limited).toEqual(['gen2-minimum:/v1/settlement/gen2/minimum-amount'])
    mockRailOpen = false
    floorFns.gen2MinimumAmount.mockClear()
    expect((await app.inject({ method: 'GET', url: '/v1/settlement/gen2/minimum-amount' })).statusCode).toBe(409)
    expect(floorFns.gen2MinimumAmount).not.toHaveBeenCalled()
    mockRailOpen = true
  })

  it("every route requires a session", async () => {
    for (const [path, body] of Object.entries(bodies)) expect((await post(path, body)).statusCode).toBe(401)
    for (const f of [...Object.values(fns), ...Object.values(spendFns)]) expect(f).not.toHaveBeenCalled()
  })

  it("passes the session participant and the path id; only challenge issuance is rate limited", async () => {
    for (const [path, body] of Object.entries(bodies)) expect((await post(path, body, 'u1')).statusCode).toBeLessThan(300)
    expect(fns.registerGen2AccountKey).toHaveBeenCalledWith(ID, 'ARBITER_2', 'u1', XPUB)
    expect(fns.issueGen2PossessionChallenge).toHaveBeenCalledWith(ID, 'ARBITER_1', 'u1')
    expect(fns.submitGen2Possession).toHaveBeenCalledWith(ID, 'ARBITER_3', 'u1', 'a'.repeat(64), 'b'.repeat(128))
    expect(fns.gen2DestinationRequestFor).toHaveBeenCalledWith(ID, 'SELLER', 'u1', PAYOUT)
    expect(fns.submitGen2Destination).toHaveBeenCalledWith(ID, 'BUYER', 'u1', PAYOUT, 'c'.repeat(128))
    expect(spendFns.gen2SpendRequestFor).toHaveBeenCalledWith(ID, 'u1', 'RELEASE', undefined)
    expect(spendFns.submitGen2SpendSignature).toHaveBeenCalledWith(ID, 'u1', PSBT, undefined, true)
    expect(fns.confirmGen2Descriptor).toHaveBeenCalledWith(ID, 'BUYER', 'u1', 'ayfkaxte', undefined)
    expect(fns.gen2DepositOffer).toHaveBeenCalledWith(ID, 'u1', ADDR)
    expect(fns.issueGen2LeafKeyChallenge).toHaveBeenCalledWith(ID, 'SELLER', 'u1', 2, 'd'.repeat(64))
    expect(fns.submitGen2LeafKey).toHaveBeenCalledWith(ID, 'BUYER', 'u1', 0, 'e'.repeat(64), 'a'.repeat(64), 'b'.repeat(128))
    expect(fns.issueGen2LeafKeyRound).toHaveBeenCalledWith(ID, 'ARBITER_2', 'u1')
    expect(fns.submitGen2LeafKeyRound).toHaveBeenCalledWith(ID, 'SELLER', 'u1', ['a'.repeat(64), 'f'.repeat(64)], ['d'.repeat(64), 'e'.repeat(64)], ['b'.repeat(128), 'c'.repeat(128)])
    expect(limited).toEqual([`gen2-challenge:${base}/possession-challenge`, `gen2-challenge:${base}/leaf-key-challenge`, `gen2-challenge:${base}/leaf-key-round`])
  })

  it("key round: the Market never sends a key to open a round; an answer is exactly two challenges, two keys and two proofs", async () => {
    for (const body of [{ role: 'SELLER', key: 'd'.repeat(64) }, { role: 'SELLER', keys: ['d'.repeat(64)] }, { role: 'SELLER', slot: 0 }, { role: 'SELLER', accountXpub: XPUB }, {}]) {
      expect((await post('leaf-key-round', body, 'u1')).statusCode).toBeGreaterThanOrEqual(400)
    }
    const ok = bodies['leaf-key-round/answer'] as Record<string, unknown>
    for (const body of [
      { ...ok, keys: ['d'.repeat(64)] }, { ...ok, signatures: ['b'.repeat(128)] }, { ...ok, challenges: ['a'.repeat(64)] }, { ...ok, keys: ['D'.repeat(64), 'e'.repeat(64)] },
      { ...ok, accountXpub: XPUB }, { ...ok, slot: 0 }, { ...ok, role: 'OPERATOR' },
    ]) expect((await post('leaf-key-round/answer', body, 'u1')).statusCode).toBeGreaterThanOrEqual(400)
    expect(fns.issueGen2LeafKeyRound).not.toHaveBeenCalled()
    expect(fns.submitGen2LeafKeyRound).not.toHaveBeenCalled()
  })

  it("set-up requests: reads that need a session and pass only the session participant and the path id", async () => {
    for (const [path, fn] of [['policy-confirmation-request', stepsFns.gen2PolicyConfirmationRequestFor], ['deposit-record-request', stepsFns.gen2DepositRecordRequestFor]] as const) {
      fn.mockClear()
      expect((await app.inject({ method: 'GET', url: `${base}/${path}` })).statusCode).toBe(401)
      expect(fn).not.toHaveBeenCalled()
      expect((await app.inject({ method: 'GET', url: `${base}/${path}?participantId=u2`, headers: { 'x-participant': 'u1' } })).statusCode).toBe(200)
      expect(fn).toHaveBeenCalledWith(ID, 'u1')
    }
  })

  it("recovery file: needs a session, takes only the role and the signer's outpoint, 201 the first time and 200 on a repeat", async () => {
    const fn = stepsFns.recordGen2RecoveryFile
    fn.mockClear()
    const body = { role: 'SELLER', txid: 'ab'.repeat(32), vout: 0 }
    expect((await post('recovery-file', body)).statusCode).toBe(401)
    for (const bad of [{ ...body, role: 'ARBITER_1' }, { ...body, txid: 'AB'.repeat(32) }, { ...body, vout: -1 }, { ...body, vout: '0' }, { ...body, recoveryFile: 'x' }, { role: 'SELLER', txid: body.txid }]) {
      expect((await post('recovery-file', bad, 'u1')).statusCode).toBeGreaterThanOrEqual(400)
    }
    expect(fn).not.toHaveBeenCalled()
    stepsCreated = true
    expect((await post('recovery-file', body, 'u1')).statusCode).toBe(201)
    expect(fn).toHaveBeenCalledWith(ID, 'SELLER', 'u1', { txid: body.txid, vout: 0 })
    stepsCreated = false
    expect((await post('recovery-file', body, 'u1')).statusCode).toBe(200)
  })

  it("deposit-tx: a read that needs a session and passes only the session participant and the path id", async () => {
    stepsFns.gen2DepositTxFor.mockClear()
    expect((await app.inject({ method: 'GET', url: `${base}/deposit-tx` })).statusCode).toBe(401)
    expect(stepsFns.gen2DepositTxFor).not.toHaveBeenCalled()
    const r = await app.inject({ method: 'GET', url: `${base}/deposit-tx?participantId=u2`, headers: { 'x-participant': 'u1' } })
    expect(r.statusCode).toBe(200)
    expect(stepsFns.gen2DepositTxFor).toHaveBeenCalledWith(ID, 'u1')
  })

  it("leaf keys: only slot 0 or 2, a lower-case x-only key, and no extra field", async () => {
    for (const body of [{ role: 'SELLER', slot: 1, key: 'd'.repeat(64) }, { role: 'SELLER', slot: '0', key: 'd'.repeat(64) }, { role: 'SELLER', slot: 0, key: 'D'.repeat(64) }, { role: 'SELLER', slot: 0, key: 'd'.repeat(64), accountXpub: XPUB }]) {
      expect((await post('leaf-key-challenge', body, 'u1')).statusCode).toBeGreaterThanOrEqual(400)
    }
    expect(fns.issueGen2LeafKeyChallenge).not.toHaveBeenCalled()
  })

  it("a proof arrives as its bare signature or as the signer's signed proof PSBT, never both, and the PSBT carries exactly one signature", async () => {
    const signed = (sigs: number, sigBytes = 64) => {
      const psbt = new bitcoin.Psbt()
      psbt.addInput({ hash: Buffer.alloc(32, 1), index: 0, witnessUtxo: { script: Buffer.concat([Buffer.from([0x51, 0x20]), Buffer.alloc(32, 2)]), value: 1n } })
      psbt.addOutput({ script: Buffer.from([0x6a]), value: 0n })
      if (sigs) psbt.updateInput(0, { tapScriptSig: Array.from({ length: sigs }, (_, i) => ({ pubkey: Buffer.alloc(32, 3 + i), leafHash: Buffer.alloc(32, 4), signature: Buffer.alloc(sigBytes, 0xab) })) })
      return psbt.toBase64()
    }
    const { signature: _s, ...possession } = bodies.possession as { signature: string }
    const { signature: _d, ...destination } = bodies.destination as { signature: string }
    expect((await post('possession', { ...possession, psbt: signed(1) }, 'u1')).statusCode).toBe(201)
    expect(fns.submitGen2Possession).toHaveBeenCalledWith(ID, 'ARBITER_3', 'u1', 'a'.repeat(64), 'ab'.repeat(64))
    expect((await post('destination', { ...destination, psbt: signed(1) }, 'u1')).statusCode).toBe(201)
    expect(fns.submitGen2Destination).toHaveBeenCalledWith(ID, 'BUYER', 'u1', PAYOUT, 'ab'.repeat(64))
    fns.submitGen2Possession.mockClear(); fns.submitGen2Destination.mockClear()
    for (const [path, body] of [
      ['possession', possession], ['possession', { ...bodies.possession, psbt: signed(1) }], ['possession', { ...possession, psbt: signed(0) }],
      ['possession', { ...possession, psbt: signed(2) }], ['possession', { ...possession, psbt: signed(1, 65) }], ['possession', { ...possession, psbt: 'not a psbt '.repeat(5) }],
      ['destination', destination], ['destination', { ...bodies.destination, psbt: signed(1) }], ['destination', { ...destination, psbt: signed(2) }],
    ] as const) expect((await post(path, body, 'u1')).statusCode).toBeGreaterThanOrEqual(400)
    expect(fns.submitGen2Possession).not.toHaveBeenCalled()
    expect(fns.submitGen2Destination).not.toHaveBeenCalled()
  })

  it("refuses an identity or unknown field in the body, an unknown role, an operator confirmation or destination, and a bad id", async () => {
    for (const [path, body] of [
      ['keys', { ...bodies.keys, participantId: 'u2' }], ['possession-challenge', { role: 'ARBITER_4' }],
      ['possession', { ...bodies.possession, role: 'OPERATOR' }], ['descriptor-confirmation', { role: 'ARBITER_1', descriptorChecksum: 'ayfkaxte' }],
      ['descriptor-confirmation', { role: 'SELLER', descriptorChecksum: 'AYFKAXTE' }],
      ['descriptor-confirmation', { role: 'SELLER' }], ['descriptor-confirmation', { role: 'SELLER', descriptorChecksum: 'ayfkaxte', publicDescriptorChecksum: 'ayfkaxte' }],
      ['deposit-offer', { clientAddress: 'x', policy: {} }],
      ['destination-request', { role: 'ARBITER_1', address: PAYOUT }], ['destination', { ...bodies.destination, fundingTxid: 'ab'.repeat(32) }],
      ['destination', { ...bodies.destination, signature: 'C'.repeat(128) }],
      ['spend-request', { kind: 'SPLIT' }], ['spend-signature', { psbt: PSBT, role: 'ARBITER_1' }], ['spend-request', { kind: 'REFUND', cooperative: 'yes' }],
    ] as const) expect((await post(path, body, 'u1')).statusCode).toBeGreaterThanOrEqual(400)
    expect((await app.inject({ method: 'POST', url: '/v1/settlement/gen2/escrows/nope/keys', payload: bodies.keys, headers: { 'x-participant': 'u1' } })).statusCode).toBeGreaterThanOrEqual(400)
    for (const f of [...Object.values(fns), ...Object.values(spendFns)]) expect(f).not.toHaveBeenCalled()
  })
})

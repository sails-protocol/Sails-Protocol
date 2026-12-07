// Route wiring of the commitment pair (E25/E26 F4): session required, strict bodies, the session participant and the
// path ids passed on, never a client-chosen role or policy. The behaviour is proved in
// tests/integration/commitmentPairRoutes.test.ts; the rail and policy rules are proved here.
import Fastify from 'fastify'

jest.mock('../src/common/middleware/auth', () => ({
  requireAuth: async (req: any, reply: any) => {
    if (!req.headers['x-participant']) return reply.code(401).send()
    req.participantId = req.headers['x-participant']
  },
}))
const POLICY = { policyVersion: 'v', capability: 'FIXED_ARBITER_COMMITMENT', mode: 'trusted-list', rail: 'MULTISIG', arbiterSelection: 'fixed', appeal: 'NONE_SCRIPT_FIXED', hosting: 'h', liveness: 'NONE_UNDER_CURRENT_SCRIPT' }
const fns = {
  commitmentTerms: jest.fn(async (..._a: unknown[]) => ({ terms: true })),
  proposeCommitmentPair: jest.fn(async (..._a: unknown[]) => ({ pairId: 'p' })),
  listCommitmentPairs: jest.fn(async (..._a: unknown[]) => []),
  signCommitmentPair: jest.fn(async (..._a: unknown[]) => ({ state: 'COMMITTED' })),
  withdrawCommitmentPair: jest.fn(async (..._a: unknown[]) => ({ state: 'WITHDRAWN' })),
}
jest.mock('../src/modules/open-p2p/commitment-terms', () => ({ ARBITRATION_POLICIES: { MULTISIG: POLICY }, ...fns }))

import { commitmentPairRoutes } from '../src/modules/open-p2p/commitment-pair.routes'
import { hashArbitrationPolicy } from '../src/modules/open-p2p/arbitration-commitment'

const PAIR = '123e4567-e89b-12d3-a456-426614174000'
const propose = { idempotencyKey: 'k', trade: { commitment: {}, declaredDigest: 'd', takerSignature: 's' }, arbitration: { commitment: {}, declaredDigest: 'd', takerSignature: 's' } }

describe('commitment pair routes', () => {
  const app = Fastify()
  beforeAll(async () => { await app.register(commitmentPairRoutes); await app.ready() })
  afterAll(async () => { await app.close() })
  beforeEach(() => Object.values(fns).forEach((f) => f.mockClear()))
  const call = (method: 'GET' | 'POST', url: string, participant?: string, payload?: object) =>
    app.inject({ method, url, ...(payload ? { payload } : {}), headers: participant ? { 'x-participant': participant } : {} })

  it("the arbitration policy is public, with its canonical digest; an unknown rail is 404", async () => {
    const res = await call('GET', '/v1/openp2p/arbitration-policies/MULTISIG')
    expect(res.statusCode).toBe(200)
    expect(res.json().data).toEqual({ policy: POLICY, digest: hashArbitrationPolicy(POLICY as any) })
    expect((await call('GET', '/v1/openp2p/arbitration-policies/toString')).statusCode).toBe(404)
  })

  it("every other route requires a session", async () => {
    for (const [m, u, p] of [
      ['GET', '/v1/openp2p/trades/t1/commitment-terms'], ['POST', '/v1/openp2p/trades/t1/commitment-pairs', propose],
      ['GET', '/v1/openp2p/trades/t1/commitment-pairs'], ['POST', `/v1/openp2p/commitment-pairs/${PAIR}/sign`, { idempotencyKey: 'k', tradeSignature: 's', arbitrationSignature: 's' }],
      ['POST', `/v1/openp2p/commitment-pairs/${PAIR}/withdraw`, { idempotencyKey: 'k', proof: 'p' }],
    ] as const) expect((await call(m, u, undefined, p as object | undefined)).statusCode).toBe(401)
    Object.values(fns).forEach((f) => expect(f).not.toHaveBeenCalled())
  })

  it("passes the session participant and path ids; a role, a policy or any unknown field in the body is refused", async () => {
    expect((await call('POST', '/v1/openp2p/trades/t1/commitment-pairs', 'u1', propose)).statusCode).toBe(201)
    expect(fns.proposeCommitmentPair).toHaveBeenCalledWith('t1', 'u1', propose)
    expect((await call('POST', `/v1/openp2p/commitment-pairs/${PAIR}/sign`, 'u1', { idempotencyKey: 'k', tradeSignature: 's', arbitrationSignature: 's' })).statusCode).toBe(200)
    expect(fns.signCommitmentPair).toHaveBeenCalledWith(PAIR, 'u1', { idempotencyKey: 'k', tradeSignature: 's', arbitrationSignature: 's' })
    fns.proposeCommitmentPair.mockClear(); fns.signCommitmentPair.mockClear()
    // Refused by the strict schema (the app's error handler maps the ZodError to 400; this bare instance has none).
    expect((await call('POST', '/v1/openp2p/trades/t1/commitment-pairs', 'u1', { ...propose, arbitration: { ...propose.arbitration, policy: POLICY } })).statusCode).toBeGreaterThanOrEqual(400)
    expect((await call('POST', `/v1/openp2p/commitment-pairs/${PAIR}/sign`, 'u1', { idempotencyKey: 'k', tradeSignature: 's', arbitrationSignature: 's', role: 'maker' })).statusCode).toBeGreaterThanOrEqual(400)
    expect((await call('POST', `/v1/openp2p/commitment-pairs/${PAIR}/withdraw`, 'u1', { proof: 'p' })).statusCode).toBeGreaterThanOrEqual(400) // idempotencyKey required
    expect(fns.proposeCommitmentPair).not.toHaveBeenCalled()
    expect(fns.signCommitmentPair).not.toHaveBeenCalled()
    expect(fns.withdrawCommitmentPair).not.toHaveBeenCalled()
  })
})

describe('commitment pair rail and policy rules', () => {
  const load = (env: Record<string, string | undefined>) => {
    for (const [k, v] of Object.entries(env)) { if (v === undefined) delete process.env[k]; else process.env[k] = v }
    let mod: any
    jest.isolateModules(() => {
      jest.doMock('../src/common/database', () => ({ prisma: {} }))
      mod = jest.requireActual('../src/modules/open-p2p/commitment-terms')
    })
    return mod
  }
  const saved = { ...process.env }
  afterEach(() => { process.env = { ...saved } })

  it("item 1: the rail is enabled only for MULTISIG on regtest with a ruling key", () => {
    expect([...load({ NODE_ENV: 'development', MULTISIG_NETWORK: 'regtest', ARBITER_RULING_PUBLIC_KEY: 'ab'.repeat(32) }).commitmentEnabledRails()]).toEqual(['MULTISIG'])
    expect([...load({ NODE_ENV: 'development', MULTISIG_NETWORK: 'testnet', ARBITER_RULING_PUBLIC_KEY: 'ab'.repeat(32) }).commitmentEnabledRails()]).toEqual([])
    expect([...load({ NODE_ENV: 'development', MULTISIG_NETWORK: 'regtest', ARBITER_RULING_PUBLIC_KEY: undefined }).commitmentEnabledRails()]).toEqual([])
  })

  it("item 2: the first MULTISIG policy version, with the fixed-arbiter values R1-R7 require, frozen", () => {
    const { ARBITRATION_POLICIES } = load({ NODE_ENV: 'development' })
    const { validateArbitrationTerms } = jest.requireActual('../src/modules/open-p2p/arbitration-commitment')
    expect(ARBITRATION_POLICIES.MULTISIG).toEqual({
      policyVersion: 'sails-arbitration-multisig-fixed-v1', capability: 'FIXED_ARBITER_COMMITMENT', mode: 'trusted-list', rail: 'MULTISIG',
      arbiterSelection: 'fixed', appeal: 'NONE_SCRIPT_FIXED', hosting: 'PARTIES_KEEP_EVIDENCE_NODE_MAY_HOST_NOT_SOLE_SOURCE', liveness: 'NONE_UNDER_CURRENT_SCRIPT',
    })
    expect(Object.isFrozen(ARBITRATION_POLICIES.MULTISIG)).toBe(true)
    const commitment = { arbitrationCapability: 'FIXED_ARBITER_COMMITMENT', rail: 'MULTISIG', arbiterRef: 'ab'.repeat(32) }
    expect(validateArbitrationTerms(commitment, ARBITRATION_POLICIES.MULTISIG, 'FIXED_ARBITER_COMMITMENT')).toEqual([])
  })
})

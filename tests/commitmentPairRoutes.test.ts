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
  const BTC_TRADE = { id: 't1', buyerId: 'u1', sellerId: 'u2', asset: 'BTC', amount: 1, tradeIntentId: 'i1', acceptedEnvelopeId: null, offer: { userId: 'u2' } }
  // Gen-2 admission needs the release reorg sweeper (gen2-gate.ts); on unless a case turns it off.
  const load = (given: Record<string, string | undefined>) => {
    const env = { MULTISIG_RELEASE_REORG_SWEEPER: 'true', ...given }
    for (const [k, v] of Object.entries(env)) { if (v === undefined) delete process.env[k]; else process.env[k] = v }
    let mod: any
    jest.isolateModules(() => {
      jest.doMock('../src/common/database', () => ({ prisma: { trade: { findUnique: async () => BTC_TRADE } } }))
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

  const RULING = 'ab'.repeat(32)
  it("item 1b: Gen-2 is enabled only with its flag on regtest, beside MULTISIG and never instead of it", () => {
    const rails = (env: Record<string, string | undefined>) => [...load({ NODE_ENV: 'development', ...env }).commitmentEnabledRails()]
    expect(rails({ MULTISIG_NETWORK: 'regtest', ARBITER_RULING_PUBLIC_KEY: RULING, GEN2_TAPROOT_ESCROW: undefined })).toEqual(['MULTISIG'])
    expect(rails({ MULTISIG_NETWORK: 'regtest', ARBITER_RULING_PUBLIC_KEY: RULING, GEN2_TAPROOT_ESCROW: '1' })).toEqual(['MULTISIG'])
    expect(rails({ MULTISIG_NETWORK: 'regtest', ARBITER_RULING_PUBLIC_KEY: RULING, GEN2_TAPROOT_ESCROW: 'true' })).toEqual(['MULTISIG', 'MULTISIG_TAPROOT'])
    expect(rails({ MULTISIG_NETWORK: 'regtest', ARBITER_RULING_PUBLIC_KEY: undefined, GEN2_TAPROOT_ESCROW: 'true' })).toEqual([]) // rulings are signed by that key on both rails
    expect(rails({ MULTISIG_NETWORK: 'testnet', ARBITER_RULING_PUBLIC_KEY: RULING, GEN2_TAPROOT_ESCROW: 'true' })).toEqual([])
    // without the release reorg sweeper Gen-2 is not offered; MULTISIG is unaffected
    expect(rails({ MULTISIG_NETWORK: 'regtest', ARBITER_RULING_PUBLIC_KEY: RULING, GEN2_TAPROOT_ESCROW: 'true', MULTISIG_RELEASE_REORG_SWEEPER: undefined })).toEqual(['MULTISIG'])
    expect(rails({ MULTISIG_NETWORK: 'regtest', ARBITER_RULING_PUBLIC_KEY: RULING, GEN2_TAPROOT_ESCROW: 'true', MULTISIG_RELEASE_REORG_SWEEPER: 'false' })).toEqual(['MULTISIG'])
  })

  it("item 1d: the signet rehearsal (explicit) opens Gen-2 alone; the legacy rail never runs off regtest; nothing on mainnet", () => {
    const rails = (env: Record<string, string | undefined>) => [...load({ NODE_ENV: 'development', ARBITER_RULING_PUBLIC_KEY: RULING, GEN2_TAPROOT_ESCROW: 'true', MOCK_ESCROW: 'false', ...env }).commitmentEnabledRails()]
    expect(rails({ MULTISIG_NETWORK: 'testnet', GEN2_REHEARSAL_NETWORK: 'signet' })).toEqual(['MULTISIG_TAPROOT'])
    expect(rails({ MULTISIG_NETWORK: 'testnet', GEN2_REHEARSAL_NETWORK: 'signet', GEN2_TAPROOT_ESCROW: undefined })).toEqual([])
    expect(rails({ MULTISIG_NETWORK: 'regtest', GEN2_REHEARSAL_NETWORK: undefined })).toEqual(['MULTISIG', 'MULTISIG_TAPROOT'])
    expect(rails({ MULTISIG_NETWORK: 'testnet', GEN2_REHEARSAL_NETWORK: 'signet', MULTISIG_RELEASE_REORG_SWEEPER: undefined })).toEqual([])
  })

  it("item 1e: the signet rehearsal refuses to boot without its required settings (the mock escrow skips the pair)", () => {
    const boot = (env: Record<string, string | undefined>) => () => load({ NODE_ENV: 'development', ARBITER_RULING_PUBLIC_KEY: RULING, GEN2_TAPROOT_ESCROW: 'true', MOCK_ESCROW: 'false', MULTISIG_NETWORK: 'testnet', GEN2_REHEARSAL_NETWORK: 'signet', ...env })
    expect(boot({})).not.toThrow()
    for (const env of [
      { MOCK_ESCROW: undefined }, { MOCK_ESCROW: 'true' },
      { GEN2_REHEARSAL_NETWORK: 'testnet' }, { GEN2_REHEARSAL_NETWORK: 'Signet' }, { GEN2_REHEARSAL_NETWORK: '' },
      { MULTISIG_NETWORK: 'regtest' }, { MULTISIG_NETWORK: 'bitcoin', MULTISIG_FUNDING_REQUIRED_CONFIRMATIONS: '6' },
    ]) expect(boot(env)).toThrow(/Refusing to boot the signet rehearsal/)
  })

  it("item 1c (Q3): no step swaps rails, in either direction; an unopened rail asked for by name is refused", async () => {
    const refused = { code: 'E25_RAIL_NOT_ENABLED' }
    const proposeWith = (rail: unknown) => ({ idempotencyKey: 'k', trade: { commitment: { rail }, declaredDigest: 'd', takerSignature: 's' }, arbitration: { commitment: {}, declaredDigest: 'd', takerSignature: 's' } })
    // Gen-2 closed, MULTISIG open: Gen-2 asked for is refused, not served as MULTISIG.
    let m = load({ NODE_ENV: 'development', MULTISIG_NETWORK: 'regtest', ARBITER_RULING_PUBLIC_KEY: RULING, GEN2_TAPROOT_ESCROW: undefined })
    await expect(m.commitmentTerms('t1', 'u1', 'MULTISIG_TAPROOT')).rejects.toMatchObject(refused)
    await expect(m.proposeCommitmentPair('t1', 'u1', proposeWith('MULTISIG_TAPROOT'))).rejects.toMatchObject(refused)
    // A rail that is not the asset's is refused whatever is open.
    m = load({ NODE_ENV: 'development', MULTISIG_NETWORK: 'regtest', ARBITER_RULING_PUBLIC_KEY: RULING, GEN2_TAPROOT_ESCROW: 'true' })
    for (const rail of ['LIGHTNING_HODL', 'MOCK', 'toString', 7]) await expect(m.commitmentTerms('t1', 'u1', rail)).rejects.toMatchObject(refused)
    // Both open: each asked-for rail gets past the rail check (it stops later, at the accepted revision).
    for (const rail of [undefined, 'MULTISIG', 'MULTISIG_TAPROOT']) await expect(m.commitmentTerms('t1', 'u1', rail)).rejects.toMatchObject({ code: 'E25_OFFER_ENVELOPE_INVALID' })
  })

  it("item 2b: each Gen-2 operator set is its own frozen policy version; neither rail accepts the other's policy", () => {
    const { ARBITRATION_POLICIES, gen2ArbitrationPolicy } = load({ NODE_ENV: 'development' })
    const { validateArbitrationTerms, hashArbitrationPolicy } = jest.requireActual('../src/modules/open-p2p/arbitration-commitment')
    expect(ARBITRATION_POLICIES.MULTISIG_TAPROOT).toBeUndefined() // never served as a set-less template
    const gen2 = gen2ArbitrationPolicy('1'.repeat(64))
    expect(hashArbitrationPolicy(gen2ArbitrationPolicy('2'.repeat(64)))).not.toBe(hashArbitrationPolicy(gen2)) // another set, another signed digest
    expect(gen2).toEqual({
      policyVersion: `sails-arbitration-gen2-quorum-v1/${'1'.repeat(64)}`, capability: 'FIXED_ARBITER_COMMITMENT', mode: 'trusted-list', rail: 'MULTISIG_TAPROOT',
      arbiterSelection: 'fixed', appeal: 'NONE_SCRIPT_FIXED', hosting: 'PARTIES_KEEP_EVIDENCE_NODE_MAY_HOST_NOT_SOLE_SOURCE', liveness: 'NONE_UNDER_CURRENT_SCRIPT',
    })
    expect(Object.isFrozen(gen2)).toBe(true)
    const on = (rail: string) => ({ arbitrationCapability: 'FIXED_ARBITER_COMMITMENT', rail, arbiterRef: 'cd'.repeat(32) })
    expect(validateArbitrationTerms(on('MULTISIG_TAPROOT'), gen2, 'FIXED_ARBITER_COMMITMENT')).toEqual([])
    expect(validateArbitrationTerms(on('MULTISIG_TAPROOT'), ARBITRATION_POLICIES.MULTISIG, 'FIXED_ARBITER_COMMITMENT')).toContain('E26_CONTRADICTORY_ARBITRATION_TERMS:policy.rail')
    expect(validateArbitrationTerms(on('MULTISIG'), gen2, 'FIXED_ARBITER_COMMITMENT')).toContain('E26_CONTRADICTORY_ARBITRATION_TERMS:policy.rail')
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

describe('gen-2 commitment terms: zero-fee policy and the operator set in the signed policy', () => {
  const RULING = 'ab'.repeat(32)
  const OPS = [{ id: 'op-1', publicKey: '1'.repeat(64) }, { id: 'op-2', publicKey: '2'.repeat(64) }, { id: 'op-3', publicKey: '3'.repeat(64) }]
  // Everyone else the terms read: the two parties and the holder of the ruling key.
  const PEOPLE = [{ id: 'u1', publicKey: '4'.repeat(64) }, { id: 'u2', publicKey: '5'.repeat(64) }, { id: 'judge', publicKey: RULING }]
  let people: { id: string; publicKey: string }[], tradeParties: { buyerId: string; sellerId: string }, recordedSets: jest.Mock, storedPair: Record<string, any> | null
  beforeEach(() => { people = PEOPLE; tradeParties = { buyerId: 'u1', sellerId: 'u2' }; recordedSets = jest.fn(async () => ({ count: 1 })); storedPair = null })
  const FEE_POLICY = { protocolFeeRate: '0', payerModel: 'SELLER', economicBasis: 'GROSS', requiredConfirmations: 1, smallTradeRule: null }
  const saved = { ...process.env }
  afterEach(() => { process.env = { ...saved } })
  const load = (live: { id: string } | null) => {
    Object.assign(process.env, { NODE_ENV: 'development', MULTISIG_NETWORK: 'regtest', ARBITER_RULING_PUBLIC_KEY: RULING, GEN2_TAPROOT_ESCROW: 'true', MULTISIG_RELEASE_REORG_SWEEPER: 'true', TRUSTED_ARBITRATORS: 'op-1,op-2,op-3' })
    const envelope = { id: 'env-1', ownerPublicKey: 'o'.repeat(64), logicalOfferId: 'l1', contentDigest: 'c'.repeat(64), revision: 1, expiresAt: new Date(Date.now() + 3_600_000) }
    let mod: any
    jest.isolateModules(() => {
      jest.doMock('../src/common/database', () => ({ prisma: {
        trade: { findFirst: async () => tradeParties, findUnique: async () => ({ id: 't1', ...tradeParties, asset: 'BTC', amount: { toFixed: () => '0.00100000' }, tradeIntentId: 'i1', acceptedEnvelopeId: 'env-1', offer: { userId: 'u2' } }) },
        offerEnvelope: { findUnique: async () => envelope },
        user: { findUniqueOrThrow: async () => ({ publicKey: 't'.repeat(64) }), findMany: async () => [...OPS, ...people] },
        commitmentPair: { findUnique: async () => storedPair },
        gen2OperatorSet: { createMany: (...a: unknown[]) => recordedSets(...a), findUnique: async () => storedPair?.operators ?? null },
        $queryRaw: async () => [{ t: new Date() }],
        feePolicyVersion: { findUnique: async () => null },
      } }))
      jest.doMock('../src/modules/open-liquidity/offer-envelope-repository', () => ({ offerEnvelopeRepository: {
        getLatest: async () => ({ status: 'RESOLVED', row: envelope }),
        reconstructSignedEnvelope: () => ({ side: 'SELL', priceUsd: '60000', paymentMethod: 'OTHER' }),
      } }))
      jest.doMock('../src/modules/open-settlement/fee-policy.service', () => ({ feePolicyService: { findLivePolicyForRail: async () => live } }))
      jest.doMock('../src/modules/open-p2p/commitment-pair.service', () => ({ ...jest.requireActual('../src/modules/open-p2p/commitment-pair.service'), loadFeePolicy: async () => FEE_POLICY }))
      mod = jest.requireActual('../src/modules/open-p2p/commitment-terms')
    })
    return mod
  }

  it("without a published policy for the Gen-2 rail the terms are refused; an absent policy never becomes zero", async () => {
    await expect(load(null).commitmentTerms('t1', 'u1', 'MULTISIG_TAPROOT')).rejects.toMatchObject({ code: 'E25_FEE_POLICY_NOT_PUBLISHED' })
  })

  it("the policy version names the operator set (ids and keys) given in clear; arbiterRef stays the ruling key", async () => {
    const { gen2OperatorSetDigest } = jest.requireActual('../src/modules/open-settlement/gen2-gate')
    const terms = await load({ id: '11111111-1111-4111-8111-111111111111' }).commitmentTerms('t1', 'u1', 'MULTISIG_TAPROOT')
    const digest = gen2OperatorSetDigest(OPS.map((o) => o.id), OPS.map((o) => o.publicKey))
    expect(terms.trade.rail).toBe('MULTISIG_TAPROOT')
    expect(terms.arbitration.policy.policyVersion).toBe(`sails-arbitration-gen2-quorum-v1/${digest}`)
    expect(terms.arbitration.operators).toEqual({ digest, operatorIds: ['op-1', 'op-2', 'op-3'], operatorPublicKeys: OPS.map((o) => o.publicKey) })
    expect(terms.arbitration.commitment.arbiterRef).toBe(RULING)
    expect(terms.feePolicy).toEqual(FEE_POLICY)
  })

  it("Gen-2 terms are V3: the payment window (30 by default) is in the terms both parties sign, and the arbitration binds the V3 tag", async () => {
    const terms = await load({ id: '11111111-1111-4111-8111-111111111111' }).commitmentTerms('t1', 'u1', 'MULTISIG_TAPROOT')
    expect(terms.trade).toMatchObject({ commitmentVersion: 3, paymentWindowMinutes: 30, rail: 'MULTISIG_TAPROOT' })
    expect(terms.arbitration.commitment.commitmentDomainTag).toBe('sails-trade-commitment-v3')
  })

  it("the legacy rail keeps V2 terms, unchanged (no window)", async () => {
    const terms = await load({ id: '11111111-1111-4111-8111-111111111111' }).commitmentTerms('t1', 'u1', 'MULTISIG')
    expect(terms.trade.commitmentVersion).toBe(2)
    expect('paymentWindowMinutes' in terms.trade).toBe(false)
    expect(terms.arbitration.commitment.commitmentDomainTag).toBe('sails-trade-commitment-v2')
  })

  describe("the parties, the ruling key and the operators are different participants (409 ROLE_CONFLICT)", () => {
    const LIVE = { id: '11111111-1111-4111-8111-111111111111' }
    const conflict = { statusCode: 409, code: 'ROLE_CONFLICT' }
    const holds = (id: string, publicKey: string) => PEOPLE.filter((p) => p.id !== 'judge').map((p) => (p.id === id ? { id, publicKey } : p))
    const proposal = (rail: string) => ({
      idempotencyKey: 'k', trade: { commitment: { rail, commitmentVersion: rail === 'MULTISIG' ? 2 : 3, anchorRef: 'i1', network: 'regtest', offerEnvelopeDigest: 'c'.repeat(64), feePolicyVersionId: LIVE.id }, declaredDigest: 'd', takerSignature: 's' },
      arbitration: { commitment: { arbiterRef: RULING }, declaredDigest: 'd', takerSignature: 's' },
    })
    const BOTH = ['MULTISIG_TAPROOT', 'MULTISIG']

    it.each(BOTH.flatMap((rail) => [[rail, 'u1'], [rail, 'u2']]))("%s terms and proposal are refused when %s holds the ruling key", async (rail, party) => {
      people = holds(party, RULING)
      await expect(load(LIVE).commitmentTerms('t1', 'u1', rail)).rejects.toMatchObject(conflict)
      await expect(load(LIVE).proposeCommitmentPair('t1', 'u1', proposal(rail))).rejects.toMatchObject(conflict)
      expect(recordedSets).not.toHaveBeenCalled()
    })

    it.each([['the buyer', { buyerId: 'op-2', sellerId: 'u2' }], ['the seller', { buyerId: 'u1', sellerId: 'op-3' }]])("Gen-2 terms and proposal are refused when %s is an operator; MULTISIG has none", async (_who, parties) => {
      tradeParties = parties
      const caller = parties.buyerId
      await expect(load(LIVE).commitmentTerms('t1', caller, 'MULTISIG_TAPROOT')).rejects.toMatchObject(conflict)
      await expect(load(LIVE).proposeCommitmentPair('t1', caller, proposal('MULTISIG_TAPROOT'))).rejects.toMatchObject(conflict)
      expect(recordedSets).not.toHaveBeenCalled()
      expect((await load(LIVE).commitmentTerms('t1', caller, 'MULTISIG')).trade.rail).toBe('MULTISIG')
    })

    it("a ruling key without an account is refused for Gen-2; different people pass", async () => {
      await load(LIVE).proposeCommitmentPair('t1', 'u1', proposal('MULTISIG_TAPROOT')).catch((e: { code?: string }) => expect(e.code).not.toBe('ROLE_CONFLICT'))
      expect(recordedSets).toHaveBeenCalledTimes(1) // past the role check
      people = PEOPLE.filter((p) => p.id !== 'judge')
      await expect(load(LIVE).commitmentTerms('t1', 'u1', 'MULTISIG_TAPROOT')).rejects.toMatchObject(conflict)
    })

    it("a pair proposed before this rule is not signed, and can still be withdrawn", async () => {
      const { gen2OperatorSetDigest } = jest.requireActual('../src/modules/open-settlement/gen2-gate')
      const ids = OPS.map((o) => o.id), keys = OPS.map((o) => o.publicKey), digest = gen2OperatorSetDigest(ids, keys)
      const sign = (m: any, by: string) => m.signCommitmentPair('p1', by, { idempotencyKey: 'k', tradeSignature: 's', arbitrationSignature: 's' })
      for (const rail of BOTH) {
        storedPair = {
          anchorRef: 'i1', rail, trade: { makerPublicKey: 't'.repeat(64) }, arbitration: { arbiterRef: RULING }, policy: { policyVersion: `sails-arbitration-gen2-quorum-v1/${digest}` },
          operators: { digest, operatorIds: ids, operatorPublicKeys: keys },
        }
        people = PEOPLE
        await sign(load(LIVE), 'u1').catch((e: { code?: string }) => expect(e.code).not.toBe('ROLE_CONFLICT'))
        for (const party of ['u1', 'u2']) {
          people = holds(party, RULING)
          await expect(sign(load(LIVE), party)).rejects.toMatchObject(conflict)
          await load(LIVE).withdrawCommitmentPair('p1', party, { idempotencyKey: 'k', proof: 's' }).catch((e: { code?: string }) => expect(e.code).not.toBe('ROLE_CONFLICT'))
        }
      }
    })
  })

  it.each<[string, string, number]>([['a V2 proposal on Gen-2', 'MULTISIG_TAPROOT', 2], ['a V3 proposal on the legacy rail', 'MULTISIG', 3]])("%s is refused (E25_COMMITMENT_VERSION_REQUIRED) before any pair, escrow or deposit address exists: no fallback", async (_n, rail, version) => {
    const body = { idempotencyKey: 'k', trade: { commitment: { rail, commitmentVersion: version, anchorRef: 'i1' }, declaredDigest: 'd', takerSignature: 's' }, arbitration: { commitment: {}, declaredDigest: 'd', takerSignature: 's' } }
    await expect(load({ id: '11111111-1111-4111-8111-111111111111' }).proposeCommitmentPair('t1', 'u1', body)).rejects.toMatchObject({ statusCode: 409, code: 'E25_COMMITMENT_VERSION_REQUIRED' })
  })
})

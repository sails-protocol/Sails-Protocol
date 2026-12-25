// tests/integration/feeSnapshotPreFundingIntegration.test.ts
//
// Missão 11 Fase 4.1 — real-Postgres proof of the pre-funding waiver
// decision and the fail-closed policy snapshot, end-to-end through the
// REAL escrowService.createEscrow() (not a mocked repository), against a
// real database. Complements:
//   - tests/escrowFeeSnapshotService.test.ts (unit-level, pure
//     computeSnapshotFields() decision logic, fake repository)
//   - tests/multisigFeeConservation.test.ts (unit-level, PSBT construction
//     against frozen escrow fields)
// This file is the one place that proves the REAL insert-time wiring
// (escrow.service.ts's createEscrow() folding computeSnapshotFields()
// into escrowRepository.create()'s single INSERT) actually behaves as
// designed against a real database, not just against a fake repository.
//
// Missão 11 Fase 6.3B.1 — connectivity, authorization, and the fail-loud
// requirePostgres() contract come from the shared
// tests/integration/postgresTestHarness.ts (this file used to fall back
// to a stale, permanently-unreachable ":5433" connection string and
// silently report "passed" with zero assertions run — closed, not
// merely relocated).

import { PrismaClient, Prisma } from '@prisma/client'
import { createPostgresIntegrationHarness } from './postgresTestHarness'
import { createBoundTrade, createCommitmentFixture } from './helpers/committedPairFixture'
import { insertGen1Escrow } from './helpers/gen1EscrowFixture' // new Gen-1 creation is closed by code: an existing Gen-1 escrow row

// No explorer in this lane: the Gen-2 amount floor (tested in gen2Floor.test.ts and on regtest) passes every amount here.
jest.mock('../../src/modules/open-settlement/gen2-floor', () => ({ ...jest.requireActual('../../src/modules/open-settlement/gen2-floor'), assertGen2AmountViable: async () => undefined }))

const COLLECTIBLE_ADDRESS = 'tb1qw508d6qejxtdg4y5r3zarvary0c5xw7kxpjzsx'

describe('Fee snapshot pre-funding waiver + fail-closed (Missão 11 Fase 4.1, real Postgres)', () => {
  jest.setTimeout(60_000)

  const pg = createPostgresIntegrationHarness()
  let dbAvailable = false
  let prisma: PrismaClient
  let escrowService: typeof import('../../src/modules/open-settlement/escrow.service').escrowService
  let escrowRepository: typeof import('../../src/modules/open-settlement/escrow-repository').escrowRepository
  let config: typeof import('../../src/config').config
  let originalCollectionAddress: string | undefined

  beforeAll(async () => {
    await pg.probe()
    dbAvailable = pg.isAvailable()
    if (!dbAvailable) return
    ;({ prisma } = require('../../src/common/database'))
    ;({ escrowService } = require('../../src/modules/open-settlement/escrow.service'))
    ;({ escrowRepository } = require('../../src/modules/open-settlement/escrow-repository'))
    ;({ config } = require('../../src/config'))
    originalCollectionAddress = config.settlement.protocolFeeCollectionAddress
  })

  afterEach(() => {
    if (dbAvailable) config.settlement.protocolFeeCollectionAddress = originalCollectionAddress
  })

  afterAll(async () => {
    // Isolation: a live MULTISIG policy left PUBLISHED would be the rail's live policy for every later suite in this database.
    if (dbAvailable) await retireAnyLivePolicyForRail('MULTISIG')
    if (dbAvailable) await prisma.$disconnect()
  })

  function requirePostgres(name: string): void {
    pg.requirePostgres(name)
  }

  // The escrow's terms are its trade's: the trade is admitted for the amount the test then locks.
  async function createFixtureTrade(suffix: string, amount = '0.01000000', commit = true, feePolicyVersionId?: string) {
    const bound = await createBoundTrade(prisma, { amount, feePolicyVersionId }) // F4: real keys + an E21-admitted trade; bound.commit() = its COMMITTED pair
    const { buyer, seller, trade } = bound
    const offer = await prisma.offer.findUniqueOrThrow({ where: { id: trade.offerId } })
    if (commit) await bound.commit()
    return { trade, buyer, seller }
  }

  // Missão 11 Fase 7.2 — fee_policy_versions_single_published_per_rail_key
  // (migration 20260823182951) allows at most one PUBLISHED row per
  // railScope. Several tests below reuse the literal 'MULTISIG' rail
  // across separate test cases, and Test 6 ("publishing a later policy
  // for the same rail does not retroactively change an already-snapshotted
  // escrow") deliberately publishes twice for the SAME rail within itself
  // — retiring whatever is currently live before publishing keeps every
  // call site here working unchanged, without weakening what any test
  // verifies (no test depends on a PREVIOUS test's policy still being
  // live for a rail).
  async function retireAnyLivePolicyForRail(railScope: string) {
    const live = await prisma.feePolicyVersion.findFirst({ where: { railScope, status: 'PUBLISHED' } })
    if (live) {
      await prisma.feePolicyVersion.update({ where: { id: live.id }, data: { status: 'RETIRED', retiredAt: new Date() } })
    }
  }

  async function createPublishedPolicy(railScope: string, overrides: Record<string, any> = {}) {
    await retireAnyLivePolicyForRail(railScope)
    const suffix = `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`
    return prisma.feePolicyVersion.create({
      data: {
        label: `fase41-${suffix}`,
        railScope,
        status: 'PUBLISHED',
        protocolFeeRate: '0.004',
        payerModel: 'SELLER_PAYS',
        economicBasis: 'SELLER_DELIVERED_VALUE',
        nodeOperatorPct: '30',
        treasuryPct: '25',
        walletRebatePct: '35',
        arbitratorReservePct: '10',
        requiredConfirmations: 2, // a committed policy must have a canonical FeePolicyV1 digest
        createdBy: 'fase41-integration-test',
        publishedAt: new Date(),
        ...overrides,
      },
    })
  }

  // Test 1: no active policy — normal no-fee behavior, unchanged (Fase 4.1 §11.2)
  it('Test 1: createEscrow() with no PUBLISHED policy for the rail creates a legacy (unsnapshotted) escrow', async () => {
    requirePostgres('Test 1')
    const suffix = `t1-${Date.now()}`
    const { trade, buyer } = await createFixtureTrade(suffix, '0.00100000', false) // no committed pair: this test-database escrow takes the existing exemption (deployment_mode)

    const escrow = await escrowService.createEscrow({ tradeId: trade.id, type: 'MOCK', lockedAmount: '0.001', asset: 'BTC' as any }, buyer.id)

    expect(escrow.feePolicyVersionId).toBeNull()
    expect(escrow.snapshotFeeCollectionAddress).toBeNull()
    expect(escrow.snapshotFeeCollectionWaivedPreFunding).toBeNull()
  })

  // Test 2: collectible policy — real address configured, Fmax clears dust
  // (Fase 4.1 §11.4 — R = T + Fmax, distinguished here by the frozen
  // address being set and waivedPreFunding=false).
  // Gen-1 creation is closed by code: the Gen-1 escrow is stored as createEscrow() stores it (insertGen1Escrow: pair lock,
  // the same computeCommittedSnapshotFields(), the same repository insert), so the snapshot decision is still the real one.
  it('Test 2: a Gen-1 escrow with a collectible policy freezes the collection address, waivedPreFunding=false', async () => {
    requirePostgres('Test 2')
    config.settlement.protocolFeeCollectionAddress = COLLECTIBLE_ADDRESS
    const suffix = `t2-${Date.now()}`
    const multisigPolicy = await createPublishedPolicy('MULTISIG')
    const { trade, buyer } = await createFixtureTrade(suffix, undefined, true, multisigPolicy.id) // the trade commits to the rail's live policy

    // 0.01 BTC = 1,000,000 sats; rate=0.004 -> Fmax=4,000 sats, well above dust.
    const escrow = await insertGen1Escrow(prisma, { tradeId: trade.id, lockedAmount: '0.01' })

    expect(escrow.feePolicyVersionId).not.toBeNull()
    expect(escrow.snapshotProtocolFeeRate?.toString()).toBe('0.004')
    expect(escrow.snapshotFeeCollectionWaivedPreFunding).toBe(false)
    expect(escrow.snapshotFeeCollectionAddress).toBe(COLLECTIBLE_ADDRESS)
  })

  // Test 3: pre-funding waived policy — no address configured at all
  // (Fase 4.1 §11.3 — R = T, no reserve ever asked of the seller).
  it('Test 3: a Gen-1 escrow with a policy but NO collection address configured is pre-funding-waived (R=T)', async () => {
    requirePostgres('Test 3')
    config.settlement.protocolFeeCollectionAddress = undefined
    const suffix = `t3-${Date.now()}`
    const multisigPolicy = await createPublishedPolicy('MULTISIG')
    const { trade, buyer } = await createFixtureTrade(suffix, undefined, true, multisigPolicy.id) // the trade commits to the rail's live policy

    const escrow = await insertGen1Escrow(prisma, { tradeId: trade.id, lockedAmount: '0.01' })

    expect(escrow.feePolicyVersionId).not.toBeNull()
    expect(escrow.snapshotProtocolFeeRate?.toString()).toBe('0.004') // the REAL rate, never zeroed
    expect(escrow.snapshotFeeCollectionWaivedPreFunding).toBe(true)
    expect(escrow.snapshotFeeCollectionAddress).toBeNull()
  })

  // Test 4 (Fase 4.1 §4/§11.1): if the escrow insert itself fails, NO
  // escrow row is created at all — proves there is no separate
  // persistence step left to fail independently once a policy is active.
  // Simulated realistically: a computed snapshot referencing a
  // feePolicyVersionId that does not exist hits a REAL Postgres foreign-
  // key rejection (Escrow.feePolicyVersionId's own FK), not a mock.
  it('Test 4: a failing snapshot write aborts the ENTIRE escrow insert — no partial/legacy row is ever left behind', async () => {
    requirePostgres('Test 4')
    const suffix = `t4-${Date.now()}`
    const { trade } = await createFixtureTrade(suffix)

    await expect(
      escrowRepository.create({
        tradeId: trade.id,
        type: 'MOCK' as any,
        lockedAmount: '0.001',
        asset: 'BTC' as any,
        network: undefined,
        timelockHours: 24,
        feeSnapshot: {
          feePolicyVersionId: 'does-not-exist',
          snapshotProtocolFeeRate: new Prisma.Decimal('0.004'),
          snapshotPayerModel: 'SELLER_PAYS' as any,
          snapshotEconomicBasis: 'SELLER_DELIVERED_VALUE' as any,
          snapshotFeeCollectionAddress: null,
          snapshotFeeCollectionWaivedPreFunding: false,
        },
      })
    ).rejects.toThrow(/Foreign key constraint/i)

    const row = await prisma.escrow.findUnique({ where: { tradeId: trade.id } })
    expect(row).toBeNull() // never created as legacy, never created partially
  })

  // Test 5 (Fase 4.1 §4/§11 — "retry does not double-snapshot"): since the
  // snapshot is now folded into escrow creation itself (one INSERT per
  // trade, enforced by Trade.escrowId's own uniqueness check earlier in
  // createEscrow()), there is no "retry the snapshot on an existing
  // escrow" scenario to double-apply — confirmed here by calling
  // computeSnapshotFields() twice against the identical inputs and
  // getting identical results (pure, no hidden mutation), and by the
  // pre-existing DB trigger (feePolicyImmutability.test.ts's own Test E)
  // rejecting any later write to the columns regardless.
  it('Test 5: a second createEscrow() attempt for the SAME trade can never produce a second snapshotted escrow row', async () => {
    requirePostgres('Test 5')
    // New Gen-1 creation is closed by code: the duplicate guard is proven on the open rail, MULTISIG_TAPROOT, with its
    // exactly-zero committed policy (the same set-up as gen2EscrowRecords.test.ts), configured for this test only.
    const OPERATORS = ['fee-snap-op-1', 'fee-snap-op-2', 'fee-snap-op-3']
    const saved = { gen2: config.features.gen2TaprootEscrow, sweeper: config.features.multisigReleaseReorgSweeper, network: config.multisig.network, operators: config.settlement.trustedArbitrators }
    Object.assign(config.features, { gen2TaprootEscrow: true, multisigReleaseReorgSweeper: true }) // Gen-2 admission needs the release reorg sweeper
    Object.assign(config.multisig, { network: 'regtest' })
    Object.assign(config.settlement, { trustedArbitrators: OPERATORS })
    try {
      for (const id of OPERATORS) {
        const publicKey = Buffer.from(require('tweetnacl').sign.keyPair().publicKey).toString('hex')
        await prisma.user.upsert({ where: { id }, update: {}, create: { id, publicKey, displayName: 'Fee Snapshot Test Operator' } })
      }
      const gate = require('../../src/modules/open-settlement/gen2-gate')
      const terms = require('../../src/modules/open-p2p/commitment-terms')
      const set = await gate.currentGen2OperatorSet()
      await gate.recordGen2OperatorSet(set)
      const live = await prisma.feePolicyVersion.findFirst({ where: { railScope: 'MULTISIG_TAPROOT', status: 'PUBLISHED' } })
      const zeroFeePolicyId = live?.id ?? (await prisma.feePolicyVersion.create({
        data: { label: 'gen2-zero', railScope: 'MULTISIG_TAPROOT', status: 'PUBLISHED', publishedAt: new Date(), protocolFeeRate: '0', payerModel: 'SELLER_PAYS', economicBasis: 'SELLER_DELIVERED_VALUE', requiredConfirmations: 1, createdBy: 'test' },
      })).id
      const bound = await createBoundTrade(prisma, { amount: '0.01000000', rail: 'MULTISIG_TAPROOT', feePolicyVersionId: zeroFeePolicyId, policy: { ...terms.gen2ArbitrationPolicy(set.digest) } })
      await bound.commit()
      const { trade, seller } = bound

      const first = await escrowService.createEscrow({ tradeId: trade.id, type: 'MULTISIG_TAPROOT' as any, lockedAmount: '0.01', asset: 'BTC' as any }, seller.id)
      expect(first.feePolicyVersionId).toBe(zeroFeePolicyId)

      // This isolated service-level test never registers the real event
      // handlers (common/events/handlers.ts) that, in production, react to
      // settlement.escrow.created and write Trade.escrowId back — so
      // createEscrow()'s own early `if (trade.escrowId)` guard cannot fire
      // here (trade.escrowId is still null from this test's own point of
      // view). What this test actually proves is the guarantee one layer
      // deeper: Escrow.tradeId's own DB-level @unique constraint rejects a
      // second escrow row for the same trade regardless — the real
      // application-level guard is exercised end-to-end by
      // tests/fullTradeLifecycle.test.ts, which does wire the real handlers.
      await expect(
        escrowService.createEscrow({ tradeId: trade.id, type: 'MULTISIG_TAPROOT' as any, lockedAmount: '0.01', asset: 'BTC' as any }, seller.id)
      ).rejects.toThrow(/Trade already has an escrow|Unique constraint failed.*tradeId/)

      const rows = await prisma.escrow.findMany({ where: { tradeId: trade.id } })
      expect(rows).toHaveLength(1) // exactly one snapshot, ever, for this trade
    } finally {
      Object.assign(config.features, { gen2TaprootEscrow: saved.gen2, multisigReleaseReorgSweeper: saved.sweeper })
      Object.assign(config.multisig, { network: saved.network })
      Object.assign(config.settlement, { trustedArbitrators: saved.operators })
    }
  })

  it('Test 5b: a Gen-1 (MULTISIG) escrow is no longer created on a policy-committed trade: 409 GEN1_CREATION_CLOSED, no row, no snapshot', async () => {
    requirePostgres('Test 5b')
    config.settlement.protocolFeeCollectionAddress = COLLECTIBLE_ADDRESS
    const multisigPolicy = await createPublishedPolicy('MULTISIG')
    const { trade, buyer } = await createFixtureTrade(`t5b-${Date.now()}`, undefined, true, multisigPolicy.id)

    await expect(
      escrowService.createEscrow({ tradeId: trade.id, type: 'MULTISIG', lockedAmount: '0.01', asset: 'BTC' as any }, buyer.id)
    ).rejects.toMatchObject({ statusCode: 409, code: 'GEN1_CREATION_CLOSED' })
    expect(await prisma.escrow.findMany({ where: { tradeId: trade.id } })).toHaveLength(0)
  })

  // Test 6 (Fase 4.1 §4 — "published policy substitution cannot happen"):
  // publishing a NEW policy for the same rail after an escrow was already
  // snapshotted must never change that escrow's own frozen reference.
  it('Test 6: publishing a later policy for the same rail does not retroactively change an already-snapshotted escrow', async () => {
    requirePostgres('Test 6')
    config.settlement.protocolFeeCollectionAddress = COLLECTIBLE_ADDRESS
    const railScope = `FASE41_SUBSTITUTION_${Date.now()}`
    const policyA = await createPublishedPolicy(railScope, { protocolFeeRate: '0.004' })
    const suffix = `t6-${Date.now()}`
    const { trade, buyer } = await createFixtureTrade(suffix)

    // createEscrow() only ever resolves a type it recognizes (MULTISIG/
    // LIGHTNING_HODL/WDK_USDT_EVM/MOCK) — this fixture rail is exercised
    // directly against computeSnapshotFields() via the repository/service
    // pair rather than createEscrow()'s own type->rail mapping, mirroring
    // how tests/integration/feeObligationSettlementLifecycle.test.ts's own
    // FIXTURE_RAIL_FASE3 fixtures already do.
    const { escrowFeeSnapshotService } = require('../../src/modules/open-settlement/escrow-fee-snapshot.service')
    const escrow = await prisma.escrow.create({ data: { tradeId: trade.id, type: 'MOCK', asset: 'BTC', lockedAmount: '0.01', status: 'CREATED' } })
    await escrowFeeSnapshotService.snapshotEscrowFeePolicy(escrow.id, railScope, '0.01')

    await createPublishedPolicy(railScope, { protocolFeeRate: '0.008', label: `${railScope}-v2` })

    const unchanged = await prisma.escrow.findUniqueOrThrow({ where: { id: escrow.id } })
    expect(unchanged.feePolicyVersionId).toBe(policyA.id)
    expect(unchanged.snapshotProtocolFeeRate?.toString()).toBe('0.004')
  })

  // Test 7 (Fase 4.1 §4 — "policy retirement after snapshot does not
  // affect escrow"): retiring the referenced policy must never touch the
  // already-snapshotted escrow.
  // E25 (CTO 433), inverted: the escrow freezes the fee policy the trade COMMITTED to, never one published afterwards.
  // These three store the Gen-1 escrow through insertGen1Escrow: the committed-policy and ceiling refusals are the shared
  // escrowFeeSnapshotService.computeCommittedSnapshotFields() that createEscrow() calls too.
  it('E25: a policy published between the commitment and escrow creation is not the one frozen; the committed policy is', async () => {
    requirePostgres('E25 window')
    config.settlement.protocolFeeCollectionAddress = COLLECTIBLE_ADDRESS
    const policyAtCommit = await createPublishedPolicy('MULTISIG', { protocolFeeRate: '0.004' })
    const { trade, buyer } = await createFixtureTrade(`e25w-${Date.now()}`, undefined, true, policyAtCommit.id)

    const rotated = await createPublishedPolicy('MULTISIG', { protocolFeeRate: '0.008', label: `e25w-rotated-${Date.now()}` })
    const escrow = await insertGen1Escrow(prisma, { tradeId: trade.id, lockedAmount: '0.01' })

    expect((await prisma.feePolicyVersion.findUniqueOrThrow({ where: { id: policyAtCommit.id } })).status).toBe('RETIRED') // the rotation retired it
    expect(escrow.feePolicyVersionId).toBe(policyAtCommit.id) // committed, though retired since
    expect(escrow.feePolicyVersionId).not.toBe(rotated.id)
    expect(escrow.snapshotProtocolFeeRate?.toString()).toBe('0.004')
  })

  it('a trade committed to another rail\'s fee policy, while this rail has a live one, is refused (409 FEE_POLICY_NOT_COMMITTED) and writes nothing', async () => {
    requirePostgres('fee policy not committed')
    await createPublishedPolicy('MULTISIG')
    const { trade, buyer } = await createFixtureTrade(`nc-${Date.now()}`) // commits to the fixture's own rail-scoped policy
    await expect(insertGen1Escrow(prisma, { tradeId: trade.id, lockedAmount: '0.01' }))
      .rejects.toMatchObject({ statusCode: 409, code: 'FEE_POLICY_NOT_COMMITTED' })
    expect(await prisma.escrow.count({ where: { tradeId: trade.id } })).toBe(0)
  })

  // CTO 38 R1: a node's ceiling only restricts. Below the committed rate the escrow is REFUSED; the committed rate is never changed.
  it('a node ceiling below the committed rate refuses the escrow (409 FEE_RATE_ABOVE_CEILING); at or above it the committed rate is charged unchanged', async () => {
    requirePostgres('node ceiling')
    const original = config.settlement.maxProtocolFeeRate
    try {
      const policy = await createPublishedPolicy('MULTISIG', { protocolFeeRate: '0.004' })
      const refused = await createFixtureTrade(`ceil-low-${Date.now()}`, undefined, true, policy.id)
      config.settlement.maxProtocolFeeRate = '0.003'
      await expect(insertGen1Escrow(prisma, { tradeId: refused.trade.id, lockedAmount: '0.01' }))
        .rejects.toMatchObject({ statusCode: 409, code: 'FEE_RATE_ABOVE_CEILING' })
      expect(await prisma.escrow.count({ where: { tradeId: refused.trade.id } })).toBe(0)

      const charged = await createFixtureTrade(`ceil-ok-${Date.now()}`, undefined, true, policy.id)
      config.settlement.maxProtocolFeeRate = '0.0045' // tighter than the protocol ceiling, still above the committed rate
      const escrow = await insertGen1Escrow(prisma, { tradeId: charged.trade.id, lockedAmount: '0.01' })
      expect(escrow.snapshotProtocolFeeRate?.toString()).toBe('0.004') // never lowered to the ceiling
    } finally {
      config.settlement.maxProtocolFeeRate = original
    }
  })

  it('a trade cannot commit to a fee policy that is not in force (a DRAFT, or one RETIRED)', async () => {
    requirePostgres('pair fee policy status')
    const base = { payerModel: 'SELLER_PAYS' as const, economicBasis: 'SELLER_DELIVERED_VALUE' as const, protocolFeeRate: '0.004', requiredConfirmations: 2, createdBy: 'test' }
    const draft = await prisma.feePolicyVersion.create({ data: { ...base, label: `st-draft-${Date.now()}`, railScope: `ST-DRAFT-${Date.now()}`, status: 'DRAFT' } })
    const retiredRail = `ST-RETIRED-${Date.now()}`
    const live = await createPublishedPolicy(retiredRail)
    await retireAnyLivePolicyForRail(retiredRail)
    for (const policy of [draft, live]) {
      const fx = await createCommitmentFixture(prisma, { feePolicyVersionId: policy.id })
      // The same code as an unknown policy, told apart by the field: this refusal is about the policy's status.
      await expect(fx.committedPair()).rejects.toMatchObject({ statusCode: 409, code: 'E25_FEE_POLICY_DIGEST_MISMATCH', details: { field: 'feePolicyVersionId.status' } })
    }
  })

  it('Test 7: retiring the referenced policy after snapshotting leaves the escrow\'s own snapshot untouched', async () => {
    requirePostgres('Test 7')
    config.settlement.protocolFeeCollectionAddress = COLLECTIBLE_ADDRESS
    const { feePolicyService } = require('../../src/modules/open-settlement/fee-policy.service')
    const railScope = `FASE41_RETIREMENT_${Date.now()}`
    const policy = await createPublishedPolicy(railScope)
    const suffix = `t7-${Date.now()}`
    const { trade } = await createFixtureTrade(suffix)
    const { escrowFeeSnapshotService } = require('../../src/modules/open-settlement/escrow-fee-snapshot.service')
    const escrow = await prisma.escrow.create({ data: { tradeId: trade.id, type: 'MOCK', asset: 'BTC', lockedAmount: '0.01', status: 'CREATED' } })
    await escrowFeeSnapshotService.snapshotEscrowFeePolicy(escrow.id, railScope, '0.01')

    await feePolicyService.retire(policy.id)

    const unchanged = await prisma.escrow.findUniqueOrThrow({ where: { id: escrow.id } })
    expect(unchanged.feePolicyVersionId).toBe(policy.id)
    expect(unchanged.snapshotProtocolFeeRate?.toString()).toBe('0.004')
  })
})

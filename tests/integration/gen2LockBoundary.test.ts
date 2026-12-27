// tests/integration/gen2LockBoundary.test.ts
//
// The lock boundary of settlementWriteBoundaries.test.ts on a Gen-2 escrow: escrowService.lockFunds() is shared by both
// generations. Own file: the Gen-2 environment is read once, at import. Only the provider's chain answer is simulated.
import { Prisma, PrismaClient } from '@prisma/client'
import { randomBytes } from 'crypto'
import nacl from 'tweetnacl'
import { createPostgresIntegrationHarness } from './postgresTestHarness'
import { registerTestParticipantWithKey, closeTestRedis } from './identityTestHelpers'
import { commitTradePair, acceptedEnvelopeFor } from './helpers/committedPairFixture'
import { atTransitionWrite } from './helpers/heldTransition'
import { cancelledByAnEarlierVersion } from './helpers/priorVersionState'
import { sweepRound } from './helpers/sweepRound'

// No fee estimate is read here: the amount floor has its own tests.
jest.mock('../../src/modules/open-settlement/gen2-floor', () => ({ ...jest.requireActual('../../src/modules/open-settlement/gen2-floor'), assertGen2AmountViable: async () => undefined }))

const OPERATORS = ['gen2-lock-op-1', 'gen2-lock-op-2', 'gen2-lock-op-3']

describe('Gen-2 lock boundary (real PostgreSQL)', () => {
  jest.setTimeout(120_000)
  const pg = createPostgresIntegrationHarness()
  let prisma: PrismaClient
  let zeroFeePolicyId: string

  beforeAll(async () => {
    Object.assign(process.env, { MOCK_ESCROW: 'false', GEN2_TAPROOT_ESCROW: 'true', MULTISIG_RELEASE_REORG_SWEEPER: 'true', MULTISIG_NETWORK: 'regtest', TRUSTED_ARBITRATORS: OPERATORS.join(',') })
    process.env.MULTISIG_SEED = process.env.MULTISIG_SEED || 'gen2-lock-test-seed'
    await pg.probe()
    if (!pg.isAvailable()) return
    ;({ prisma } = require('../../src/common/database'))
    const { intentEngine } = require('../../src/core/intent-engine')
    const { OpenP2PTradeIntentHandler } = require('../../src/modules/open-p2p/intent-handler')
    intentEngine.registerHandler(OpenP2PTradeIntentHandler)
    for (const id of OPERATORS) {
      const publicKey = Buffer.from(nacl.sign.keyPair().publicKey).toString('hex')
      await prisma.user.upsert({ where: { id }, update: {}, create: { id, publicKey, displayName: 'Gen-2 Lock Test Operator' } })
    }
    const live = await prisma.feePolicyVersion.findFirst({ where: { railScope: 'MULTISIG_TAPROOT', status: 'PUBLISHED' } })
    zeroFeePolicyId = live?.id ?? (await prisma.feePolicyVersion.create({
      data: { label: 'gen2-zero', railScope: 'MULTISIG_TAPROOT', status: 'PUBLISHED', publishedAt: new Date(), protocolFeeRate: '0', payerModel: 'SELLER_PAYS', economicBasis: 'SELLER_DELIVERED_VALUE', requiredConfirmations: 1, createdBy: 'test' },
    })).id
  })
  afterEach(() => jest.restoreAllMocks())
  afterAll(async () => {
    if (!prisma) return
    await prisma.$disconnect()
    await closeTestRedis()
  })

  /** A CREATED Gen-2 escrow and the chain answer its lock gets, always the same confirmed output. */
  async function created() {
    const { escrowService } = require('../../src/modules/open-settlement/escrow.service')
    const { identityService } = require('../../src/modules/open-identity/identity.service')
    const { liquidityRouter } = require('../../src/modules/open-liquidity/liquidity.service')
    const { tradeService } = require('../../src/modules/open-p2p/trade.service')
    const { PROVIDERS } = require('../../src/modules/open-settlement/escrow-providers')
    const { escrowFundingEvidenceRepository } = require('../../src/modules/open-settlement/escrow-funding-evidence-repository')
    const gate = require('../../src/modules/open-settlement/gen2-gate')
    const terms = require('../../src/modules/open-p2p/commitment-terms')

    const seller = await registerTestParticipantWithKey(identityService, 'Seller')
    const buyer = await registerTestParticipantWithKey(identityService, 'Buyer')
    const offer = await liquidityRouter.createOffer({ userId: seller.id, asset: 'BTC', side: 'SELL', priceUsd: '60000', minAmount: '0.001', maxAmount: '0.001', paymentMethod: 'PIX' })
    const trade = await tradeService.createTrade({ offerId: offer.id, counterpartyId: buyer.id, amount: '0.001', acceptedEnvelopeId: await acceptedEnvelopeFor(prisma, seller, offer) })
    const set = await gate.currentGen2OperatorSet()
    await gate.recordGen2OperatorSet(set)
    await commitTradePair(prisma, trade.id, seller, buyer, { rail: 'MULTISIG_TAPROOT', feePolicyVersionId: zeroFeePolicyId, policy: { ...terms.gen2ArbitrationPolicy(set.digest) }, paymentWindowMinutes: 30 })
    const escrow = await escrowService.createEscrow({ tradeId: trade.id, type: 'MULTISIG_TAPROOT', lockedAmount: '0.001', asset: 'BTC' }, seller.id)
    await prisma.trade.update({ where: { id: trade.id }, data: { escrowId: escrow.id } }) // what the escrow.created handler writes; not registered here

    const txid = randomBytes(32).toString('hex')
    const address: string = escrow.multisigAddr ?? 'bcrt1q6rz28mcfaxtmd6v789l9rrlrusdprr9pz3cppk'
    const seen = { txId: txid, vout: 1, address, fundedAmount: 100_000, confirmedAtHeight: 100, tipHeightAtObservation: 100 }
    jest.spyOn(require('../../src/modules/open-settlement/gen2-escrow.service'), 'gen2LockFunds')
      .mockImplementation(async (e: any) => { if (e.id !== escrow.id) throw new Error('not this escrow'); return seen }) // the recovery pass reads through it
    const read = jest.spyOn(PROVIDERS.MULTISIG_TAPROOT, 'lockFunds').mockResolvedValue(seen)
    const lock = () => escrowService.lockFunds(escrow.id, seller.id)
    const recorded = async () => {
      const row = await prisma.escrow.findUniqueOrThrow({ where: { id: escrow.id } })
      return {
        status: row.status, deposit: row.txLockId,
        evidence: await prisma.escrowFundingEvidence.count({ where: { escrowId: escrow.id } }),
        transitions: await prisma.escrowEvent.count({ where: { escrowId: escrow.id, toStatus: 'FUNDS_LOCKED' } }),
      }
    }
    /** The deposit write alone, as an interrupted lock left it: an hour ago, with its own deadline. */
    const depositOnly = async (txLockId: string) => {
      const lockedAt = new Date(Date.now() - 3_600_000)
      const expiresAt = new Date(lockedAt.getTime() + escrow.timelockHours * 3_600_000)
      await require('../../src/modules/open-settlement/escrow-repository').escrowRepository
        .updateLockResult(escrow.id, { txLockId, txLockVout: 1, multisigAddr: address, lockedAt, expiresAt, fundedAmount: new Prisma.Decimal('0.001') })
      return expiresAt
    }
    return { escrow, trade, buyer, escrowService, txid, read, evidence: escrowFundingEvidenceRepository, lock, recorded, depositOnly }
  }
  /** Runs the lock until the named write or read, which then never returns: the process stops there. */
  async function stopAt(spy: jest.SpyInstance, lock: () => Promise<unknown>) {
    let reached!: () => void
    const stopped = new Promise<void>((r) => { reached = r })
    spy.mockImplementationOnce(() => { reached(); return new Promise(() => undefined) })
    await Promise.race([stopped, lock().then(() => { throw new Error('the lock never reached the stop') })])
  }

  it("a Gen-2 deposit already sent is recorded while funding is closed, and no new escrow is", async () => {
    pg.requirePostgres('gen2 closed funding')
    const e = await created()
    const { config } = require('../../src/config')
    config.features.fundingOpen = false
    try {
      await expect(e.escrowService.createEscrow({ tradeId: e.trade.id, type: 'MULTISIG_TAPROOT', lockedAmount: '0.001', asset: 'BTC' }, e.trade.sellerId)).rejects.toMatchObject({ code: 'FUNDING_CLOSED' })
      await e.lock()
    } finally {
      config.features.fundingOpen = true
    }
    expect(await e.recorded()).toEqual({ status: 'FUNDS_LOCKED', deposit: e.txid, evidence: 1, transitions: 1 })
    expect((await prisma.escrow.findUniqueOrThrow({ where: { id: e.escrow.id } })).txLockVout).toBe(1)
  })

  it("a Gen-2 lock that stops while it reads the chain leaves the escrow as it was", async () => {
    pg.requirePostgres('gen2 lock read')
    const e = await created()
    await stopAt(e.read, e.lock)
    expect(await e.recorded()).toEqual({ status: 'CREATED', deposit: null, evidence: 0, transitions: 0 })
  })

  it("a Gen-2 lock that stops between its writes leaves the deposit, its evidence and its transition all recorded or none", async () => {
    pg.requirePostgres('gen2 lock boundary')
    const e = await created()
    await stopAt(jest.spyOn(e.evidence, 'record'), e.lock)
    const after = await e.recorded()
    const bound = after.deposit !== null
    expect(after).toEqual({ status: bound ? 'FUNDS_LOCKED' : 'CREATED', deposit: after.deposit, evidence: bound ? 1 : 0, transitions: bound ? 1 : 0 })
  })

  it("a Gen-2 lock that stops at its transition write leaves nothing recorded", async () => {
    pg.requirePostgres('gen2 lock transition')
    const e = await created()
    expect(await atTransitionWrite(prisma, e.lock, e.recorded)).toEqual({ status: 'CREATED', deposit: null, evidence: 0, transitions: 0 })
  })

  it("a Gen-2 trade whose deposit is recorded cannot be cancelled; one an earlier version cancelled takes no payment mark, and its buyer can still open a dispute", async () => {
    pg.requirePostgres('gen2 cancelled after lock')
    const e = await created()
    await e.lock()
    for (const role of ['BUYER', 'SELLER'] as const) {
      await prisma.gen2DestinationAuthorization.create({ data: { escrowId: e.escrow.id, role, fundingTxid: e.txid, fundingVout: 1, address: 'bcrt1q6rz28mcfaxtmd6v789l9rrlrusdprr9pz3cppk', signature: 'cd'.repeat(64) } })
    }
    const { tradeService } = require('../../src/modules/open-p2p/trade.service')
    await expect(tradeService.updateStatus(e.trade.id, 'CANCELLED', e.buyer.id)).rejects.toThrow(/can no longer be cancelled this way/)
    await cancelledByAnEarlierVersion(prisma, e.trade.id)
    await expect(e.escrowService.markPaymentSent(e.escrow.id, e.buyer.id)).rejects.toMatchObject({ code: 'TRADE_CANCELLED', message: expect.stringMatching(/dispute/i) })
    expect((await e.recorded()).status).toBe('FUNDS_LOCKED')
    await require('../../src/modules/open-settlement/dispute.service').getDisputeService().raiseDispute(e.trade.id, e.buyer.id, 'paid before the cancellation')
    expect((await e.recorded()).status).toBe('DISPUTED')
  })

  it("the ruling key's account counts once it is registered in lowercase: roles, open-escrow list and dispute", async () => {
    pg.requirePostgres('gen2 ruling key letter case')
    const e = await created()
    const { assertPairRolesClear } = require('../../src/modules/open-settlement/role-conflict')
    const { findEscrowsWithRoleFindings } = require('../../src/modules/open-settlement/role-check')
    const disputes = require('../../src/modules/open-settlement/dispute.service').getDisputeService()
    const pairId = (await prisma.escrow.findUniqueOrThrow({ where: { id: e.escrow.id } })).commitmentPairId!
    const { arbiterRef } = (await prisma.commitmentPair.findUniqueOrThrow({ where: { id: pairId } })).arbitration as { arbiterRef: string }
    const capitals = arbiterRef.toUpperCase()
    expect(capitals).not.toBe(arbiterRef)
    await e.lock()
    const holder = await prisma.user.update({ where: { publicKey: arbiterRef }, data: { publicKey: capitals } })
    let lowercase = false
    const toLowercase = async () => { if (!lowercase) await prisma.user.update({ where: { id: holder.id }, data: { publicKey: arbiterRef } }); lowercase = true }
    try {
      const dispute = await disputes.raiseDispute(e.trade.id, e.buyer.id, 'letter case')
      const answers = async () => {
        await disputes.recoverUnassignedDisputes(-60_000) // no wait for the opening to finish
        return {
          roles: await assertPairRolesClear(pairId, e.trade).then(() => 'clear', (x: any) => x.code),
          listed: (await findEscrowsWithRoleFindings()).filter((r: any) => r.escrowId === e.escrow.id).flatMap((r: any) => r.findings),
          arbiterId: (await prisma.dispute.findUniqueOrThrow({ where: { id: dispute.id } })).arbiterId,
        }
      }
      expect(await answers()).toEqual({ roles: 'ROLE_CONFLICT', listed: ['DECIDER_WITHOUT_ACCOUNT'], arbiterId: null })
      await toLowercase()
      expect(await answers()).toEqual({ roles: 'clear', listed: [], arbiterId: holder.id })
    } finally {
      await toLowercase()
    }
  })

  it("a disputed Gen-2 escrow that never recorded its deposit gets it with its evidence, and stays disputed", async () => {
    pg.requirePostgres('gen2 late deposit')
    const e = await created()
    await require('../../src/modules/open-settlement/escrow-lifecycle').claimEscrowTransition(e.escrow.id, 'CREATED', 'FUNDS_LOCKED') // a lock that stopped right after its claim
    await require('../../src/modules/open-settlement/dispute.service').getDisputeService().raiseDispute(e.trade.id, e.buyer.id, 'late deposit')
    expect(await e.recorded()).toEqual({ status: 'DISPUTED', deposit: null, evidence: 0, transitions: 0 })
    jest.spyOn(global, 'fetch').mockRejectedValue(new Error('no explorer in this file')) // escrows other files left
    await sweepRound(prisma, async () => (await e.recorded()).deposit !== null)
    expect(await e.recorded()).toEqual({ status: 'DISPUTED', deposit: e.txid, evidence: 1, transitions: 0 })
  })

  it("a Gen-2 lock whose evidence write fails can be asked again and is then recorded once", async () => {
    pg.requirePostgres('gen2 lock retry')
    const e = await created()
    jest.spyOn(e.evidence, 'record').mockRejectedValueOnce(new Error('connection lost'))
    await expect(e.lock()).rejects.toThrow()
    expect((await e.recorded()).status).toBe('CREATED')
    await e.lock()
    expect(await e.recorded()).toEqual({ status: 'FUNDS_LOCKED', deposit: e.txid, evidence: 1, transitions: 1 })
  })

  it("a deposit already recorded on a CREATED Gen-2 escrow is completed with the deadline it has", async () => {
    pg.requirePostgres('gen2 kept deadline')
    const e = await created()
    const expiresAt = await e.depositOnly(e.txid)
    await e.lock()
    expect(await e.recorded()).toEqual({ status: 'FUNDS_LOCKED', deposit: e.txid, evidence: 1, transitions: 1 })
    expect((await prisma.escrow.findUniqueOrThrow({ where: { id: e.escrow.id } })).expiresAt).toEqual(expiresAt)
  })

  it("a recorded deposit with an authorized payout address is never replaced by another output", async () => {
    pg.requirePostgres('gen2 kept outpoint')
    const e = await created()
    const first = randomBytes(32).toString('hex')
    await e.depositOnly(first)
    await prisma.gen2DestinationAuthorization.create({ data: { escrowId: e.escrow.id, role: 'SELLER', fundingTxid: first, fundingVout: 1, address: 'bcrt1q6rz28mcfaxtmd6v789l9rrlrusdprr9pz3cppk', signature: 'cd'.repeat(64) } })
    await expect(e.lock()).rejects.toMatchObject({ code: 'FUNDING_OUTPOINT_CHANGED' })
    expect(await e.recorded()).toEqual({ status: 'CREATED', deposit: first, evidence: 0, transitions: 0 })
  })
})

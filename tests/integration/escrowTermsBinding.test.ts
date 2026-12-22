// An escrow's terms are its trade's and its committed pair's (ESCROW_TERMS_MISMATCH), against real PostgreSQL:
// one satoshi more than the admitted trade is refused, and nothing is written (no escrow row, no escrow event).
// New Gen-1 (MULTISIG) creation is closed by code, so the binding is proven on the open rail, MULTISIG_TAPROOT;
// the rail check under the pair lock is proven by an explicit MULTISIG_TAPROOT against a MULTISIG pair.
process.env.MOCK_ESCROW = 'false'
process.env.MULTISIG_SEED = process.env.MULTISIG_SEED || 'escrow-terms-binding-test-seed'
const OPERATORS = ['terms-int-op-1', 'terms-int-op-2', 'terms-int-op-3']
Object.assign(process.env, { GEN2_TAPROOT_ESCROW: 'true', MULTISIG_RELEASE_REORG_SWEEPER: 'true', MULTISIG_NETWORK: 'regtest', TRUSTED_ARBITRATORS: OPERATORS.join(',') })

import { PrismaClient, Prisma } from '@prisma/client'
import nacl from 'tweetnacl'
import { createPostgresIntegrationHarness } from './postgresTestHarness'
import { registerTestParticipantWithKey, closeTestRedis } from './identityTestHelpers'
import { createBoundTrade, commitTradePair, acceptedEnvelopeFor } from './helpers/committedPairFixture'

// No explorer in this lane: the amount floor (tested in gen2Floor.test.ts and on regtest) passes every amount here.
jest.mock('../../src/modules/open-settlement/gen2-floor', () => ({ ...jest.requireActual('../../src/modules/open-settlement/gen2-floor'), assertGen2AmountViable: async () => undefined }))

describe('createEscrow(): escrow terms bound to the trade and its committed pair (real PostgreSQL)', () => {
  jest.setTimeout(120_000)

  const pg = createPostgresIntegrationHarness()
  let dbAvailable = false
  let prisma: PrismaClient
  let escrowService: typeof import('../../src/modules/open-settlement/escrow.service').escrowService
  let identityService: any, liquidityRouter: any, tradeService: any, gate: any, terms: any
  let zeroFeePolicyId: string

  beforeAll(async () => {
    await pg.probe()
    dbAvailable = pg.isAvailable()
    if (!dbAvailable) return
    ;({ prisma } = require('../../src/common/database'))
    ;({ escrowService } = require('../../src/modules/open-settlement/escrow.service'))
    ;({ identityService } = require('../../src/modules/open-identity/identity.service'))
    ;({ liquidityRouter } = require('../../src/modules/open-liquidity/liquidity.service'))
    ;({ tradeService } = require('../../src/modules/open-p2p/trade.service'))
    gate = require('../../src/modules/open-settlement/gen2-gate')
    terms = require('../../src/modules/open-p2p/commitment-terms')
    const { intentEngine } = require('../../src/core/intent-engine'); const { OpenP2PTradeIntentHandler } = require('../../src/modules/open-p2p/intent-handler')
    intentEngine.registerHandler(OpenP2PTradeIntentHandler)
    for (const id of OPERATORS) {
      const publicKey = Buffer.from(nacl.sign.keyPair().publicKey).toString('hex')
      await prisma.user.upsert({ where: { id }, update: {}, create: { id, publicKey, displayName: 'Terms Test Operator' } })
    }
    const live = await prisma.feePolicyVersion.findFirst({ where: { railScope: 'MULTISIG_TAPROOT', status: 'PUBLISHED' } })
    zeroFeePolicyId = live?.id ?? (await prisma.feePolicyVersion.create({
      data: { label: 'gen2-zero', railScope: 'MULTISIG_TAPROOT', status: 'PUBLISHED', publishedAt: new Date(), protocolFeeRate: '0', payerModel: 'SELLER_PAYS', economicBasis: 'SELLER_DELIVERED_VALUE', requiredConfirmations: 1, createdBy: 'test' },
    })).id
  })

  afterAll(async () => {
    if (dbAvailable) await prisma.$disconnect()
    await closeTestRedis()
  })

  const writes = async (tradeId: string) => ({
    escrows: await prisma.escrow.count({ where: { tradeId } }),
    events: await prisma.escrowEvent.count({ where: { escrow: { tradeId } } }),
  })

  // A trade admitted at 0.001 BTC with its COMMITTED Gen-2 pair (the same set-up as gen2EscrowRecords.test.ts).
  async function gen2Trade() {
    const seller = await registerTestParticipantWithKey(identityService, 'Seller')
    const buyer = await registerTestParticipantWithKey(identityService, 'Buyer')
    const offer = await liquidityRouter.createOffer({ userId: seller.id, asset: 'BTC', side: 'SELL', priceUsd: '60000', minAmount: '0.001', maxAmount: '0.001', paymentMethod: 'PIX' })
    const trade = await tradeService.createTrade({ offerId: offer.id, counterpartyId: buyer.id, amount: '0.001', acceptedEnvelopeId: await acceptedEnvelopeFor(prisma, seller, offer) })
    const set = await gate.currentGen2OperatorSet()
    await gate.recordGen2OperatorSet(set)
    const pairId = await commitTradePair(prisma, trade.id, seller, buyer, { rail: 'MULTISIG_TAPROOT', feePolicyVersionId: zeroFeePolicyId, policy: { ...terms.gen2ArbitrationPolicy(set.digest) } })
    return { trade, seller, buyer, pairId }
  }

  it('one satoshi more than the admitted trade is refused with 409 ESCROW_TERMS_MISMATCH and writes nothing', async () => {
    pg.requirePostgres('escrow terms +1 sat')
    const { trade, seller } = await gen2Trade()
    const before = await writes(trade.id)

    await expect(
      escrowService.createEscrow({ tradeId: trade.id, type: 'MULTISIG_TAPROOT' as any, lockedAmount: '0.00100001', asset: 'BTC' as any }, seller.id)
    ).rejects.toMatchObject({ statusCode: 409, code: 'ESCROW_TERMS_MISMATCH' })

    expect(await writes(trade.id)).toEqual(before)
    expect(before.escrows).toBe(0)
  })

  it('the exact admitted amount, written with a different scale, creates the escrow bound to the committed pair', async () => {
    pg.requirePostgres('escrow terms exact')
    const { trade, seller, pairId } = await gen2Trade()

    const escrow = await escrowService.createEscrow({ tradeId: trade.id, type: 'MULTISIG_TAPROOT' as any, lockedAmount: '0.00100000', asset: 'BTC' as any }, seller.id)

    const row = await prisma.escrow.findUniqueOrThrow({ where: { id: escrow.id } })
    expect(row.commitmentPairId).toBe(pairId)
    expect(row.type).toBe('MULTISIG_TAPROOT')
    expect(new Prisma.Decimal(row.lockedAmount).equals(new Prisma.Decimal('0.001'))).toBe(true)
  })

  it('under the pair lock the committed rail binds the type: an explicit MULTISIG_TAPROOT on a MULTISIG pair is refused and writes nothing', async () => {
    pg.requirePostgres('escrow terms rail')
    const bound = await createBoundTrade(prisma, { amount: '0.00100000' }) // committed on MULTISIG
    await bound.commit()
    const before = await writes(bound.trade.id)

    await expect(
      escrowService.createEscrow({ tradeId: bound.trade.id, type: 'MULTISIG_TAPROOT' as any, lockedAmount: '0.001', asset: 'BTC' as any }, bound.buyer.id)
    ).rejects.toMatchObject({ statusCode: 409, code: 'ESCROW_TERMS_MISMATCH', message: expect.stringMatching(/committed rail/) })

    expect(await writes(bound.trade.id)).toEqual(before)
  })

  it('a Gen-1 (MULTISIG) escrow is no longer created: 409 GEN1_CREATION_CLOSED, nothing written, never swapped for MULTISIG_TAPROOT', async () => {
    pg.requirePostgres('escrow gen-1 closed')
    const bound = await createBoundTrade(prisma, { amount: '0.00100000' })
    await bound.commit()
    const before = await writes(bound.trade.id)

    for (const type of ['MULTISIG', undefined]) {
      await expect(
        escrowService.createEscrow({ tradeId: bound.trade.id, ...(type ? { type: type as any } : {}), lockedAmount: '0.001', asset: 'BTC' as any }, bound.buyer.id)
      ).rejects.toMatchObject({ statusCode: 409, code: 'GEN1_CREATION_CLOSED' })
    }

    expect(await writes(bound.trade.id)).toEqual(before)
    expect(before.escrows).toBe(0)
  })
})

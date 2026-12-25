// Prazos v6 §1.2-1.7 on real PostgreSQL: the payment window both parties signed in V3 terms, derived from the two
// payout-address authorizations of the bound deposit and the database clock, and the guard on the seller's cooperative
// refund signature (GEN2_PAYMENT_WINDOW_OPEN) read under the escrow's lock. Boundary cases 4.1-1, 3 to 9, 10 (window
// part), 11, 12 and 13. The guard is the same function the spend service calls under the same lock
// (assertSpendSignaturesRecordable); the PSBT signing around it is covered by tests/gen2SpendService.test.ts.
import { PrismaClient } from '@prisma/client'
import { randomBytes } from 'crypto'
import nacl from 'tweetnacl'
import { createPostgresIntegrationHarness } from './postgresTestHarness'
import { registerTestParticipantWithKey, closeTestRedis } from './identityTestHelpers'
import { commitTradePair, acceptedEnvelopeFor } from './helpers/committedPairFixture'

jest.mock('../../src/modules/open-settlement/gen2-floor', () => ({ ...jest.requireActual('../../src/modules/open-settlement/gen2-floor'), assertGen2AmountViable: async () => undefined }))

const OPERATORS = ['gen2-win-op-1', 'gen2-win-op-2', 'gen2-win-op-3']
const ADDR = 'bcrt1q6rz28mcfaxtmd6v789l9rrlrusdprr9pz3cppk'
const MIN = 60_000

describe("gen-2 payment window (real PostgreSQL)", () => {
  jest.setTimeout(600_000)
  const pg = createPostgresIntegrationHarness()
  let prisma: PrismaClient
  let escrowService: any, identityService: any, liquidityRouter: any, tradeService: any, gate: any, terms: any, spend: any, win: any, lock: any, disputes: any
  let zeroFeePolicyId: string

  beforeAll(async () => {
    Object.assign(process.env, { MOCK_ESCROW: 'false', GEN2_TAPROOT_ESCROW: 'true', MULTISIG_RELEASE_REORG_SWEEPER: 'true', MULTISIG_NETWORK: 'regtest', TRUSTED_ARBITRATORS: OPERATORS.join(',') })
    process.env.MULTISIG_SEED = process.env.MULTISIG_SEED || 'gen2-window-test-seed'
    await pg.probe()
    if (!pg.isAvailable()) return
    ;({ prisma } = require('../../src/common/database'))
    ;({ escrowService } = require('../../src/modules/open-settlement/escrow.service'))
    ;({ identityService } = require('../../src/modules/open-identity/identity.service'))
    ;({ liquidityRouter } = require('../../src/modules/open-liquidity/liquidity.service'))
    ;({ tradeService } = require('../../src/modules/open-p2p/trade.service'))
    gate = require('../../src/modules/open-settlement/gen2-gate')
    terms = require('../../src/modules/open-p2p/commitment-terms')
    spend = require('../../src/modules/open-settlement/gen2-spend.service')
    win = require('../../src/modules/open-settlement/gen2-window')
    lock = require('../../src/modules/open-settlement/escrow-lifecycle')
    disputes = require('../../src/modules/open-settlement/dispute.service')
    const { intentEngine } = require('../../src/core/intent-engine'); const { OpenP2PTradeIntentHandler } = require('../../src/modules/open-p2p/intent-handler')
    intentEngine.registerHandler(OpenP2PTradeIntentHandler)
    for (const id of OPERATORS) {
      const publicKey = Buffer.from(nacl.sign.keyPair().publicKey).toString('hex')
      await prisma.user.upsert({ where: { id }, update: {}, create: { id, publicKey, displayName: 'Gen-2 Window Test Operator' } })
    }
    const live = await prisma.feePolicyVersion.findFirst({ where: { railScope: 'MULTISIG_TAPROOT', status: 'PUBLISHED' } })
    zeroFeePolicyId = live?.id ?? (await prisma.feePolicyVersion.create({
      data: { label: 'gen2-zero', railScope: 'MULTISIG_TAPROOT', status: 'PUBLISHED', publishedAt: new Date(), protocolFeeRate: '0', payerModel: 'SELLER_PAYS', economicBasis: 'SELLER_DELIVERED_VALUE', requiredConfirmations: 1, createdBy: 'test' },
    })).id
  })
  afterAll(async () => {
    if (prisma) await prisma.$disconnect()
    await closeTestRedis()
  })

  const dbNow = async (): Promise<Date> => (await prisma.$queryRaw<Array<{ t: Date }>>`SELECT clock_timestamp() AS t`)[0].t

  /** A funded Gen-2 escrow on a committed V3 pair with `minutes` of window; no authorization yet. */
  async function funded(minutes = 30) {
    const seller = await registerTestParticipantWithKey(identityService, 'Seller')
    const buyer = await registerTestParticipantWithKey(identityService, 'Buyer')
    const offer = await liquidityRouter.createOffer({ userId: seller.id, asset: 'BTC', side: 'SELL', priceUsd: '60000', minAmount: '0.001', maxAmount: '0.001', paymentMethod: 'PIX' })
    const trade = await tradeService.createTrade({ offerId: offer.id, counterpartyId: buyer.id, amount: '0.001', acceptedEnvelopeId: await acceptedEnvelopeFor(prisma, seller, offer) })
    const set = await gate.currentGen2OperatorSet()
    await gate.recordGen2OperatorSet(set)
    await commitTradePair(prisma, trade.id, seller, buyer, { rail: 'MULTISIG_TAPROOT', feePolicyVersionId: zeroFeePolicyId, policy: { ...terms.gen2ArbitrationPolicy(set.digest) }, paymentWindowMinutes: minutes })
    const escrow = await escrowService.createEscrow({ tradeId: trade.id, type: 'MULTISIG_TAPROOT', lockedAmount: '0.001', asset: 'BTC' }, seller.id)
    await prisma.trade.update({ where: { id: trade.id }, data: { escrowId: escrow.id } })
    const txLockId = randomBytes(32).toString('hex')
    await prisma.escrow.update({ where: { id: escrow.id }, data: { status: 'FUNDS_LOCKED', txLockId, txLockVout: 1, fundedAmount: '0.001' } })
    await prisma.escrowFundingEvidence.create({ data: { escrowId: escrow.id, kind: 'OBSERVED_CONFIRMED', txid: txLockId, vout: 1 } }) // recorded by the lock in the same transaction
    const authorize = (role: string, createdAt?: Date, vout = 1) =>
      prisma.gen2DestinationAuthorization.create({ data: { escrowId: escrow.id, role, fundingTxid: txLockId, fundingVout: vout, address: ADDR, signature: 'cd'.repeat(64), ...(createdAt ? { createdAt } : {}) } })
    const refundPlanTxid = randomBytes(32).toString('hex')
    const plan = { kind: 'REFUND', path: 'BILATERAL', txid: refundPlanTxid }
    /** The seller's refund signature as the spend service records it: the same check, under the same lock, then the row. */
    const sellerSigns = () => lock.withEscrowFundingLock(escrow.id, async (tx: any) => {
      await spend.assertSpendSignaturesRecordable(tx, escrow.id, plan, ['SELLER'])
      await tx.gen2SpendSignature.create({ data: { escrowId: escrow.id, txid: refundPlanTxid, path: 'BILATERAL', role: 'SELLER', pubkey: randomBytes(32).toString('hex'), signature: randomBytes(64).toString('hex') } })
    })
    return { escrow, buyer, seller, txLockId, authorize, plan, sellerSigns, tradeId: trade.id as string }
  }
  /** Both authorizations placed so the window ends `endsInMs` from the database clock now. */
  async function windowEndingIn(e: Awaited<ReturnType<typeof funded>>, endsInMs: number, minutes = 30) {
    const start = new Date((await dbNow()).getTime() - minutes * MIN + endsInMs)
    await e.authorize('SELLER', new Date(start.getTime() - 1000))
    await e.authorize('BUYER', start)
    return start
  }
  const statusOf = async (id: string) => (await prisma.escrow.findUniqueOrThrow({ where: { id } })).status

  it("4.1-1: only the seller authorized (V3 terms): no window, the seller's refund signature is accepted as today", async () => {
    pg.requirePostgres('4.1-1')
    const e = await funded()
    await e.authorize('SELLER')
    expect(await win.gen2PaymentWindow(e.escrow.id)).toBeNull()
    await e.sellerSigns()
    expect(await prisma.gen2SpendSignature.count({ where: { escrowId: e.escrow.id, role: 'SELLER' } })).toBe(1)
  })

  it("4.1-3: the two authorizations in simultaneous transactions, 50 times: the window always exists and starts at the later createdAt", async () => {
    pg.requirePostgres('4.1-3')
    for (let i = 0; i < 50; i++) {
      const e = await funded()
      await Promise.all([e.authorize('BUYER'), e.authorize('SELLER')])
      const rows = await prisma.gen2DestinationAuthorization.findMany({ where: { escrowId: e.escrow.id } })
      const w = await win.gen2PaymentWindow(e.escrow.id)
      expect(w).not.toBeNull()
      expect(w.startsAt.getTime()).toBe(Math.max(...rows.map((r) => r.createdAt.getTime())))
      expect(w.endsAt.getTime() - w.startsAt.getTime()).toBe(30 * MIN)
    }
  })

  it("4.1-4: the last authorization and the seller's signature at the same time: accepted only when the window did not exist yet under the lock, otherwise refused; never accepted while it was open", async () => {
    pg.requirePostgres('4.1-4')
    for (let i = 0; i < 20; i++) {
      const e = await funded()
      await e.authorize('SELLER')
      const [, signed] = await Promise.allSettled([e.authorize('BUYER'), e.sellerSigns()])
      const sig = await prisma.gen2SpendSignature.findFirst({ where: { escrowId: e.escrow.id, role: 'SELLER' } })
      // Only two outcomes exist. Recorded: the lock's read did not see the buyer's authorization yet (no window: today's
      // behaviour; the buyer was not yet asked to pay, and canPay stays false with a refund signature recorded). Refused:
      // it did, and the window was open.
      if (signed.status === 'fulfilled') {
        expect(sig).not.toBeNull()
      } else {
        expect((signed.reason as any).code).toBe('GEN2_PAYMENT_WINDOW_OPEN')
        expect(sig).toBeNull()
      }
    }
  })

  it("4.1-5: the seller's signature 5 s before the end is refused (GEN2_PAYMENT_WINDOW_OPEN); at the end and 1 s after it is accepted", async () => {
    pg.requirePostgres('4.1-5')
    const before = await funded()
    await windowEndingIn(before, 5000)
    await expect(before.sellerSigns()).rejects.toMatchObject({ statusCode: 409, code: 'GEN2_PAYMENT_WINDOW_OPEN' })
    expect(await prisma.gen2SpendSignature.count({ where: { escrowId: before.escrow.id } })).toBe(0)
    for (const endsIn of [0, -1000]) {
      const e = await funded()
      await windowEndingIn(e, endsIn)
      await e.sellerSigns()
      expect(await prisma.gen2SpendSignature.count({ where: { escrowId: e.escrow.id, role: 'SELLER' } })).toBe(1)
    }
  })

  it("4.1-6: window open, the buyer signed the refund first: the seller's signature is accepted; the mark is then refused (GEN2_REFUND_SIGNED_BY_BUYER)", async () => {
    pg.requirePostgres('4.1-6')
    const { Psbt } = require('bitcoinjs-lib')
    const e = await funded()
    await windowEndingIn(e, 10 * MIN)
    const psbt = new Psbt(); psbt.addInput({ hash: e.txLockId, index: 1 })
    await prisma.gen2SpendPlan.create({ data: { escrowId: e.escrow.id, kind: 'REFUND', path: 'BILATERAL', payee: 'SELLER', address: ADDR, valueSats: 90_000n, feeSats: 10_000n, maxFeeRateSatPerVb: 5, txid: e.plan.txid, psbt: psbt.toBase64() } })
    await prisma.gen2SpendSignature.create({ data: { escrowId: e.escrow.id, txid: e.plan.txid, path: 'BILATERAL', role: 'BUYER', pubkey: randomBytes(32).toString('hex'), signature: randomBytes(64).toString('hex') } })
    await e.sellerSigns()
    await expect(escrowService.markPaymentSent(e.escrow.id, e.buyer.id)).rejects.toMatchObject({ statusCode: 409, code: 'GEN2_REFUND_SIGNED_BY_BUYER' })
  })

  it("4.1-7: a mark one hour after the end, without the buyer's refund signature, is accepted (no time guard on the mark)", async () => {
    pg.requirePostgres('4.1-7')
    const e = await funded()
    await windowEndingIn(e, -60 * MIN)
    await escrowService.markPaymentSent(e.escrow.id, e.buyer.id)
    expect(await statusOf(e.escrow.id)).toBe('PAYMENT_PENDING')
  })

  it("4.1-8: the seller signs after the end, then the buyer marks: the mark is accepted (only the buyer's signature blocks it)", async () => {
    pg.requirePostgres('4.1-8')
    const e = await funded()
    await windowEndingIn(e, -1000)
    await e.sellerSigns()
    await escrowService.markPaymentSent(e.escrow.id, e.buyer.id)
    expect(await statusOf(e.escrow.id)).toBe('PAYMENT_PENDING')
  })

  it("4.1-9: after the end, the mark and the seller's signature at the same time, 20 times: the escrow ends PAYMENT_PENDING; a signature after the mark is refused, never recorded", async () => {
    pg.requirePostgres('4.1-9')
    for (let i = 0; i < 20; i++) {
      const e = await funded()
      await windowEndingIn(e, -1000)
      const [mark, signed] = await Promise.allSettled([escrowService.markPaymentSent(e.escrow.id, e.buyer.id), e.sellerSigns()])
      expect(mark.status).toBe('fulfilled')
      expect(await statusOf(e.escrow.id)).toBe('PAYMENT_PENDING')
      if (signed.status === 'rejected') {
        expect((signed.reason as any).code).toBe('GEN2_REFUND_SIGNATURE_NOT_RECORDED')
        expect(await prisma.gen2SpendSignature.count({ where: { escrowId: e.escrow.id } })).toBe(0)
      }
    }
  })

  it("4.1-10 (window part) and 4.1-11: crossing the end changes no row in escrows, gen2_spend_* or disputes; a dispute opens before, at and long after the end", async () => {
    pg.requirePostgres('4.1-10/11')
    const e = await funded(15)
    await windowEndingIn(e, 3000, 15)
    const snapshot = async () => JSON.stringify([
      await prisma.escrow.findUniqueOrThrow({ where: { id: e.escrow.id } }),
      await prisma.gen2SpendPlan.findMany({ where: { escrowId: e.escrow.id } }), await prisma.gen2SpendSignature.findMany({ where: { escrowId: e.escrow.id } }),
      await prisma.gen2SpendBroadcast.findMany({ where: { escrowId: e.escrow.id } }), await prisma.dispute.findMany({ where: { tradeId: e.tradeId } }),
    ], (_k, v) => (typeof v === 'bigint' ? v.toString() : v))
    const atStart = await snapshot()
    expect((await win.gen2PaymentWindow(e.escrow.id)).open).toBe(true)
    await new Promise((r) => setTimeout(r, 3500))
    expect((await win.gen2PaymentWindow(e.escrow.id)).open).toBe(false)
    expect(await snapshot()).toBe(atStart)
    for (const endsIn of [10 * MIN, 0, -24 * 60 * MIN]) {
      const d = await funded()
      await windowEndingIn(d, endsIn)
      await disputes.getDisputeService().raiseDispute(d.tradeId, d.buyer.id, 'window boundary dispute')
      expect(await statusOf(d.escrow.id)).toBe('DISPUTED')
    }
  })

  it("4.1-12: an authorization for another output of the deposit transaction never starts a window; the window is only for the bound deposit", async () => {
    pg.requirePostgres('4.1-12')
    const e = await funded()
    await e.authorize('SELLER')
    await e.authorize('BUYER', undefined, 0) // another outpoint than the bound txLockId:1
    expect(await win.gen2PaymentWindow(e.escrow.id)).toBeNull()
    await expect(escrowService.markPaymentSent(e.escrow.id, e.buyer.id)).rejects.toMatchObject({ statusCode: 409 })
  })

  it("4.1-13: uncertain funding on the same deposit: the start does not move, the window is not open and the mark is refused; once certain again the original end applies", async () => {
    pg.requirePostgres('4.1-13')
    const e = await funded()
    const start = await windowEndingIn(e, 10 * MIN)
    await prisma.escrowFundingEvidence.create({ data: { escrowId: e.escrow.id, kind: 'REORGED_INVALIDATED', txid: e.txLockId, vout: 1 } })
    const uncertain = await win.gen2PaymentWindow(e.escrow.id)
    expect(uncertain.startsAt.getTime()).toBe(start.getTime())
    expect(uncertain.open).toBe(false)
    await expect(escrowService.markPaymentSent(e.escrow.id, e.buyer.id)).rejects.toMatchObject({ statusCode: 409 })
    await prisma.escrowFundingEvidence.create({ data: { escrowId: e.escrow.id, kind: 'RECONFIRMED', txid: e.txLockId, vout: 1 } })
    const certain = await win.gen2PaymentWindow(e.escrow.id)
    expect(certain.startsAt.getTime()).toBe(start.getTime())
    expect(certain.endsAt.getTime()).toBe(start.getTime() + 30 * MIN)
    expect(certain.open).toBe(true)
  })
})

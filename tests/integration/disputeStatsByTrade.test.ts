/**
 * The dispute statistics counted per trade (src/modules/open-reputation/dispute-stats.ts), against real PostgreSQL, next to the
 * frozen `disputeRate` (users.disputeCount / users.totalTrades), which must not change. Each case seeds trades, escrows and
 * escrow transitions straight into the tables, plus the counters exactly as the event handlers move them (disputeCount +1 per
 * dispute opening for both parties, totalTrades +1 per release or split), and reads both numbers through the real getScore()
 * and getOffer(). Cases 1-21 of the dispute-rate proposal (case 22 is the screen's, in sails-ui).
 */
import { randomBytes } from 'crypto'
import { createPostgresIntegrationHarness } from './postgresTestHarness'

type End = 'COMPLETED' | 'SPLIT' | 'REFUNDED' | 'OPEN_DISPUTE' | 'CANCELLED_BEFORE_DEPOSIT'

describe("dispute statistics per trade: disputedTrades / disputeBase / disputeRateByTrade, disputeRate unchanged (real PG)", () => {
  jest.setTimeout(120_000)
  const pg = createPostgresIntegrationHarness()
  let prisma: any
  let reputationService: any
  let liquidityRouter: any
  let disputeStatsFor: (ids: string[]) => Promise<Map<string, { disputedTrades: number; disputeBase: number; disputeRateByTrade: number }>>

  beforeAll(async () => {
    await pg.probe()
    if (!pg.isAvailable()) return
    ;({ prisma } = require('../../src/common/database'))
    ;({ reputationService } = require('../../src/modules/open-reputation/reputation.service'))
    ;({ liquidityRouter } = require('../../src/modules/open-liquidity/liquidity.service'))
    ;({ disputeStatsFor } = require('../../src/modules/open-reputation/dispute-stats'))
  })
  afterAll(async () => { if (prisma) await prisma.$disconnect() })

  const user = async () => (await prisma.user.create({ data: { publicKey: randomBytes(32).toString('hex') } })).id as string
  const offerOf = async (sellerId: string) => (await prisma.offer.create({ data: { userId: sellerId, asset: 'BTC', side: 'SELL', priceUsd: '60000', minAmount: '0.001', maxAmount: '0.001', paymentMethod: 'PIX' } })).id as string

  /**
   * One trade between `buyerId` and `sellerId` that ends as `end`, after `disputes` dispute openings (each one a FUNDS_LOCKED ->
   * DISPUTED transition). More than one opening is written straight into the tables, with a step back to FUNDS_LOCKED between them:
   * the current code never does that (a DISPUTED escrow only ends, one dispute per trade, and an appeal adds no transition). The
   * counters move as the handlers move them: disputeCount +1 per opening for both parties, totalTrades +1 on release or split.
   */
  async function trade(buyerId: string, sellerId: string, end: End, disputes = 0): Promise<string> {
    const tradeStatus = { COMPLETED: 'COMPLETED', SPLIT: 'COMPLETED', REFUNDED: 'CANCELLED', OPEN_DISPUTE: 'DISPUTED', CANCELLED_BEFORE_DEPOSIT: 'CANCELLED' }[end]
    const t = await prisma.trade.create({ data: { offerId: await offerOf(sellerId), buyerId, sellerId, asset: 'BTC', amount: '0.001', priceUsd: '60000', totalUsd: '60', status: tradeStatus } })
    const parties = buyerId === sellerId ? [buyerId] : [buyerId, sellerId]
    if (end === 'CANCELLED_BEFORE_DEPOSIT') return t.id
    const escrowStatus = { COMPLETED: 'COMPLETED', SPLIT: 'SPLIT', REFUNDED: 'REFUNDED', OPEN_DISPUTE: 'DISPUTED' }[end]
    const e = await prisma.escrow.create({ data: { tradeId: t.id, type: 'MOCK', status: escrowStatus, lockedAmount: '0.001', asset: 'BTC' } })
    const ev = (fromStatus: string, toStatus: string) => prisma.escrowEvent.create({ data: { escrowId: e.id, fromStatus, toStatus, triggeredBy: buyerId } })
    await ev('CREATED', 'FUNDS_LOCKED')
    for (let i = 0; i < disputes; i++) {
      if (i > 0) await ev('DISPUTED', 'FUNDS_LOCKED')
      await ev('FUNDS_LOCKED', 'DISPUTED')
      for (const p of parties) await prisma.user.update({ where: { id: p }, data: { disputeCount: { increment: 1 } } })
    }
    if (end !== 'OPEN_DISPUTE') await ev(disputes > 0 ? 'DISPUTED' : 'FUNDS_LOCKED', escrowStatus)
    if (end === 'COMPLETED' || end === 'SPLIT') for (const p of parties) await prisma.user.update({ where: { id: p }, data: { totalTrades: { increment: 1 } } })
    return t.id
  }

  /** What the real getScore() returns for the participant: the frozen field and the three new ones. */
  async function score(id: string) {
    const s = await reputationService.getScore(id)
    return { disputeRate: s.disputeRate, disputedTrades: s.disputedTrades, disputeBase: s.disputeBase, disputeRateByTrade: s.disputeRateByTrade }
  }
  /** The frozen formula, from the counters, independently of the service (case 18). */
  async function counterRate(id: string) {
    const u = await prisma.user.findUnique({ where: { id } })
    return u.totalTrades > 0 ? u.disputeCount / u.totalTrades : 0
  }
  const expectStats = async (id: string, disputedTrades: number, disputeBase: number, disputeRate: number) => {
    const s = await score(id)
    expect(s).toEqual({ disputeRate: await counterRate(id), disputedTrades, disputeBase, disputeRateByTrade: disputeBase > 0 ? disputedTrades / disputeBase : 0 })
    expect(s.disputeRate).toBeCloseTo(disputeRate, 10) // case 18: the frozen field, same value and meaning as before
    expect(s.disputeRateByTrade).toBeGreaterThanOrEqual(0)
    expect(s.disputeRateByTrade).toBeLessThanOrEqual(1)
    return s
  }
  const run = (name: string, fn: () => Promise<void>) => it(name, async () => { pg.requirePostgres(name); await fn() })

  run("1. no trades: 0 / 0, rate 0", async () => {
    await expectStats(await user(), 0, 0, 0)
  })

  run("2. 5 completed, no dispute: 0 / 5", async () => {
    const p = await user()
    for (let i = 0; i < 5; i++) await trade(await user(), p, 'COMPLETED')
    await expectStats(p, 0, 5, 0)
  })

  run("3. only a dispute, refunded, 0 completed: 1 / 1 = 100% (the frozen field says 0)", async () => {
    const p = await user()
    await trade(await user(), p, 'REFUNDED', 1)
    await expectStats(p, 1, 1, 0)
  })

  run("4. one dispute still open, 0 completed: 1 / 1", async () => {
    const p = await user()
    await trade(p, await user(), 'OPEN_DISPUTE', 1)
    await expectStats(p, 1, 1, 0)
  })

  run("5. 3 completed and 2 disputed refunds: 2 / 5 (frozen 2/3)", async () => {
    const p = await user()
    for (let i = 0; i < 3; i++) await trade(await user(), p, 'COMPLETED')
    for (let i = 0; i < 2; i++) await trade(await user(), p, 'REFUNDED', 1)
    await expectStats(p, 2, 5, 2 / 3)
  })

  run("6. 1 completed; 3 disputed: released, split, refunded: 3 / 4 (frozen 3/3)", async () => {
    const p = await user()
    await trade(await user(), p, 'COMPLETED')
    await trade(await user(), p, 'COMPLETED', 1)
    await trade(await user(), p, 'SPLIT', 1)
    await trade(await user(), p, 'REFUNDED', 1)
    await expectStats(p, 3, 4, 1)
  })

  run("7. 3 completed and 5 disputes of which k ended completed (the 167% case): 5 / (8 - k), never above 1", async () => {
    for (const k of [0, 1, 2, 3]) {
      const p = await user()
      for (let i = 0; i < 3 - k; i++) await trade(await user(), p, 'COMPLETED')
      for (let i = 0; i < k; i++) await trade(await user(), p, 'COMPLETED', 1)
      for (let i = 0; i < 5 - k; i++) await trade(await user(), p, 'REFUNDED', 1)
      await expectStats(p, 5, 3 + 5 - k, 5 / 3)
    }
  })

  run("8. a refund without dispute and a cancellation before the deposit are in neither number", async () => {
    const p = await user()
    await trade(await user(), p, 'REFUNDED')
    await trade(await user(), p, 'CANCELLED_BEFORE_DEPOSIT')
    await expectStats(p, 0, 0, 0)
    await trade(await user(), p, 'COMPLETED')
    await expectStats(p, 0, 1, 0)
  })

  run("9 / 21. rows the current code does not produce (two DISPUTED transitions on one trade, then completed): the counter says 2, the trade still counts once", async () => {
    const p = await user()
    await trade(await user(), p, 'COMPLETED', 2)
    const u = await prisma.user.findUnique({ where: { id: p } })
    expect({ disputeCount: u.disputeCount, totalTrades: u.totalTrades }).toEqual({ disputeCount: 2, totalTrades: 1 })
    const s = await expectStats(p, 1, 1, 2) // frozen field: 2 / 1 = 200%, unchanged
    expect(s.disputeRateByTrade).toBe(1) // mutant: the counter as numerator would give 2
  })

  run("10. both parties see the same trade in their own numbers", async () => {
    const [b, s] = [await user(), await user()]
    await trade(b, s, 'REFUNDED', 1)
    await trade(b, s, 'COMPLETED')
    await expectStats(b, 1, 2, 1)
    await expectStats(s, 1, 2, 1)
  })

  run("11. property: for generated mixes, 0 <= rate <= 1 and the batch equals one-by-one, getScore() and getOffer()", async () => {
    let seed = 7
    const rnd = (n: number) => (seed = (seed * 1103515245 + 12345) % 2147483648) % n
    const ends: End[] = ['COMPLETED', 'SPLIT', 'REFUNDED', 'OPEN_DISPUTE', 'CANCELLED_BEFORE_DEPOSIT']
    const ps = [await user(), await user(), await user()]
    for (let i = 0; i < 24; i++) {
      const a = ps[rnd(3)], b = rnd(4) === 0 ? a : ps[rnd(3)]
      const end = ends[rnd(5)]
      await trade(a, b, end, end === 'CANCELLED_BEFORE_DEPOSIT' ? 0 : end === 'OPEN_DISPUTE' ? 1 + rnd(2) : rnd(3))
    }
    const batch = await disputeStatsFor(ps)
    for (const p of ps) {
      const s = await score(p)
      expect(s.disputeRateByTrade).toBeGreaterThanOrEqual(0)
      expect(s.disputeRateByTrade).toBeLessThanOrEqual(1)
      expect(s.disputedTrades).toBeLessThanOrEqual(s.disputeBase)
      expect({ disputedTrades: s.disputedTrades, disputeBase: s.disputeBase, disputeRateByTrade: s.disputeRateByTrade }).toEqual(batch.get(p))
      expect(s.disputeRate).toBe(await counterRate(p))
    }
  })

  run("13 / 14 / 15. a dispute ending in release or split enters the base once; 2 clean + 1 disputed-released = 1 / 3, never 1 / 4", async () => {
    const r = await user()
    await trade(await user(), r, 'COMPLETED', 1)
    await expectStats(r, 1, 1, 1)
    const sp = await user()
    await trade(await user(), sp, 'SPLIT', 1)
    await expectStats(sp, 1, 1, 1)
    const m = await user()
    await trade(await user(), m, 'COMPLETED')
    await trade(await user(), m, 'COMPLETED')
    await trade(await user(), m, 'COMPLETED', 1)
    await expectStats(m, 1, 3, 1 / 3)
  })

  run("16 / 17. no completed trade but a dispute: the stats say 1 dispute (the frozen field says 0); no history at all: base 0", async () => {
    const d = await user()
    await trade(await user(), d, 'REFUNDED', 1)
    const s = await expectStats(d, 1, 1, 0)
    expect(s.disputeRate).toBe(0) // why the screen must read disputedTrades / disputeBase, not disputeRate with totalTrades
    const fresh = await user()
    expect(await score(fresh)).toEqual({ disputeRate: 0, disputedTrades: 0, disputeBase: 0, disputeRateByTrade: 0 })
  })

  run("19. two advertisers of the same page with a disputed, completed trade between them: the batch, one-by-one, getScore() and getOffer() agree for both", async () => {
    const [a, b] = [await user(), await user()]
    await trade(a, b, 'COMPLETED', 1)
    const offerA = await offerOf(a), offerB = await offerOf(b)
    const batch = await disputeStatsFor([a, b])
    for (const [p, offerId] of [[a, offerA], [b, offerB]]) {
      const want = { disputedTrades: 1, disputeBase: 1, disputeRateByTrade: 1 }
      expect(batch.get(p)).toEqual(want)
      expect((await disputeStatsFor([p])).get(p)).toEqual(want)
      expect(await score(p)).toEqual({ disputeRate: 1, ...want })
      const seller = (await liquidityRouter.getOffer(offerId)).seller
      expect({ disputeRate: seller.disputeRate, disputedTrades: seller.disputedTrades, disputeBase: seller.disputeBase, disputeRateByTrade: seller.disputeRateByTrade }).toEqual({ disputeRate: 1, ...want })
    }
  })

  run("20. a self-trade (buyer = seller; the service refuses it, trade.service.ts:158, but no database rule does): counted once, the same in the batch and in getScore()", async () => {
    const p = await user()
    await trade(p, p, 'COMPLETED', 1)
    const want = { disputedTrades: 1, disputeBase: 1, disputeRateByTrade: 1 }
    expect((await disputeStatsFor([p, await user()])).get(p)).toEqual(want)
    expect(await score(p)).toEqual({ disputeRate: 1, ...want })
  })

  run("a dispute over a deposit that followed the cancellation counts for no one; one over a deposit made before it does", async () => {
    const [b, s] = [await user(), await user()]
    const at = (minutes: number) => new Date(Date.UTC(2026, 0, 1, 0, minutes))
    const disputedRefund = async (cancelledAt: Date, lockedAt: Date) => {
      const tradeId = await trade(b, s, 'REFUNDED', 1)
      await prisma.trade.update({ where: { id: tradeId }, data: { cancelledAt } })
      await prisma.escrow.updateMany({ where: { tradeId }, data: { lockedAt } })
      return tradeId
    }
    const late = await disputedRefund(at(1), at(2))
    // The event handler skips the counter in this case, so the helper's two increments are taken back.
    for (const p of [b, s]) await prisma.user.update({ where: { id: p }, data: { disputeCount: { decrement: 1 } } })
    const { depositFollowedCancellation } = require('../../src/common/events/settlement-provenance')
    expect(await depositFollowedCancellation((await prisma.escrow.findFirst({ where: { tradeId: late } })).id)).toBe(true)
    for (const p of [b, s]) await expectStats(p, 0, 0, 0)
    await disputedRefund(at(2), at(1)) // the refund itself dates the cancellation after the deposit
    for (const p of [b, s]) await expectStats(p, 1, 1, 0)
  })

  run("public contract: getScore() and getOffer().seller keep every frozen field and add exactly the three new ones", async () => {
    const p = await user()
    const offerId = await offerOf(p)
    expect(Object.keys(await reputationService.getScore(p)).sort()).toEqual(
      ['cumulativeFeesObserved', 'disputeBase', 'disputeRate', 'disputeRateByTrade', 'disputedTrades', 'participantId', 'settlementScore', 'total', 'totalTrades', 'tradeScore', 'volumeScore'].sort())
    expect(Object.keys((await liquidityRouter.getOffer(offerId)).seller).sort()).toEqual(
      ['disputeBase', 'disputeRate', 'disputeRateByTrade', 'disputedTrades', 'displayName', 'id', 'peerId', 'publicKey', 'reputationScore', 'totalTrades', 'verified'].sort())
  })
})

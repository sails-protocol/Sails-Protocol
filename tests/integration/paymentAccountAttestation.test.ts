// tests/integration/paymentAccountAttestation.test.ts
//
// Who may sign a payment account (RFC-021 D5), against real PostgreSQL: the unit test pins the query, this file proves what the
// query accepts and refuses on real rows, and that of two signatures at once the first one stays.

import { PrismaClient } from '@prisma/client'
import { randomBytes } from 'crypto'
import { createPostgresIntegrationHarness } from './postgresTestHarness'
import { closeTestRedis } from './identityTestHelpers'

const DAY = 86_400_000

describe('Payment account attestation (real PostgreSQL)', () => {
  jest.setTimeout(60_000)

  const pg = createPostgresIntegrationHarness()
  let prisma: PrismaClient
  let liquidityRouter: typeof import('../../src/modules/open-liquidity/liquidity.service').liquidityRouter
  let tradeService: typeof import('../../src/modules/open-p2p/trade.service').tradeService
  let paymentAccountService: typeof import('../../src/modules/open-settlement/payment-account.service').paymentAccountService

  beforeAll(async () => {
    process.env.MOCK_ESCROW = 'true'
    await pg.probe()
    if (!pg.isAvailable()) return
    ;({ prisma } = require('../../src/common/database'))
    ;({ liquidityRouter } = require('../../src/modules/open-liquidity/liquidity.service'))
    ;({ tradeService } = require('../../src/modules/open-p2p/trade.service'))
    ;({ paymentAccountService } = require('../../src/modules/open-settlement/payment-account.service'))
    const { intentEngine } = require('../../src/core/intent-engine')
    const { OpenP2PTradeIntentHandler } = require('../../src/modules/open-p2p/intent-handler')
    intentEngine.registerHandler(OpenP2PTradeIntentHandler)
  })

  afterAll(async () => {
    if (!pg.isAvailable()) return
    await prisma.$disconnect()
    await closeTestRedis()
  })

  const user = async () => (await prisma.user.create({ data: { publicKey: randomBytes(32).toString('hex') } })).id
  const account = (ownerId: string) => paymentAccountService.getOrCreate(ownerId, randomBytes(32).toString('hex'), 'PIX')
  const sign = (accountHash: string, by: string) => paymentAccountService.signPaymentAccount(accountHash, by)

  async function finishedTrade(seller: string, buyer: string, o: { method?: 'PIX' | 'TED'; escrow?: 'COMPLETED' | 'SPLIT'; dispute?: boolean; completedAt?: Date } = {}) {
    const offer = await liquidityRouter.createOffer({ userId: seller, asset: 'BTC', side: 'SELL', priceUsd: '60000', minAmount: '0.001', maxAmount: '0.001', paymentMethod: o.method ?? 'PIX' })
    const trade = await tradeService.createTrade({ offerId: offer.id, counterpartyId: buyer, amount: '0.001' })
    const escrow = await prisma.escrow.create({ data: { tradeId: trade.id, type: 'MOCK', status: o.escrow ?? 'COMPLETED', lockedAmount: '0.001', asset: 'BTC' } })
    if (o.dispute) {
      await prisma.dispute.create({ data: { tradeId: trade.id, escrowId: escrow.id, openedBy: buyer, reason: 'test', status: 'RESOLVED', ruling: 'RELEASE', resolvedAt: new Date() } })
    }
    await prisma.trade.update({ where: { id: trade.id }, data: { escrowId: escrow.id, status: 'COMPLETED', completedAt: o.completedAt ?? new Date(Date.now() + 1000) } })
  }

  async function expectRefused(accountHash: string, by: string) {
    await expect(sign(accountHash, by)).rejects.toMatchObject({ statusCode: 403 })
    expect(await prisma.paymentAccount.findUnique({ where: { accountHash } })).toMatchObject({ signed: false, signedBy: null, signedAt: null })
  }

  it('after a release each party can sign the other one\'s account, and nobody else can', async () => {
    pg.requirePostgres('payment account attestation: release')
    const [seller, buyer, stranger] = [await user(), await user(), await user()]
    const [ofSeller, ofBuyer] = [await account(seller), await account(buyer)]
    await expectRefused(ofSeller.accountHash, buyer) // no trade yet
    await finishedTrade(seller, buyer)

    await expectRefused(ofSeller.accountHash, stranger)
    expect(await sign(ofSeller.accountHash, buyer)).toMatchObject({ signed: true, signedBy: buyer })
    expect(await sign(ofBuyer.accountHash, seller)).toMatchObject({ signed: true, signedBy: seller })
  })

  it.each([
    ['ended in a split, with no dispute row', { escrow: 'SPLIT' as const }],
    ['was released after a dispute', { dispute: true }],
    ['used another payment method', { method: 'TED' as const }],
    ['was completed before the account was registered', { completedAt: new Date(Date.now() - DAY) }],
  ])('refuses when the trade %s', async (_name, o) => {
    pg.requirePostgres('payment account attestation: refusals')
    const [seller, buyer] = [await user(), await user()]
    const { accountHash } = await account(seller)
    await finishedTrade(seller, buyer, o)
    await expectRefused(accountHash, buyer)
  })

  it('two trades that each meet only part of the conditions do not add up', async () => {
    pg.requirePostgres('payment account attestation: partial trades')
    const [seller, buyer] = [await user(), await user()]
    const { accountHash } = await account(seller)
    await finishedTrade(seller, buyer, { method: 'TED' })
    await finishedTrade(seller, buyer, { dispute: true })
    await expectRefused(accountHash, buyer)
  })

  it('two signatures at once: the first one stays, and both callers read it', async () => {
    pg.requirePostgres('payment account attestation: concurrent signatures')
    const [seller, first, second] = [await user(), await user(), await user()]
    const { accountHash } = await account(seller)
    await finishedTrade(seller, first)
    await finishedTrade(seller, second)

    const waiting = async (n: number) => {
      for (let i = 0; i < 200; i++) {
        const [{ c }] = await prisma.$queryRaw<{ c: number }[]>`SELECT count(*)::int AS c FROM pg_stat_activity WHERE datname = current_database() AND wait_event_type = 'Lock'`
        if (c >= n) return
        await new Promise((r) => setTimeout(r, 25))
      }
      throw new Error(`fewer than ${n} writers waiting`)
    }
    // The row is held while both read it unsigned; PostgreSQL then serves the writers in the order they arrived.
    const signatures: Promise<{ signedBy: string | null }>[] = []
    await prisma.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT "id" FROM "payment_accounts" WHERE "accountHash" = ${accountHash} FOR UPDATE`
      signatures.push(sign(accountHash, first))
      await waiting(1)
      signatures.push(sign(accountHash, second))
      await waiting(2)
    }, { timeout: 20_000 })

    expect((await Promise.all(signatures)).map((s) => s.signedBy)).toEqual([first, first])
    expect(await prisma.paymentAccount.findUnique({ where: { accountHash } })).toMatchObject({ signed: true, signedBy: first })
  })
})

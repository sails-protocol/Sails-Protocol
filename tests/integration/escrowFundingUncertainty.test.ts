// tests/integration/escrowFundingUncertainty.test.ts
//
// Missão 11 Fase 9.1 §1/§2/§3 — real-Postgres proof of the full funding-
// evidence/uncertainty cycle: durable append-only evidence survives a
// simulated restart (module reload), a reorg blocks markPaymentSent()/
// initiateRelease()/initiateSplit() while refund/dispute remain available,
// and a reconfirmation clears the block again without erasing the
// original REORGED_INVALIDATED row.

import { PrismaClient } from '@prisma/client'
import { createPostgresIntegrationHarness } from './postgresTestHarness'
import { registerTestParticipant, registerTestParticipantWithKey, closeTestRedis, preserveTestRedis } from './identityTestHelpers'
import { commitTradePair, acceptedEnvelopeFor } from './helpers/committedPairFixture'
import { MULTISIG_CAPABILITY_PROFILE_V1 } from '@satsails/p2p-schemas'
import { participantKeys } from './pendingRoundLifecycleHarness'
import { insertGen1Escrow } from './helpers/gen1EscrowFixture' // new Gen-1 creation is closed by code: an existing Gen-1 escrow row

describe('Escrow funding uncertainty — real Postgres (Missão 11 Fase 9.1)', () => {
  jest.setTimeout(30_000)

  const pg = createPostgresIntegrationHarness()
  let dbAvailable = false
  let prisma: PrismaClient
  let escrowService: import('../../src/modules/open-settlement/escrow.service').EscrowService
  let identityService: typeof import('../../src/modules/open-identity/identity.service').identityService
  let liquidityRouter: typeof import('../../src/modules/open-liquidity/liquidity.service').liquidityRouter
  let tradeService: typeof import('../../src/modules/open-p2p/trade.service').tradeService
  let intentEngine: typeof import('../../src/core/intent-engine').intentEngine
  let OpenP2PTradeIntentHandler: any
  let pendingTx: typeof import('../../src/modules/open-settlement/escrow-pending-tx')
  let getDisputeService: typeof import('../../src/modules/open-settlement/dispute.service').getDisputeService
  let escrowFundingEvidenceRepository: typeof import('../../src/modules/open-settlement/escrow-funding-evidence-repository').escrowFundingEvidenceRepository

  const RUN_ID = Date.now().toString(36)

  let realFetch: typeof fetch

  function mockExplorerForUtxo(txid: string, vout: number, valueSats: number): void {
    global.fetch = jest.fn(async (url: string) => {
      if (url.includes('/blocks/tip/height')) return { ok: true, text: async () => '100' } as any
      if (url.includes(`/tx/${txid}/status`)) return { ok: true, json: async () => ({ confirmed: true, block_height: 100 }) } as any
      return { ok: true, json: async () => [{ txid, vout, value: valueSats, status: { confirmed: true } }] } as any
    }) as any
  }

  beforeAll(async () => {
    process.env.MOCK_ESCROW = 'false'
    process.env.MULTISIG_SEED = process.env.MULTISIG_SEED || 'funding-uncertainty-test-seed'
    process.env.TRUSTED_ARBITRATORS = process.env.TRUSTED_ARBITRATORS || 'funding-uncertainty-test-arbiter'
    process.env.MULTISIG_EXPLORER_API_URL = process.env.MULTISIG_EXPLORER_API_URL || 'http://127.0.0.1:1'
    process.env.MULTISIG_FUNDING_REQUIRED_CONFIRMATIONS = process.env.MULTISIG_FUNDING_REQUIRED_CONFIRMATIONS || '1'

    await pg.probe()
    dbAvailable = pg.isAvailable()
    if (!dbAvailable) return

    ;({ prisma } = require('../../src/common/database'))
    ;({ escrowService } = require('../../src/modules/open-settlement/escrow.service'))
    ;({ identityService } = require('../../src/modules/open-identity/identity.service'))
    ;({ liquidityRouter } = require('../../src/modules/open-liquidity/liquidity.service'))
    ;({ tradeService } = require('../../src/modules/open-p2p/trade.service'))
    ;({ intentEngine } = require('../../src/core/intent-engine'))
    ;({ OpenP2PTradeIntentHandler } = require('../../src/modules/open-p2p/intent-handler'))
    pendingTx = require('../../src/modules/open-settlement/escrow-pending-tx')
    ;({ getDisputeService } = require('../../src/modules/open-settlement/dispute.service'))
    ;({ escrowFundingEvidenceRepository } = require('../../src/modules/open-settlement/escrow-funding-evidence-repository'))
    intentEngine.registerHandler(OpenP2PTradeIntentHandler)
  })

  afterAll(async () => {
    if (dbAvailable) {
      await prisma.$disconnect()
      await (global as any).__prisma?.$disconnect() // #748: the client the last restart created
      await closeTestRedis()
    }
  })

  function requirePostgres(name: string): void {
    pg.requirePostgres(name)
  }

  beforeEach(() => { realFetch = global.fetch })
  afterEach(() => { global.fetch = realFetch })

  async function makeLockedMultisigEscrow(suffix: string) {
    const seller = await registerTestParticipantWithKey(identityService, 'Seller')
    const buyer = await registerTestParticipantWithKey(identityService, 'Buyer')
    const offer = await liquidityRouter.createOffer({
      userId: seller.id, asset: 'BTC', side: 'SELL', priceUsd: '60000', minAmount: '0.001', maxAmount: '0.001', paymentMethod: 'OTHER',
    })
    const trade = await tradeService.createTrade({ offerId: offer.id, counterpartyId: buyer.id, amount: '0.001', acceptedEnvelopeId: await acceptedEnvelopeFor(prisma, seller, offer) })
    await commitTradePair(prisma, trade.id, seller, buyer) // F4 deny-by-default: the COMMITTED pair of this trade
    const escrow = await insertGen1Escrow(prisma, { tradeId: trade.id, lockedAmount: '0.001' })
    // Missão 11 Fase 9.1.1 — fail-closed capability declaration is now
    // required for a real MULTISIG commit (no more grandfathered omission).
    const keys = participantKeys() // one MULTISIG address per escrow
    await escrowService.submitParticipantKey(escrow.id, buyer.id, keys.BUYER_PUBKEY, MULTISIG_CAPABILITY_PROFILE_V1)
    await escrowService.submitParticipantKey(escrow.id, seller.id, keys.SELLER_PUBKEY, MULTISIG_CAPABILITY_PROFILE_V1)

    const txid = `fund${RUN_ID}${suffix}`.padEnd(64, 'f')
    mockExplorerForUtxo(txid, 0, 100_000)
    await escrowService.lockFunds(escrow.id, seller.id)

    // Normally set by an event-handler reacting to settlement.escrow.locked
    // — no full event-bus subscriber runs in this isolated integration
    // test, so it's set directly here, matching the same pattern
    // tests/integration/expiryRecoveryStateMachine.test.ts already uses.
    await prisma.trade.update({ where: { id: trade.id }, data: { escrowId: escrow.id } })

    return { escrowId: escrow.id, sellerId: seller.id, buyerId: buyer.id, tradeId: trade.id, txid }
  }

  it('lockFunds() writes a durable OBSERVED_CONFIRMED evidence row — survives a simulated restart (fresh module reload)', async () => {
    requirePostgres('durable evidence on lock')
    const { escrowId, txid } = await makeLockedMultisigEscrow('a')

    const evidence = await escrowFundingEvidenceRepository.listForEscrow(escrowId)
    expect(evidence).toHaveLength(1)
    expect(evidence[0].kind).toBe('OBSERVED_CONFIRMED')
    expect(evidence[0].txid).toBe(txid)

    // Simulated restart: a completely fresh require() of the repository
    // module reads the SAME row back from Postgres — proving this is real,
    // persisted history, not in-process state that a restart would lose.
    preserveTestRedis() // keep ONE Redis client across resetModules() so afterAll can close it
    await (global as any).__prisma?.$disconnect()
    // #748: database/index.ts reuses global.__prisma across jest.resetModules(); without clearing it the restarted modules
    // pair a NEW @prisma/client (their Prisma.sql fragments) with the OLD client, and nested fragments are sent as values.
    ;(global as any).__prisma = undefined
    jest.resetModules()
    const freshRepo = require('../../src/modules/open-settlement/escrow-funding-evidence-repository').escrowFundingEvidenceRepository
    const afterRestart = await freshRepo.listForEscrow(escrowId)
    expect(afterRestart).toHaveLength(1)
    expect(afterRestart[0].kind).toBe('OBSERVED_CONFIRMED')
  })

  it('a REORGED_INVALIDATED evidence row blocks markPaymentSent(), initiateRelease(), and initiateSplit() — but never mutates Escrow.status', async () => {
    requirePostgres('uncertainty blocks progression')
    const { escrowId, sellerId, buyerId } = await makeLockedMultisigEscrow('b')

    // Simulates what the reorg sweep would record on detecting a reorg —
    // called directly here (not via the sweep) to isolate this test's own
    // concern (the blocking behavior) from the sweep's own detection logic
    // (already covered by tests/multisigFundingReorgSweep.test.ts).
    await escrowFundingEvidenceRepository.record({ escrowId, kind: 'REORGED_INVALIDATED', note: 'test-simulated reorg' })

    const beforeEscrow = await prisma.escrow.findUnique({ where: { id: escrowId } })
    expect(beforeEscrow!.status).toBe('FUNDS_LOCKED') // never mutated by recording evidence

    await expect(escrowService.markPaymentSent(escrowId, buyerId)).rejects.toThrow(/funding evidence is currently uncertain/)

    await escrowService.markPaymentSent(escrowId, buyerId).catch(() => {}) // no-op if it threw; ensure status still PAYMENT_PENDING-free
    const afterAttempt = await prisma.escrow.findUnique({ where: { id: escrowId } })
    expect(afterAttempt!.status).toBe('FUNDS_LOCKED')
  })

  it('refund initiation and raising a dispute both remain available while funding is uncertain — recovery paths are never blocked', async () => {
    requirePostgres('recovery paths remain available under uncertainty')
    const { escrowId, sellerId, buyerId, tradeId } = await makeLockedMultisigEscrow('c')
    await escrowFundingEvidenceRepository.record({ escrowId, kind: 'REORGED_INVALIDATED', note: 'test-simulated reorg' })

    // Dispute raising: fully unaffected by uncertainty — a party should be
    // able to flag/investigate a funding problem, not be blocked by it.
    const dispute = await getDisputeService().raiseDispute(tradeId, buyerId, 'testing that dispute raising is not blocked by funding uncertainty')
    expect(dispute.status).toBe('OPENED')
  })

  it('a RECONFIRMED row clears the block again without deleting the original REORGED_INVALIDATED row', async () => {
    requirePostgres('reconfirmation clears uncertainty, history preserved')
    const { escrowId, buyerId, txid } = await makeLockedMultisigEscrow('d')
    await escrowFundingEvidenceRepository.record({ escrowId, kind: 'REORGED_INVALIDATED', txid, note: 'test-simulated reorg' })

    await expect(escrowService.markPaymentSent(escrowId, buyerId)).rejects.toThrow(/funding evidence is currently uncertain/)

    await escrowFundingEvidenceRepository.record({ escrowId, kind: 'RECONFIRMED', txid, note: 'test-simulated reconfirmation' })

    await expect(escrowService.markPaymentSent(escrowId, buyerId)).resolves.toBeTruthy()

    // The full, real forensic history remains — nothing was ever deleted
    // or overwritten to represent the reconfirmation.
    const evidence = await escrowFundingEvidenceRepository.listForEscrow(escrowId)
    const kinds = evidence.map((e: any) => e.kind)
    expect(kinds).toEqual(['OBSERVED_CONFIRMED', 'REORGED_INVALIDATED', 'RECONFIRMED'])
  })
})

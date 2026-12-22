// tests/integration/multisigDustPolicyIntegration.test.ts
//
// Missão 10, Fase 4 — real-Postgres proof that a dust-rejected
// release/split leaves NO EscrowPendingTransaction row behind, and
// therefore no signature is ever requested from either party. This is
// the one thing the mocked-explorer unit tests
// (tests/multisigDustPolicy.test.ts) structurally cannot prove: whether
// the real orchestration (escrow-pending-tx.ts's
// initiateSignatureCollectionCore(), through escrowService.initiateRelease()/
// initiateSplit()) actually stops before persisting anything, against a
// real database, not just that buildUnsignedRelease() itself throws.
//
// Missão 11 Fase 6.3B.1 — connectivity, authorization, and the fail-loud
// requirePostgres() contract come from the shared
// tests/integration/postgresTestHarness.ts (this file used to fall back
// to a stale, permanently-unreachable ":5433" connection string and
// silently report "passed" with zero assertions run — closed, not
// merely relocated).

import { PrismaClient } from '@prisma/client'
import { createPostgresIntegrationHarness } from './postgresTestHarness'
import { registerTestParticipant, registerTestParticipantWithKey, closeTestRedis } from './identityTestHelpers'
import { commitTradePair, acceptedEnvelopeFor } from './helpers/committedPairFixture'
import { MULTISIG_CAPABILITY_PROFILE_V1 } from '@satsails/p2p-schemas'
import { participantKeys } from './pendingRoundLifecycleHarness'
import { insertGen1Escrow } from './helpers/gen1EscrowFixture' // new Gen-1 creation is closed by code: an existing Gen-1 escrow row

describe('MULTISIG dust policy — rejection happens before any pending transaction (real Postgres, Missão 10)', () => {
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

  const P2WPKH_ADDR = 'bc1q7mrvhs3xxzg9jyesd60nvda26ueukn9nc404xk'
  const RELEASE_FEE_1SAT = 164

  let realFetch: typeof fetch

  beforeAll(async () => {
    process.env.MOCK_ESCROW = 'false'
    process.env.MULTISIG_SEED = process.env.MULTISIG_SEED || 'dust-integrity-test-seed'
    process.env.TRUSTED_ARBITRATORS = process.env.TRUSTED_ARBITRATORS || 'dust-test-arbiter'
    process.env.MULTISIG_NETWORK = 'bitcoin'
    // Missão 11 Fase 8.1 LB-01 — config/index.ts now refuses to boot with
    // MULTISIG_NETWORK=mainnet while the explorer URL still looks
    // testnet-pointed. This test's own explorer calls are separately
    // mocked (see below), so the URL's real reachability doesn't matter.
    process.env.MULTISIG_EXPLORER_API_URL = process.env.MULTISIG_EXPLORER_API_URL || 'http://127.0.0.1:1'
    // Missão 11 Fase 8.1 LB-02 — required alongside MULTISIG_NETWORK=mainnet.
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
    intentEngine.registerHandler(OpenP2PTradeIntentHandler)
  })

  afterAll(async () => {
    if (dbAvailable) {
      await prisma.$disconnect()
      await closeTestRedis()
    }
  })

  function requirePostgres(name: string): void {
    pg.requirePostgres(name)
  }

  beforeEach(() => { realFetch = global.fetch })
  afterEach(() => { global.fetch = realFetch })

  it('a dust-triggering initiateRelease() leaves zero EscrowPendingTransaction rows and the escrow status unchanged', async () => {
    requirePostgres('dust-rejected release leaves no pending row')

    const seller = await registerTestParticipantWithKey(identityService, 'Seller')
    const buyer = await registerTestParticipantWithKey(identityService, 'Buyer')
    // The trade (and its committed pair) is for exactly the funding UTXO value below (293 + RELEASE_FEE_1SAT sats): an
    // escrow's terms must equal its trade's, lockFunds()'s expectedSats() check is satisfied, and the resulting release
    // output (293 sats) is deliberately 1 sat under the 294-sat P2WPKH dust threshold.
    const offer = await liquidityRouter.createOffer({ userId: seller.id, asset: 'BTC', side: 'SELL', priceUsd: '60000', minAmount: '0.00000457', maxAmount: '0.00000457', paymentMethod: 'OTHER' })
    const trade = await tradeService.createTrade({ offerId: offer.id, counterpartyId: buyer.id, amount: '0.00000457', acceptedEnvelopeId: await acceptedEnvelopeFor(prisma, seller, offer) })
    await commitTradePair(prisma, trade.id, seller, buyer, { amount: '0.00000457' }) // F4 deny-by-default: the COMMITTED pair of this trade
    const escrow = await insertGen1Escrow(prisma, { tradeId: trade.id, lockedAmount: '0.00000457' })
    // Missão 11 Fase 9.1.1 — fail-closed capability declaration required.
    const keys = participantKeys() // one MULTISIG address per escrow
    await escrowService.submitParticipantKey(escrow.id, buyer.id, keys.BUYER_PUBKEY, MULTISIG_CAPABILITY_PROFILE_V1)
    await escrowService.submitParticipantKey(escrow.id, seller.id, keys.SELLER_PUBKEY, MULTISIG_CAPABILITY_PROFILE_V1)

    // Real lockFunds() against a mocked explorer — a real UTXO exists,
    // just small enough that the release output (after the real fee)
    // will be dust.
    // Suffixed with a per-run timestamp — same fix applied to
    // multisigOutpointIntegrity.test.ts: this hits the real, persistent
    // dev Postgres, so a fixed literal txid would collide with a
    // previous run's own claimed outpoint on any second consecutive run.
    const dustTxid = `dust${Date.now().toString(36)}`.padEnd(64, 'e')
    // Missão 11 Fase 8.1 LB-02 — lockFunds() now makes two more explorer
    // calls beyond the UTXO listing to verify real confirmation depth
    // (fetchTransactionConfirmationStatus, fetchChainTipHeight); routed
    // here the same way /fee-estimates already was.
    global.fetch = jest.fn(async (url: any) => {
      const u = String(url)
      if (u.includes('/fee-estimates')) return { ok: true, json: async () => ({ '3': 1 }) } as any
      if (u.includes('/blocks/tip/height')) return { ok: true, text: async () => '100' } as any
      if (u.includes(`/tx/${dustTxid}/status`)) return { ok: true, json: async () => ({ confirmed: true, block_height: 100 }) } as any
      return { ok: true, json: async () => [{ txid: dustTxid, vout: 0, value: 293 + RELEASE_FEE_1SAT, status: { confirmed: true } }] } as any
    }) as any
    await escrowService.lockFunds(escrow.id, seller.id)
    await escrowService.markPaymentSent(escrow.id, buyer.id)

    const beforeEscrow = await prisma.escrow.findUnique({ where: { id: escrow.id } })
    expect(beforeEscrow!.status).toBe('PAYMENT_PENDING')

    await expect(escrowService.initiateRelease(escrow.id, P2WPKH_ADDR, seller.id)).rejects.toThrow(/below the 294-sat dust threshold/)

    // The real proof: no pending transaction was ever persisted, and the
    // escrow's own status is untouched (initiateRelease() never even
    // reaches assertEscrowTransition/claim for this escrow type's flow —
    // the provider throws before initiateSignatureCollectionCore()'s own
    // prisma.escrowPendingTransaction.create() call).
    const pending = await prisma.escrowPendingTransaction.findUnique({ where: { escrowId: escrow.id } })
    expect(pending).toBeNull()

    const afterEscrow = await prisma.escrow.findUnique({ where: { id: escrow.id } })
    expect(afterEscrow!.status).toBe('PAYMENT_PENDING') // unchanged — never touched COMPLETED
    expect(afterEscrow!.txReleaseId).toBeNull()
  })
})

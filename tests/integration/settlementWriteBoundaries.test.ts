// tests/integration/settlementWriteBoundaries.test.ts
//
// What must hold when a settlement step stops, or another request lands, between two of its writes. Real PostgreSQL,
// every trigger on; only the explorer is simulated.
import { Prisma, PrismaClient } from '@prisma/client'
import { randomBytes } from 'crypto'
import nacl from 'tweetnacl'
import { createPostgresIntegrationHarness } from './postgresTestHarness'
import { closeTestRedis } from './identityTestHelpers'
import { cancelledByAnEarlierVersion } from './helpers/priorVersionState'
import { atTransitionWrite } from './helpers/heldTransition'
import { legacyEscrowSeed } from './helpers/legacyEscrowSeed'
import { sweepRound } from './helpers/sweepRound'
import { newChain, explorer, buildCooperative, signRound, type Chain } from './pendingRoundLifecycleHarness'

describe('Settlement write boundaries (real PostgreSQL)', () => {
  jest.setTimeout(120_000)
  const pg = createPostgresIntegrationHarness()
  const ARBITER_ID = 'write-boundaries-arbiter'
  const arbiterKeypair = nacl.sign.keyPair()
  let prisma: PrismaClient
  let deps: any, escrowService: any, disputes: any, evidence: any, sweep: any, escrows: any, lifecycle: any, eventBus: any, reconciler: any, trades: any
  let chain: Chain
  let realFetch: typeof fetch
  let earlierAddresses: Set<string | null>

  beforeAll(async () => {
    Object.assign(process.env, { MOCK_ESCROW: 'false', TRUSTED_ARBITRATORS: ARBITER_ID })
    process.env.MULTISIG_SEED = process.env.MULTISIG_SEED || 'write-boundaries-test-seed'
    await pg.probe()
    if (!pg.isAvailable()) return
    ;({ prisma } = require('../../src/common/database'))
    ;({ escrowService } = require('../../src/modules/open-settlement/escrow.service'))
    const { identityService } = require('../../src/modules/open-identity/identity.service')
    const { liquidityRouter } = require('../../src/modules/open-liquidity/liquidity.service')
    const { tradeService } = require('../../src/modules/open-p2p/trade.service')
    const { payoutAddressService } = require('../../src/modules/open-settlement/payout-address.service')
    deps = { prisma, escrowService, identityService, liquidityRouter, tradeService, payoutAddressService }
    disputes = require('../../src/modules/open-settlement/dispute.service')
    evidence = require('../../src/modules/open-settlement/escrow-funding-evidence-repository').escrowFundingEvidenceRepository
    sweep = require('../../src/modules/open-settlement/multisig-funding-reorg-sweep')
    escrows = require('../../src/modules/open-settlement/escrow-repository').escrowRepository
    lifecycle = require('../../src/modules/open-settlement/escrow-lifecycle')
    reconciler = require('../../src/modules/open-settlement/escrow-settlement-reconciliation.service')
    eventBus = require('../../src/common/events/event-bus').eventBus
    trades = require('../../src/modules/open-p2p/trade-repository').tradeRepository
    const { intentEngine } = require('../../src/core/intent-engine')
    const { OpenP2PTradeIntentHandler } = require('../../src/modules/open-p2p/intent-handler')
    intentEngine.registerHandler(OpenP2PTradeIntentHandler)
    const publicKey = Buffer.from(arbiterKeypair.publicKey).toString('hex')
    await prisma.user.upsert({ where: { id: ARBITER_ID }, update: { publicKey }, create: { id: ARBITER_ID, publicKey, displayName: 'Write boundaries arbiter' } })
  })
  /** The fake explorer lists the same output at every address: an escrow an earlier test left would claim it first. */
  function ownAddressesOnly(answer: typeof fetch): typeof fetch {
    return (async (input: any, init?: any) => {
      const address = /\/address\/([^/]+)\/utxo/.exec(String(input))?.[1]
      return address && earlierAddresses.has(address) ? { ok: true, status: 200, json: async () => [], text: async () => '[]' } : answer(input, init)
    }) as typeof fetch
  }
  beforeEach(async () => {
    chain = newChain()
    realFetch = global.fetch
    global.fetch = ownAddressesOnly(explorer(chain))
    earlierAddresses = new Set(prisma ? (await prisma.escrow.findMany({ select: { multisigAddr: true } })).map((e) => e.multisigAddr) : [])
  })
  afterEach(() => {
    global.fetch = realFetch
    jest.restoreAllMocks()
  })
  afterAll(async () => {
    if (!prisma) return
    await prisma.$disconnect()
    await closeTestRedis()
  })

  /** A CREATED escrow whose address holds its confirmed deposit, not recorded yet. */
  async function unlocked(label: string) {
    jest.spyOn(escrowService, 'lockFunds').mockImplementationOnce(async () => undefined)
    const c = await buildCooperative(deps, chain, label, 'none')
    chain.locking = c.funding
    return c
  }
  /** The outputs the explorer lists at any address from now on; null: it does not answer. */
  function depositsAre(outputs: Array<{ txid: string; value?: number; confirmed?: boolean }> | null) {
    const answer = explorer(chain)
    global.fetch = ownAddressesOnly((async (input: any, init?: any) => {
      if (!String(input).includes('/utxo')) return answer(input, init)
      if (!outputs) return { ok: false, status: 503, text: async () => 'unavailable', json: async () => ({}) }
      const rows = outputs.map((o) => ({ txid: o.txid, vout: 0, value: o.value ?? 100_000, status: o.confirmed === false ? { confirmed: false } : { confirmed: true, block_height: 90 } }))
      return { ok: true, status: 200, json: async () => rows, text: async () => JSON.stringify(rows) }
    }) as typeof fetch)
  }
  /** An escrow that still waits for the buyer's key, so it has no address; `submit` sends that key. */
  async function withoutBuyerKey(label: string) {
    const { MULTISIG_CAPABILITY_PROFILE_V1 } = require('@satsails/p2p-schemas')
    jest.spyOn(escrowService, 'submitParticipantKey').mockImplementationOnce(async () => undefined) // the buyer's is the first
    const c = await unlocked(label)
    return { c, submit: () => escrowService.submitParticipantKey(c.escrow.id, c.buyer.id, Buffer.from(c.buyerKey.publicKey).toString('hex'), MULTISIG_CAPABILITY_PROFILE_V1) }
  }
  const recorded = async (escrowId: string) => {
    const row = await prisma.escrow.findUniqueOrThrow({ where: { id: escrowId } })
    return {
      status: row.status, deposit: row.txLockId,
      evidence: await prisma.escrowFundingEvidence.count({ where: { escrowId } }),
      transitions: await prisma.escrowEvent.count({ where: { escrowId, toStatus: 'FUNDS_LOCKED' } }),
    }
  }
  /** The deposit write alone, as an interrupted lock left it: an hour ago, with its own deadline. */
  async function depositOnly(escrowId: string, txLockId: string) {
    const { multisigAddr } = await prisma.escrow.findUniqueOrThrow({ where: { id: escrowId } })
    const lockedAt = new Date(Date.now() - 3_600_000)
    const expiresAt = new Date(lockedAt.getTime() + 24 * 3_600_000)
    await escrows.updateLockResult(escrowId, { txLockId, txLockVout: 0, multisigAddr, lockedAt, expiresAt, fundedAmount: new Prisma.Decimal('0.001') })
    return expiresAt
  }

  it("a lock that stops while it reads the chain leaves the escrow as it was", async () => {
    pg.requirePostgres('lock read')
    const c = await unlocked('lock-read')
    const answer = global.fetch
    let reached!: () => void
    const stopped = new Promise<void>((r) => { reached = r })
    global.fetch = ((input: any, init?: any) => {
      if (String(input).includes('/utxo')) { reached(); return new Promise(() => undefined) }
      return answer(input, init)
    }) as typeof fetch
    await Promise.race([stopped, escrowService.lockFunds(c.escrow.id, c.seller.id).then(() => { throw new Error('the lock never read the chain') })])
    expect(await recorded(c.escrow.id)).toEqual({ status: 'CREATED', deposit: null, evidence: 0, transitions: 0 })
  })

  it("a lock whose evidence write fails can be asked again and is then recorded once", async () => {
    pg.requirePostgres('lock retry')
    const c = await unlocked('lock-retry')
    jest.spyOn(evidence, 'record').mockRejectedValueOnce(new Error('connection lost'))
    await expect(escrowService.lockFunds(c.escrow.id, c.seller.id)).rejects.toThrow()
    expect((await recorded(c.escrow.id)).status).toBe('CREATED')
    await escrowService.lockFunds(c.escrow.id, c.seller.id)
    expect(await recorded(c.escrow.id)).toEqual({ status: 'FUNDS_LOCKED', deposit: c.funding, evidence: 1, transitions: 1 })
  })

  it("a deposit already recorded on a CREATED escrow is completed with the deadline it has", async () => {
    pg.requirePostgres('kept deadline')
    const c = await unlocked('kept-deadline')
    const expiresAt = await depositOnly(c.escrow.id, c.funding)
    await escrowService.lockFunds(c.escrow.id, c.seller.id)
    expect(await recorded(c.escrow.id)).toEqual({ status: 'FUNDS_LOCKED', deposit: c.funding, evidence: 1, transitions: 1 })
    expect((await prisma.escrow.findUniqueOrThrow({ where: { id: c.escrow.id } })).expiresAt).toEqual(expiresAt)
  })

  it("a recorded deposit that has evidence is never replaced by another output", async () => {
    pg.requirePostgres('kept outpoint')
    const c = await unlocked('kept-outpoint')
    const first = randomBytes(32).toString('hex')
    await depositOnly(c.escrow.id, first)
    await evidence.record({ escrowId: c.escrow.id, kind: 'OBSERVED_CONFIRMED', txid: first, vout: 0, amountSats: 100_000n })
    await expect(escrowService.lockFunds(c.escrow.id, c.seller.id)).rejects.toMatchObject({ code: 'FUNDING_OUTPOINT_CHANGED' })
    expect(await recorded(c.escrow.id)).toEqual({ status: 'CREATED', deposit: first, evidence: 1, transitions: 0 })
  })

  it("a lock whose event cannot be published stays recorded", async () => {
    pg.requirePostgres('lock publish')
    const c = await unlocked('lock-publish')
    const emit = eventBus.emit.bind(eventBus)
    let failed = 0
    jest.spyOn(eventBus, 'emit').mockImplementation((async (name: string, ...rest: unknown[]) => {
      if (name === 'settlement.escrow.locked' && failed++ === 0) throw new Error('event store unavailable')
      return emit(name, ...rest)
    }) as never)
    await expect(escrowService.lockFunds(c.escrow.id, c.seller.id)).resolves.toMatchObject({ status: 'FUNDS_LOCKED' })
    expect(failed).toBe(1)
    expect(await recorded(c.escrow.id)).toEqual({ status: 'FUNDS_LOCKED', deposit: c.funding, evidence: 1, transitions: 1 })
    const published = () => prisma.durableEventRecord.count({ where: { correlationId: c.trade.id, eventName: 'settlement.escrow.locked' } })
    expect(await published()).toBe(0)
    await reconciler.reconcilePendingSettlements({ projectionGraceMs: 0 })
    expect(await published()).toBe(1)
  })

  const cancel = (c: any) => deps.tradeService.updateStatus(c.trade.id, 'CANCELLED', c.seller.id)
  const tradeStatus = async (id: string) => (await prisma.trade.findUniqueOrThrow({ where: { id } })).status

  it("a deposit that arrives while its trade is being cancelled is recorded for its refund, never for a payment, and keeps the offer's capacity", async () => {
    pg.requirePostgres('cancelled trade')
    const c = await unlocked('cancelled-trade')
    const { tradeIntentId } = await prisma.trade.findUniqueOrThrow({ where: { id: c.trade.id } })
    const capacity = async () => (await prisma.$queryRaw<Array<{ state: string }>>`SELECT state::text AS state FROM offer_capacity_reservations WHERE "tradeIntentId" = ${tradeIntentId}`).map((r) => r.state)
    depositsAre([])
    const write = trades.transitionManually.bind(trades)
    jest.spyOn(trades, 'transitionManually').mockImplementationOnce(async (...args: unknown[]) => {
      depositsAre([{ txid: c.funding }]) // sent after the cancel read the address
      return write(...args)
    })
    await cancel(c)
    expect(await tradeStatus(c.trade.id)).toBe('CANCELLED')
    expect(await recorded(c.escrow.id)).toEqual({ status: 'CREATED', deposit: null, evidence: 0, transitions: 0 })

    await sweepRound(prisma, async () => (await recorded(c.escrow.id)).deposit !== null)
    expect(await recorded(c.escrow.id)).toEqual({ status: 'FUNDS_LOCKED', deposit: c.funding, evidence: 1, transitions: 1 })
    expect(await tradeStatus(c.trade.id)).toBe('CANCELLED')
    expect(await capacity()).toEqual(['RESERVED'])
    await expect(escrowService.markPaymentSent(c.escrow.id, c.buyer.id)).rejects.toMatchObject({ code: 'TRADE_CANCELLED' })
    await expect(escrowService.initiateRefund(c.escrow.id, c.seller.id)).resolves.toBeTruthy()
  })

  it.each([
    ['a deposit without confirmation', () => depositsAre([{ txid: 'a1'.repeat(32), confirmed: false }]), 'TRADE_DEPOSIT_FOUND'],
    ['two deposits of the exact amount', () => depositsAre([{ txid: 'a2'.repeat(32) }, { txid: 'a3'.repeat(32) }]), 'TRADE_DEPOSIT_FOUND'],
    ['an address that cannot be read', () => depositsAre(null), 'TRADE_DEPOSIT_UNREADABLE'],
  ])("%s refuses the cancellation and changes nothing", async (label, given, code) => {
    pg.requirePostgres(label)
    const c = await unlocked(label)
    const before = await tradeStatus(c.trade.id)
    given()
    await expect(cancel(c)).rejects.toMatchObject({ code })
    expect(await tradeStatus(c.trade.id)).toBe(before)
    expect((await recorded(c.escrow.id)).status).toBe('CREATED')
  })

  it("a deposit of another amount does not hold the cancellation, never funds the escrow and is reported on every round of the sweep", async () => {
    pg.requirePostgres('other amount')
    const c = await unlocked('other-amount')
    depositsAre([{ txid: 'a4'.repeat(32), value: 546 }])
    await cancel(c)
    expect(await tradeStatus(c.trade.id)).toBe('CANCELLED')
    for (let round = 0; round < 2; round++) {
      expect(await sweepRound(prisma, (report) => report.requiresManualReview.some((r) => r.escrowId === c.escrow.id))).toBe(true)
      expect(await recorded(c.escrow.id)).toEqual({ status: 'CREATED', deposit: null, evidence: 0, transitions: 0 })
    }
  })

  /** The arbiter's signed decision, and the one round it opens. */
  async function arbiterDecides(c: any, outcome: 'RELEASE' | 'REFUND') {
    const dispute = await prisma.dispute.findFirstOrThrow({ where: { escrowId: c.escrow.id } })
    const { signAuthorityDecision } = require('../../src/modules/open-settlement/arbitration-authority')
    const issuedAt = new Date().toISOString()
    const signature = signAuthorityDecision({ disputeId: dispute.id, escrowId: c.escrow.id, appealRound: 0, authorityId: ARBITER_ID, outcome, buyerBps: null, issuedAt }, arbiterKeypair.secretKey)
    await disputes.getDisputeService().resolveDispute(dispute.id, ARBITER_ID, outcome, undefined, undefined, undefined, signature, issuedAt)
    return prisma.escrowPendingTransaction.findFirstOrThrow({ where: { escrowId: c.escrow.id } })
  }

  /** The arbiter's signed refund: one round, one output, the recorded value less the network fee. */
  async function arbiterRefunds(c: any, recordedSats: number) {
    const round = await arbiterDecides(c, 'REFUND')
    const psbt = require('bitcoinjs-lib').Psbt.fromBase64(round.unsignedPsbtBase64)
    expect(psbt.txOutputs).toHaveLength(1)
    expect(Number(psbt.txOutputs[0].value)).toBe(recordedSats - round.minerFeeSats!)
  }

  it("a deposit of the exact amount recorded after the cancellation can still be released to a buyer who already paid, by the arbiter's decision", async () => {
    pg.requirePostgres('exact amount after the cancellation, released')
    const c = await unlocked('late-exact-release')
    depositsAre([])
    await cancel(c)
    depositsAre([{ txid: c.funding }])
    await escrowService.lockFunds(c.escrow.id, c.seller.id)
    const { cancelledAt } = await prisma.trade.findUniqueOrThrow({ where: { id: c.trade.id } })
    const { lockedAt } = await prisma.escrow.findUniqueOrThrow({ where: { id: c.escrow.id } })
    expect(cancelledAt!.getTime()).toBeLessThanOrEqual(lockedAt!.getTime())
    expect(await recorded(c.escrow.id)).toEqual({ status: 'FUNDS_LOCKED', deposit: c.funding, evidence: 1, transitions: 1 })
    await expect(escrowService.markPaymentSent(c.escrow.id, c.buyer.id)).rejects.toMatchObject({ code: 'TRADE_CANCELLED' })

    await disputes.getDisputeService().raiseDispute(c.trade.id, c.buyer.id, 'paid before the cancellation')
    const round = await arbiterDecides(c, 'RELEASE')
    const { Psbt, networks } = require('bitcoinjs-lib')
    const psbt = Psbt.fromBase64(round.unsignedPsbtBase64, { network: networks.testnet })
    const payout = await prisma.payoutAddress.findFirstOrThrow({ where: { participantId: c.buyer.id, asset: 'BTC' } })
    expect(psbt.txInputs.map((i: any) => `${Buffer.from(i.hash).reverse().toString('hex')}:${i.index}`)).toEqual([`${c.funding}:0`])
    expect(psbt.txOutputs.map((o: any) => [o.address, Number(o.value)])).toEqual([[payout.address, 100_000 - round.minerFeeSats!]])
    expect(round.requiredSigners).toEqual([c.buyer.id])

    // The seller, who lost, cannot sign; the buyer's signature completes it with the arbiter's.
    await expect(escrowService.submitTransactionSignature(c.escrow.id, c.seller.id, signRound(round.unsignedPsbtBase64, c.sellerKey))).rejects.toThrow()
    expect(chain.broadcasts).toEqual([])
    expect(await escrowService.submitTransactionSignature(c.escrow.id, c.buyer.id, signRound(round.unsignedPsbtBase64, c.buyerKey))).toMatchObject({ complete: true })
    expect(chain.broadcasts).toHaveLength(1)
    expect(await prisma.escrow.findUniqueOrThrow({ where: { id: c.escrow.id } })).toMatchObject({ status: 'COMPLETED', txReleaseId: chain.broadcasts[0] })
    // What the release event does to the trade: the money moved, so it ends completed, not cancelled.
    await trades.projectEscrowStatus(c.trade.id, c.escrow.id)
    expect(await tradeStatus(c.trade.id)).toBe('COMPLETED')
  })

  it("a deposit smaller than the agreed amount also goes back whole when the arbiter decides the refund", async () => {
    pg.requirePostgres('smaller amount, arbiter')
    const c = await unlocked('smaller-amount-arbiter')
    depositsAre([{ txid: c.funding, value: 50_000 }])
    await cancel(c)
    await escrowService.lockFunds(c.escrow.id, c.seller.id, { txid: c.funding, vout: 0 })
    await disputes.getDisputeService().raiseDispute(c.trade.id, c.seller.id, 'smaller amount sent')
    await arbiterRefunds(c, 50_000)
  })

  it("a deposit of another amount goes back to the seller once the trade is cancelled, at its real value and by refund only", async () => {
    pg.requirePostgres('other amount returned')
    const c = await unlocked('other-amount-returned')
    const mine = { txid: c.funding, vout: 0 }
    const wrong = [{ txid: c.funding, value: 250_000 }, { txid: 'a5'.repeat(32), value: 546 }] // and a stranger's dust
    depositsAre(wrong)
    const untouched = { status: 'CREATED', deposit: null, evidence: 0, transitions: 0 }
    const asked = jest.spyOn(require('../../src/modules/open-settlement/escrow-providers').PROVIDERS.MULTISIG, 'lockFunds')
    await expect(escrowService.lockFunds(c.escrow.id, c.seller.id, mine)).rejects.toMatchObject({ code: 'FUNDING_AMOUNT_MISMATCH' }) // still active
    expect(asked.mock.calls[0].slice(1)).toEqual([mine, false]) // the provider itself is told that only the exact amount counts
    await cancel(c)
    await expect(escrowService.lockFunds(c.escrow.id, c.seller.id)).rejects.toMatchObject({ code: 'FUNDING_AMOUNT_MISMATCH' }) // no output named
    await expect(escrowService.lockFunds(c.escrow.id, c.buyer.id, mine)).rejects.toThrow(/only the seller/)
    await expect(escrowService.lockFunds(c.escrow.id, c.seller.id, { txid: 'a6'.repeat(32), vout: 0 })).rejects.toMatchObject({ code: 'FUNDING_OUTPUT_NOT_FOUND' })
    depositsAre([...wrong, { txid: 'a7'.repeat(32), confirmed: false }])
    await expect(escrowService.lockFunds(c.escrow.id, c.seller.id, mine)).rejects.toMatchObject({ code: 'FUNDING_EXACT_DEPOSIT_PRESENT' })
    expect(await recorded(c.escrow.id)).toEqual(untouched)

    depositsAre(wrong)
    // Asked twice at once, with the sweep running: written once.
    await Promise.allSettled([
      escrowService.lockFunds(c.escrow.id, c.seller.id, mine), escrowService.lockFunds(c.escrow.id, c.seller.id, mine),
      reconciler.reconcilePendingSettlements({ projectionGraceMs: 0 }),
    ])
    expect(await recorded(c.escrow.id)).toEqual({ status: 'FUNDS_LOCKED', deposit: c.funding, evidence: 1, transitions: 1 })
    expect(String((await prisma.escrow.findUniqueOrThrow({ where: { id: c.escrow.id } })).fundedAmount)).toBe('0.0025')
    expect(String((await prisma.escrowFundingEvidence.findFirstOrThrow({ where: { escrowId: c.escrow.id } })).amountSats)).toBe('250000')
    await expect(escrowService.markPaymentSent(c.escrow.id, c.buyer.id)).rejects.toMatchObject({ code: 'TRADE_CANCELLED' })

    await disputes.getDisputeService().raiseDispute(c.trade.id, c.seller.id, 'wrong amount sent')
    const dispute = await prisma.dispute.findFirstOrThrow({ where: { escrowId: c.escrow.id } })
    for (const [ruling, bps] of [['RELEASE', undefined], ['SPLIT', 5000]]) {
      await expect(disputes.getDisputeService().resolveDispute(dispute.id, dispute.arbiterId, ruling, undefined, undefined, bps, '00', new Date().toISOString(), 2)).rejects.toMatchObject({ code: 'DEPOSIT_REFUND_ONLY' })
    }
    expect((await prisma.dispute.findUniqueOrThrow({ where: { id: dispute.id } })).ruling).toBeNull()

    await arbiterRefunds(c, 250_000)
  })

  it("the seller's own refund of a deposit of another amount spends that output at its real value", async () => {
    pg.requirePostgres('other amount refunded')
    const c = await unlocked('other-amount-refunded')
    depositsAre([{ txid: c.funding, value: 250_000 }])
    await cancel(c)
    await escrowService.lockFunds(c.escrow.id, c.seller.id, { txid: c.funding, vout: 0 })
    await escrowService.initiateRefund(c.escrow.id, c.seller.id)
    const { unsignedPsbtBase64 } = await prisma.escrowPendingTransaction.findFirstOrThrow({ where: { escrowId: c.escrow.id } })
    const psbt = require('bitcoinjs-lib').Psbt.fromBase64(unsignedPsbtBase64)
    expect(Number(psbt.data.inputs[0].witnessUtxo.value)).toBe(250_000)
    expect(psbt.txOutputs).toHaveLength(1)
  })

  it("a cancelled trade read again under the lock: a deposit of another amount is not recorded for a trade that is not cancelled", async () => {
    pg.requirePostgres('other amount, active trade')
    const c = await unlocked('other-amount-active')
    const { multisigAddr } = await prisma.escrow.findUniqueOrThrow({ where: { id: c.escrow.id } })
    await expect(lifecycle.recordObservedDeposit(c.escrow.id, { txId: c.funding, vout: 0, address: multisigAddr, fundedAmount: 250_000, refundOnly: true }, c.seller.id))
      .rejects.toMatchObject({ code: 'FUNDING_AMOUNT_MISMATCH' })
    expect((await recorded(c.escrow.id)).status).toBe('CREATED')
  })

  it("with two deposits of the exact amount the seller chooses the one that funds the trade; the node never does", async () => {
    pg.requirePostgres('two exact')
    const c = await unlocked('two-exact')
    depositsAre([{ txid: 'a8'.repeat(32) }, { txid: c.funding }])
    await expect(escrowService.lockFunds(c.escrow.id, c.seller.id)).rejects.toMatchObject({ code: 'FUNDING_AMBIGUOUS' })
    await escrowService.lockFunds(c.escrow.id, c.seller.id, { txid: c.funding, vout: 0 })
    expect(await recorded(c.escrow.id)).toEqual({ status: 'FUNDS_LOCKED', deposit: c.funding, evidence: 1, transitions: 1 })
  })

  it("a cancelled trade gives no deposit address, and a trade whose address appears during the cancel stays open", async () => {
    pg.requirePostgres('cancel and address')
    const first = await withoutBuyerKey('cancel-then-key')
    await cancel(first.c)
    await expect(first.submit()).rejects.toMatchObject({ code: 'TRADE_CANCELLED' })
    expect((await prisma.escrow.findUniqueOrThrow({ where: { id: first.c.escrow.id } })).multisigAddr).toBeNull()

    const second = await withoutBuyerKey('key-during-cancel')
    const write = trades.transitionManually.bind(trades)
    jest.spyOn(trades, 'transitionManually').mockImplementationOnce(async (...args: unknown[]) => {
      await second.submit() // the last key lands after the cancel saw no address
      return write(...args)
    })
    await expect(cancel(second.c)).rejects.toThrow(/address was created meanwhile/)
    expect(await tradeStatus(second.c.trade.id)).not.toBe('CANCELLED')
  })

  it("a lock that moves the funds itself and a cancel of its trade are ordered: only one of them happens", async () => {
    pg.requirePostgres('custodial lock and cancel')
    const { PROVIDERS } = require('../../src/modules/open-settlement/escrow-providers')
    const moved = jest.spyOn(PROVIDERS.WDK_USDT_EVM, 'lockFunds').mockResolvedValue({ txId: '0xlock', address: '0xescrow' })
    const custodial = async () => {
      const id = `lock-cancel-${randomBytes(8).toString('hex')}`
      const [buyerId, sellerId, offerId, tradeId] = ['buyer', 'seller', 'offer', 'trade'].map((n) => `${id}-${n}`)
      await prisma.user.createMany({ data: [buyerId, sellerId].map((u) => ({ id: u, publicKey: randomBytes(32).toString('hex') })) })
      await prisma.offer.create({ data: { id: offerId, userId: sellerId, asset: 'USDT_ERC20', side: 'SELL', priceUsd: '1', minAmount: '1', maxAmount: '1', paymentMethod: 'CRYPTO_DIRECT' } })
      await prisma.trade.create({ data: { id: tradeId, offerId, buyerId, sellerId, asset: 'USDT_ERC20', amount: '1', priceUsd: '1', totalUsd: '1' } })
      await legacyEscrowSeed({ id, tradeId, type: 'WDK_USDT_EVM', lockedAmount: '1', asset: 'USDT_ERC20', multisigAddr: '0xescrow', columns: { status: 'CREATED' } })
      return { id, tradeId, lock: () => escrowService.lockFunds(id, sellerId), cancel: () => deps.tradeService.updateStatus(tradeId, 'CANCELLED', sellerId), status: async () => (await prisma.escrow.findUniqueOrThrow({ where: { id } })).status }
    }

    // The cancel holds the escrow lock, not committed yet, when the lock arrives: the lock waits, then finds it cancelled.
    const first = await custodial()
    let lock!: Promise<unknown>
    await prisma.$transaction(async (tx) => {
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${first.id})::bigint)`
      await tx.trade.update({ where: { id: first.tradeId }, data: { status: 'CANCELLED', cancelledAt: new Date() } })
      lock = first.lock().then(() => 'locked', (e: { code?: string }) => e.code)
      await new Promise((r) => setTimeout(r, 700))
      expect(moved).not.toHaveBeenCalled()
    }, { timeout: 10_000 })
    expect(await lock).toBe('TRADE_CANCELLED')
    expect(moved).not.toHaveBeenCalled()
    expect(await first.status()).toBe('CREATED')

    // The lock claimed first: a cancel that arrives while the provider is moving the funds is refused.
    const second = await custodial()
    moved.mockImplementationOnce(async () => {
      await expect(second.cancel()).rejects.toThrow()
      return { txId: '0xlock', address: '0xescrow' }
    })
    await second.lock()
    expect(await second.status()).toBe('FUNDS_LOCKED')
    expect(await tradeStatus(second.tradeId)).not.toBe('CANCELLED')

    // Both at once.
    for (let i = 0; i < 5; i++) {
      moved.mockClear()
      const c = await custodial()
      const [locked, cancelled] = await Promise.allSettled([c.lock(), c.cancel()])
      expect([locked.status, cancelled.status].sort()).toEqual(['fulfilled', 'rejected'])
      expect(moved).toHaveBeenCalledTimes(locked.status === 'fulfilled' ? 1 : 0)
      expect([await c.status(), await tradeStatus(c.tradeId) === 'CANCELLED']).toEqual(locked.status === 'fulfilled' ? ['FUNDS_LOCKED', false] : ['CREATED', true])
    }
  })

  it("a trade whose deposit is recorded cannot be cancelled; one an earlier version cancelled takes no payment mark, and its buyer can still open a dispute", async () => {
    pg.requirePostgres('cancelled after lock')
    const c = await buildCooperative(deps, chain, 'cancelled-after-lock', 'none')
    await expect(cancel(c)).rejects.toThrow(/can no longer be cancelled this way/)
    expect(await tradeStatus(c.trade.id)).not.toBe('CANCELLED')

    await cancelledByAnEarlierVersion(prisma, c.trade.id)
    await expect(escrowService.markPaymentSent(c.escrow.id, c.buyer.id)).rejects.toMatchObject({ code: 'TRADE_CANCELLED', message: expect.stringMatching(/dispute/i) })
    expect((await recorded(c.escrow.id)).status).toBe('FUNDS_LOCKED')
    await disputes.getDisputeService().raiseDispute(c.trade.id, c.buyer.id, 'paid before the cancellation')
    expect((await recorded(c.escrow.id)).status).toBe('DISPUTED')
  })

  it.each(['PAYMENT_PENDING', 'DISPUTED'])("a %s escrow that never recorded its deposit gets it with its evidence, and nothing else changes", async (status) => {
    pg.requirePostgres('late deposit')
    const c = await unlocked(`late-deposit-${status}`)
    await lifecycle.claimEscrowTransition(c.escrow.id, 'CREATED', 'FUNDS_LOCKED') // a lock that stopped right after its claim
    if (status === 'DISPUTED') await disputes.getDisputeService().raiseDispute(c.trade.id, c.buyer.id, 'late deposit')
    else {
      await lifecycle.claimEscrowTransition(c.escrow.id, 'FUNDS_LOCKED', status)
      await lifecycle.emitEscrowTransition(c.escrow.id, c.trade.id, 'FUNDS_LOCKED', status, c.buyer.id, 'settlement.escrow.payment_pending')
    }
    const events = () => prisma.escrowEvent.findMany({ where: { escrowId: c.escrow.id }, orderBy: { createdAt: 'asc' }, select: { id: true } })
    const before = await events()
    expect(await recorded(c.escrow.id)).toEqual({ status, deposit: null, evidence: 0, transitions: 0 })
    await sweepRound(prisma, async () => (await recorded(c.escrow.id)).deposit !== null)
    expect(await recorded(c.escrow.id)).toEqual({ status, deposit: c.funding, evidence: 1, transitions: 0 })
    expect(await events()).toEqual(before)
  })

  it.each(['PAYMENT_PENDING', 'DISPUTED'])("a %s escrow whose deposit has no evidence gets it from the chain, and nothing else changes", async (status) => {
    pg.requirePostgres('late evidence')
    jest.spyOn(evidence, 'record').mockImplementationOnce(async () => undefined) // a lock that left no evidence
    const c = await buildCooperative(deps, chain, `late-evidence-${status}`, 'none')
    if (status === 'DISPUTED') await disputes.getDisputeService().raiseDispute(c.trade.id, c.buyer.id, 'late evidence')
    else {
      await lifecycle.claimEscrowTransition(c.escrow.id, 'FUNDS_LOCKED', status)
      await lifecycle.emitEscrowTransition(c.escrow.id, c.trade.id, 'FUNDS_LOCKED', status, c.buyer.id, 'settlement.escrow.payment_pending')
    }
    const events = () => prisma.escrowEvent.findMany({ where: { escrowId: c.escrow.id }, orderBy: { createdAt: 'asc' }, select: { id: true } })
    const before = await events()
    expect(await recorded(c.escrow.id)).toEqual({ status, deposit: c.funding, evidence: 0, transitions: 1 })
    await sweepRound(prisma, async () => (await recorded(c.escrow.id)).evidence > 0)
    expect(await recorded(c.escrow.id)).toEqual({ status, deposit: c.funding, evidence: 1, transitions: 1 })
    expect(await events()).toEqual(before)
  })

  it("a lock that stops between its writes leaves the deposit, its evidence and its transition all recorded or none", async () => {
    pg.requirePostgres('lock boundary')
    let reached!: (escrowId: string) => void
    const stopped = new Promise<string>((r) => { reached = r })
    // The process stops here: nothing after this call ever runs, not even the caller's own error handling.
    jest.spyOn(evidence, 'record').mockImplementationOnce((input: any) => { reached(input.escrowId); return new Promise(() => undefined) })
    const building = buildCooperative(deps, chain, 'lock-boundary', 'none')
    const escrowId = await Promise.race([stopped, building.then(() => { throw new Error('the lock never reached its evidence write') })])

    const findMany = prisma.escrow.findMany.bind(prisma.escrow)
    jest.spyOn(prisma.escrow, 'findMany').mockImplementation(((args: any) => findMany({ ...args, where: { AND: [args.where, { id: escrowId }] } })) as never)
    const swept = await sweep.sweepMultisigFundingReorgs()
    const row = await prisma.escrow.findUniqueOrThrow({ where: { id: escrowId } })
    const bound = row.txLockId !== null
    expect({ ...(await recorded(escrowId)), unwatched: swept.skippedNoBaseline.includes(escrowId) })
      .toEqual({ status: bound ? 'FUNDS_LOCKED' : 'CREATED', deposit: row.txLockId, evidence: bound ? 1 : 0, transitions: bound ? 1 : 0, unwatched: false })
  })

  it("a lock that stops at its transition write leaves nothing recorded", async () => {
    pg.requirePostgres('lock transition')
    const c = await unlocked('lock-transition')
    const seen = await atTransitionWrite(prisma, () => escrowService.lockFunds(c.escrow.id, c.seller.id), () => recorded(c.escrow.id))
    expect(seen).toEqual({ status: 'CREATED', deposit: null, evidence: 0, transitions: 0 })
  })
})

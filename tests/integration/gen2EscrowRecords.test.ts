// Gen-2 Taproot escrow on real PostgreSQL: creation through a committed Gen-2 pair with an exactly-zero fee policy,
// the fifth key building the policy exactly once under concurrency, arbitrators read from the signed policy version
// (never the current configuration), key material unique across escrows, and the records append-only.
import { PrismaClient } from '@prisma/client'
import { randomBytes } from 'crypto'
import nacl from 'tweetnacl'
import { HDKey } from '@scure/bip32'
import { createPostgresIntegrationHarness } from './postgresTestHarness'
import { registerTestParticipantWithKey, closeTestRedis } from './identityTestHelpers'
import { commitTradePair, acceptedEnvelopeFor } from './helpers/committedPairFixture'
import { sweepRound } from './helpers/sweepRound'

// No explorer in this lane: the amount floor (tested in gen2Floor.test.ts and on regtest) passes every amount here.
jest.mock('../../src/modules/open-settlement/gen2-floor', () => ({ ...jest.requireActual('../../src/modules/open-settlement/gen2-floor'), assertGen2AmountViable: async () => undefined }))

const TPUB = { private: 0x04358394, public: 0x043587cf }
const accountXpub = () => HDKey.fromMasterSeed(randomBytes(32), TPUB).derive("m/48'/1'/0'/2'").publicExtendedKey
const OPERATORS = ['gen2-int-op-1', 'gen2-int-op-2', 'gen2-int-op-3']

describe("gen-2 Taproot escrow records (real PostgreSQL)", () => {
  jest.setTimeout(120_000)
  const pg = createPostgresIntegrationHarness()
  let prisma: PrismaClient
  let escrowService: any, identityService: any, liquidityRouter: any, tradeService: any, gen2: any, gate: any, config: any, terms: any
  let zeroFeePolicyId: string

  beforeAll(async () => {
    Object.assign(process.env, { MOCK_ESCROW: 'false', GEN2_TAPROOT_ESCROW: 'true', MULTISIG_RELEASE_REORG_SWEEPER: 'true', MULTISIG_NETWORK: 'regtest', TRUSTED_ARBITRATORS: OPERATORS.join(',') })
    process.env.MULTISIG_SEED = process.env.MULTISIG_SEED || 'gen2-records-test-seed'
    await pg.probe()
    if (!pg.isAvailable()) return
    ;({ prisma } = require('../../src/common/database'))
    ;({ escrowService } = require('../../src/modules/open-settlement/escrow.service'))
    ;({ identityService } = require('../../src/modules/open-identity/identity.service'))
    ;({ liquidityRouter } = require('../../src/modules/open-liquidity/liquidity.service'))
    ;({ tradeService } = require('../../src/modules/open-p2p/trade.service'))
    ;({ config } = require('../../src/config'))
    gen2 = require('../../src/modules/open-settlement/gen2-escrow.service')
    gate = require('../../src/modules/open-settlement/gen2-gate')
    terms = require('../../src/modules/open-p2p/commitment-terms')
    const { intentEngine } = require('../../src/core/intent-engine'); const { OpenP2PTradeIntentHandler } = require('../../src/modules/open-p2p/intent-handler')
    intentEngine.registerHandler(OpenP2PTradeIntentHandler)
    for (const id of OPERATORS) {
      const publicKey = Buffer.from(nacl.sign.keyPair().publicKey).toString('hex')
      await prisma.user.upsert({ where: { id }, update: {}, create: { id, publicKey, displayName: 'Gen-2 Test Operator' } })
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

  async function newEscrow() {
    const seller = await registerTestParticipantWithKey(identityService, 'Seller')
    const buyer = await registerTestParticipantWithKey(identityService, 'Buyer')
    const offer = await liquidityRouter.createOffer({ userId: seller.id, asset: 'BTC', side: 'SELL', priceUsd: '60000', minAmount: '0.001', maxAmount: '0.001', paymentMethod: 'PIX' })
    const trade = await tradeService.createTrade({ offerId: offer.id, counterpartyId: buyer.id, amount: '0.001', acceptedEnvelopeId: await acceptedEnvelopeFor(prisma, seller, offer) })
    const set = await gate.currentGen2OperatorSet()
    await gate.recordGen2OperatorSet(set)
    await commitTradePair(prisma, trade.id, seller, buyer, { rail: 'MULTISIG_TAPROOT', feePolicyVersionId: zeroFeePolicyId, policy: { ...terms.gen2ArbitrationPolicy(set.digest) } })
    const escrow = await escrowService.createEscrow({ tradeId: trade.id, type: 'MULTISIG_TAPROOT', lockedAmount: '0.001', asset: 'BTC' }, seller.id)
    await prisma.trade.update({ where: { id: trade.id }, data: { escrowId: escrow.id } })
    const ids: Record<string, string> = { BUYER: buyer.id, SELLER: seller.id, ARBITER_1: OPERATORS[0], ARBITER_2: OPERATORS[1], ARBITER_3: OPERATORS[2] }
    const xpubs: Record<string, string> = Object.fromEntries(Object.keys(ids).map((r) => [r, accountXpub()]))
    const register = (role: string, as = ids[role], xpub = xpubs[role]) => gen2.registerGen2AccountKey(escrow.id, role, as, xpub)
    return { escrow, ids, xpubs, register }
  }

  it("is created as MULTISIG_TAPROOT on its Gen-2 pair, with the exactly-zero fee snapshot and no collection", async () => {
    pg.requirePostgres('creation')
    const { escrow } = await newEscrow()
    const row = await prisma.escrow.findUniqueOrThrow({ where: { id: escrow.id }, include: { commitmentPair: true } })
    expect(row.type).toBe('MULTISIG_TAPROOT')
    expect(row.commitmentPair!.rail).toBe('MULTISIG_TAPROOT')
    expect((row.commitmentPair!.policy as any).policyVersion).toMatch(/^sails-arbitration-gen2-quorum-v1\/[0-9a-f]{64}$/)
    expect(row.feePolicyVersionId).toBe(zeroFeePolicyId)
    expect(row.snapshotProtocolFeeRate!.isZero()).toBe(true)
    expect(row.snapshotFeeCollectionAddress).toBeNull()
  })

  it("B1: the last two keys registered at the same time build the policy exactly once", async () => {
    pg.requirePostgres('concurrent fifth key')
    const e = await newEscrow()
    for (const role of ['BUYER', 'SELLER', 'ARBITER_1']) await e.register(role)
    const results = await Promise.all([e.register('ARBITER_2'), e.register('ARBITER_3')])
    expect(results.filter((r: any) => r.policy !== null)).toHaveLength(1)
    expect(await prisma.gen2EscrowKey.count({ where: { escrowId: e.escrow.id } })).toBe(5)
    const policy = await prisma.gen2EscrowPolicy.findUniqueOrThrow({ where: { escrowId: e.escrow.id } })
    expect(policy.address).toMatch(/^bcrt1p/)
    expect(policy.keys).toHaveLength(6)
  })

  it("a cancelled trade registers no further key, and one whose address appears during the cancel stays open", async () => {
    pg.requirePostgres('cancel and policy')
    const cancel = (e: { escrow: { tradeId: string }; ids: Record<string, string> }) => tradeService.updateStatus(e.escrow.tradeId, 'CANCELLED', e.ids.SELLER)
    const first = await newEscrow()
    for (const role of ['BUYER', 'SELLER', 'ARBITER_1', 'ARBITER_2']) await first.register(role)
    await cancel(first)
    await expect(first.register('ARBITER_3')).rejects.toMatchObject({ code: 'TRADE_CANCELLED' })
    expect(await prisma.gen2EscrowPolicy.count({ where: { escrowId: first.escrow.id } })).toBe(0)

    const second = await newEscrow()
    for (const role of ['BUYER', 'SELLER', 'ARBITER_1', 'ARBITER_2']) await second.register(role)
    const { tradeRepository } = require('../../src/modules/open-p2p/trade-repository')
    const write = tradeRepository.transitionManually.bind(tradeRepository)
    const spy = jest.spyOn(tradeRepository, 'transitionManually').mockImplementationOnce(async (...args: unknown[]) => {
      await second.register('ARBITER_3') // the last key lands after the cancel saw no address
      return write(...args)
    })
    await expect(cancel(second)).rejects.toThrow(/address was created meanwhile/)
    spy.mockRestore()
    expect((await prisma.trade.findUniqueOrThrow({ where: { id: second.escrow.tradeId } })).status).not.toBe('CANCELLED')
  })

  it("a cancelled trade whose address is paid before every proof exists is reported for review, and an empty address is not", async () => {
    pg.requirePostgres('paid before the proofs')
    const { reconcileInterruptedLocks } = require('../../src/modules/open-settlement/escrow-settlement-reconciliation.service')
    const e = await newEscrow()
    for (const role of ['BUYER', 'SELLER', 'ARBITER_1', 'ARBITER_2', 'ARBITER_3']) await e.register(role)
    const { address } = await prisma.gen2EscrowPolicy.findUniqueOrThrow({ where: { escrowId: e.escrow.id } })
    expect(await gen2.gen2DepositAddress(e.escrow.id)).toBeNull() // not shown yet
    const realFetch = global.fetch
    let outputs: unknown[] = []
    global.fetch = (async (input: unknown) => {
      const body = String(input).includes(`/address/${address}/utxo`) ? outputs : []
      return { ok: true, status: 200, json: async () => body, text: async () => JSON.stringify(body) }
    }) as typeof fetch
    const reported = async () => {
      const report = { depositsRecovered: [], requiresManualReview: [] as Array<{ escrowId: string }>, alreadyClaimedConcurrently: [], failed: [] }
      await sweepRound(prisma, () => false, () => reconcileInterruptedLocks(report, 0))
      return report.requiresManualReview.map((r) => r.escrowId)
    }
    try {
      await tradeService.updateStatus(e.escrow.tradeId, 'CANCELLED', e.ids.SELLER)
      expect(await reported()).not.toContain(e.escrow.id)
      outputs = [{ txid: 'ab'.repeat(32), vout: 0, value: 100_000, status: { confirmed: true, block_height: 90 } }]
      expect(await reported()).toContain(e.escrow.id)
    } finally {
      global.fetch = realFetch
    }
    expect((await prisma.escrow.findUniqueOrThrow({ where: { id: e.escrow.id } })).txLockId).toBeNull()
  })

  it("an arbitrator is the operator of the signed policy version, whatever the configuration says now", async () => {
    pg.requirePostgres('arbiter from signed version')
    const e = await newEscrow()
    const saved = config.settlement.trustedArbitrators
    try {
      config.settlement.trustedArbitrators = [OPERATORS[2], OPERATORS[0], OPERATORS[1]]
      await expect(e.register('ARBITER_1', OPERATORS[2])).rejects.toThrow(/Not the ARBITER_1/)
      await e.register('ARBITER_1', OPERATORS[0])
    } finally {
      config.settlement.trustedArbitrators = saved
    }
  })

  it("the same key material never serves two escrows or roles", async () => {
    pg.requirePostgres('key reuse')
    const a = await newEscrow(), b = await newEscrow()
    await a.register('BUYER')
    await expect(b.register('BUYER', b.ids.BUYER, a.xpubs.BUYER)).rejects.toThrow(/already registered/)
    await expect(a.register('SELLER', a.ids.SELLER, a.xpubs.BUYER)).rejects.toThrow(/already registered/)
  })

  // The dispute authority point only: a funded Gen-2 escrow, a real dispute opening and the spend that executes a ruling
  // arrive with G2 (its acceptance: a dispute decided end to end in regtest). The dispute row is seeded here.
  it("dispute authority point: only the ruling key the Gen-2 pair committed (arbiterRef) passes; any other authority gets 403", async () => {
    pg.requirePostgres('dispute authority point')
    const { getDisputeService } = require('../../src/modules/open-settlement/dispute.service')
    // The fixture's ruling key is deterministic: reuse the user that already holds it (publicKey is unique).
    const authority = async (id: string, publicKey: string) =>
      (await prisma.user.findUnique({ where: { publicKey } }) ?? await prisma.user.create({ data: { id, publicKey, displayName: 'Gen-2 Test Authority' } })).id
    // The arbitrator is chosen once the pair's arbiterRef is known.
    const disputeFor = async (arbiterFor: (arbiterRef: string) => Promise<string>) => {
      const e = await newEscrow()
      const row = await prisma.escrow.findUniqueOrThrow({ where: { id: e.escrow.id }, include: { commitmentPair: true } })
      await prisma.escrow.update({ where: { id: row.id }, data: { txLockId: randomBytes(32).toString('hex'), txLockVout: 0 } }) // a v2 decision names it
      const arbiterId = await arbiterFor((row.commitmentPair!.arbitration as any).arbiterRef as string)
      const d = await prisma.dispute.create({ data: { tradeId: row.tradeId, escrowId: row.id, openedBy: e.ids.BUYER, reason: 'gen-2 authority point', arbiterId } })
      return { disputeId: d.id, arbiterId }
    }
    const resolve = (disputeId: string, arbiterId: string) =>
      getDisputeService().resolveDispute(disputeId, arbiterId, 'RELEASE', undefined, undefined, undefined, 'ab'.repeat(32), new Date().toISOString(), 2)
    const committed = /ruling key is not the arbiter key committed/

    const tag = () => randomBytes(4).toString('hex')
    const other = await disputeFor(() => authority(`gen2-int-other-${tag()}`, Buffer.from(nacl.sign.keyPair().publicKey).toString('hex')))
    await expect(resolve(other.disputeId, other.arbiterId)).rejects.toMatchObject({ statusCode: 403, message: expect.stringMatching(committed) })

    const ruler = await disputeFor((arbiterRef) => authority(`gen2-int-ruler-${tag()}`, arbiterRef))
    const outcome = await resolve(ruler.disputeId, ruler.arbiterId).then(() => 'resolved', (err: any) => String(err?.message))
    expect(outcome).not.toMatch(committed) // past the authority point (this decision's signature is a placeholder)
  })

  it("a Gen-2 dispute opens with the pair's ruling-key holder as arbiter; a v2 decision for its funding outpoint is recorded and moves nothing", async () => {
    pg.requirePostgres('gen-2 dispute opening')
    const { getDisputeService } = require('../../src/modules/open-settlement/dispute.service')
    const { signAuthorityDecision } = require('../../src/modules/open-settlement/arbitration-authority')
    const e = await newEscrow()
    const row = await prisma.escrow.findUniqueOrThrow({ where: { id: e.escrow.id }, include: { commitmentPair: true } })
    const arbiterRef = (row.commitmentPair!.arbitration as any).arbiterRef as string
    const ruling = nacl.sign.keyPair.fromSeed(new Uint8Array(32).fill(0x53)) // the fixture's deterministic ruling key
    expect(Buffer.from(ruling.publicKey).toString('hex')).toBe(arbiterRef)
    const ruler = (await prisma.user.findUnique({ where: { publicKey: arbiterRef } })) ?? (await prisma.user.create({ data: { id: `gen2-int-ruler-${randomBytes(4).toString('hex')}`, publicKey: arbiterRef, displayName: 'Gen-2 Test Authority' } }))
    const txLockId = randomBytes(32).toString('hex')
    await prisma.escrow.update({ where: { id: row.id }, data: { status: 'FUNDS_LOCKED', txLockId, txLockVout: 1, fundedAmount: '0.001' } })

    const dispute = await getDisputeService().raiseDispute(row.tradeId, e.ids.BUYER, 'gen-2 dispute opening')
    expect(dispute.arbiterId).toBe(ruler.id) // in the opening transaction; never drawn from the provider
    expect((await prisma.escrow.findUniqueOrThrow({ where: { id: row.id } })).status).toBe('DISPUTED')

    const issuedAt = new Date().toISOString()
    const decide = (outpoint: string) => signAuthorityDecision({ disputeId: dispute.id, escrowId: row.id, appealRound: 0, authorityId: ruler.id, outcome: 'RELEASE', buyerBps: null, issuedAt, version: 2, outpoint }, ruling.secretKey)
    const resolve = (sig: string, ruling2: string = 'RELEASE') => getDisputeService().resolveDispute(dispute.id, ruler.id, ruling2, undefined, undefined, ruling2 === 'SPLIT' ? 5000 : undefined, sig, issuedAt, 2)
    await expect(resolve(decide(`${txLockId}:0`))).rejects.toMatchObject({ statusCode: 403 }) // a decision for another outpoint
    await expect(resolve(decide(`${txLockId}:1`), 'SPLIT')).rejects.toThrow(/no split path/)
    const resolved = await resolve(decide(`${txLockId}:1`))
    expect(resolved).toMatchObject({ status: 'RESOLVED', ruling: 'RELEASE', resolution: 'RULING', authorityDecisionVersion: 2 })
    const after = await prisma.escrow.findUniqueOrThrow({ where: { id: row.id } })
    expect(after.status).toBe('DISPUTED') // the spend (favoured party + 2 of 3 operators) moves the funds later
    expect(after.txReleaseId).toBeNull()
  })

  it("the buyer marks the payment only once both parties authorized a payout address for the funded outpoint; otherwise 409, nothing written, and a dispute still opens", async () => {
    pg.requirePostgres('payment mark needs both payout addresses')
    const { getDisputeService } = require('../../src/modules/open-settlement/dispute.service')
    const fund = async (e: Awaited<ReturnType<typeof newEscrow>>) => {
      const txLockId = randomBytes(32).toString('hex')
      await prisma.escrow.update({ where: { id: e.escrow.id }, data: { status: 'FUNDS_LOCKED', txLockId, txLockVout: 1, fundedAmount: '0.001' } })
      await prisma.escrowFundingEvidence.create({ data: { escrowId: e.escrow.id, kind: 'OBSERVED_CONFIRMED', txid: txLockId, vout: 1, amountSats: 100_000n } })
      return txLockId
    }
    const authorize = (escrowId: string, role: string, fundingTxid: string, fundingVout: number) =>
      prisma.gen2DestinationAuthorization.create({ data: { escrowId, role, fundingTxid, fundingVout, address: 'bcrt1q6rz28mcfaxtmd6v789l9rrlrusdprr9pz3cppk', signature: 'cd'.repeat(64) } })
    const refusedUnchanged = async (escrowId: string, buyerId: string) => {
      const events = await prisma.escrowEvent.count({ where: { escrowId } })
      await expect(escrowService.markPaymentSent(escrowId, buyerId)).rejects.toMatchObject({ statusCode: 409, code: 'GEN2_PAYOUT_ADDRESSES_REQUIRED' })
      expect((await prisma.escrow.findUniqueOrThrow({ where: { id: escrowId } })).status).toBe('FUNDS_LOCKED')
      expect(await prisma.escrowEvent.count({ where: { escrowId } })).toBe(events)
    }

    // None, then only the seller's, then the buyer's for ANOTHER outpoint of the same transaction: refused each time.
    const a = await newEscrow()
    const txA = await fund(a)
    await refusedUnchanged(a.escrow.id, a.ids.BUYER)
    await authorize(a.escrow.id, 'SELLER', txA, 1)
    await refusedUnchanged(a.escrow.id, a.ids.BUYER)
    await authorize(a.escrow.id, 'BUYER', txA, 0)
    await refusedUnchanged(a.escrow.id, a.ids.BUYER)
    // The buyer held back here can still open a dispute.
    await getDisputeService().raiseDispute(a.escrow.tradeId, a.ids.BUYER, 'payment mark held back')
    expect((await prisma.escrow.findUniqueOrThrow({ where: { id: a.escrow.id } })).status).toBe('DISPUTED')

    // Both parties for the funded outpoint: the mark is recorded.
    const b = await newEscrow()
    const txB = await fund(b)
    await authorize(b.escrow.id, 'SELLER', txB, 1)
    await authorize(b.escrow.id, 'BUYER', txB, 1)
    await escrowService.markPaymentSent(b.escrow.id, b.ids.BUYER)
    expect((await prisma.escrow.findUniqueOrThrow({ where: { id: b.escrow.id } })).status).toBe('PAYMENT_PENDING')
  })

  it("a buyer who signed the cooperative refund of the funded deposit cannot mark the payment: 409, nothing written; the seller's signature alone does not block it", async () => {
    pg.requirePostgres('refund signed blocks the mark')
    const { Psbt } = require('bitcoinjs-lib')
    const ready = async () => {
      const e = await newEscrow()
      const txLockId = randomBytes(32).toString('hex')
      await prisma.escrow.update({ where: { id: e.escrow.id }, data: { status: 'FUNDS_LOCKED', txLockId, txLockVout: 1, fundedAmount: '0.001' } })
      await prisma.escrowFundingEvidence.create({ data: { escrowId: e.escrow.id, kind: 'OBSERVED_CONFIRMED', txid: txLockId, vout: 1, amountSats: 100_000n } })
      for (const role of ['BUYER', 'SELLER']) {
        await prisma.gen2DestinationAuthorization.create({ data: { escrowId: e.escrow.id, role, fundingTxid: txLockId, fundingVout: 1, address: 'bcrt1q6rz28mcfaxtmd6v789l9rrlrusdprr9pz3cppk', signature: 'cd'.repeat(64) } })
      }
      // The refund plan of THIS deposit (its PSBT spends txLockId:1), as the node records it.
      const psbt = new Psbt(); psbt.addInput({ hash: txLockId, index: 1 })
      const txid = randomBytes(32).toString('hex')
      await prisma.gen2SpendPlan.create({ data: { escrowId: e.escrow.id, kind: 'REFUND', path: 'BILATERAL', payee: 'SELLER', address: 'bcrt1q6rz28mcfaxtmd6v789l9rrlrusdprr9pz3cppk', valueSats: 90_000n, feeSats: 10_000n, maxFeeRateSatPerVb: 5, txid, psbt: psbt.toBase64() } })
      const sign = (role: string) => prisma.gen2SpendSignature.create({ data: { escrowId: e.escrow.id, txid, path: 'BILATERAL', role, pubkey: randomBytes(32).toString('hex'), signature: randomBytes(64).toString('hex') } })
      return { e, sign }
    }
    // The buyer signed: refused with its own code, nothing written, no event.
    const a = await ready()
    await a.sign('BUYER')
    const events = await prisma.escrowEvent.count({ where: { escrowId: a.e.escrow.id } })
    await expect(escrowService.markPaymentSent(a.e.escrow.id, a.e.ids.BUYER)).rejects.toMatchObject({ statusCode: 409, code: 'GEN2_REFUND_SIGNED_BY_BUYER' })
    expect((await prisma.escrow.findUniqueOrThrow({ where: { id: a.e.escrow.id } })).status).toBe('FUNDS_LOCKED')
    expect(await prisma.escrowEvent.count({ where: { escrowId: a.e.escrow.id } })).toBe(events)
    // Only the seller signed: the mark is recorded.
    const b = await ready()
    await b.sign('SELLER')
    await escrowService.markPaymentSent(b.e.escrow.id, b.e.ids.BUYER)
    expect((await prisma.escrow.findUniqueOrThrow({ where: { id: b.e.escrow.id } })).status).toBe('PAYMENT_PENDING')
  })

  it("the records are append-only and their CHECKs hold (operator possession, write-once destination, spend plan, signatures and the one spend)", async () => {
    pg.requirePostgres('append-only')
    const e = await newEscrow()
    await e.register('BUYER')
    const key = await prisma.gen2EscrowKey.findFirstOrThrow({ where: { escrowId: e.escrow.id } })
    await expect(prisma.gen2EscrowKey.update({ where: { id: key.id }, data: { participantId: 'someone-else' } })).rejects.toThrow()
    await expect(prisma.gen2EscrowKey.delete({ where: { id: key.id } })).rejects.toThrow()
    const set = await prisma.gen2OperatorSet.findFirstOrThrow()
    await expect(prisma.gen2OperatorSet.update({ where: { digest: set.digest }, data: { operatorIds: ['x', 'y', 'z'] } })).rejects.toThrow()
    // Operators prove possession too; any other role is refused by the CHECK. A possession is never rewritten.
    const op = await prisma.gen2KeyPossession.create({ data: { escrowId: e.escrow.id, role: 'ARBITER_1', challenge: randomBytes(32).toString('hex'), signature: 's' } })
    await expect(prisma.gen2KeyPossession.create({ data: { escrowId: e.escrow.id, role: 'ARBITER_4', challenge: randomBytes(32).toString('hex'), signature: 's' } })).rejects.toThrow()
    await expect(prisma.gen2KeyPossession.update({ where: { id: op.id }, data: { signature: 't' } })).rejects.toThrow()
    // A payout destination is write-once per party, for a party role only, with a well-formed outpoint and signature.
    const dest = { escrowId: e.escrow.id, role: 'SELLER', fundingTxid: 'ab'.repeat(32), fundingVout: 1, address: 'bcrt1q6rz28mcfaxtmd6v789l9rrlrusdprr9pz3cppk', signature: 'cd'.repeat(64) }
    const row = await prisma.gen2DestinationAuthorization.create({ data: dest })
    await expect(prisma.gen2DestinationAuthorization.create({ data: { ...dest, address: 'bcrt1qw508d6qejxtdg4y5r3zarvary0c5xw7kygt080' } })).rejects.toThrow()
    await expect(prisma.gen2DestinationAuthorization.update({ where: { id: row.id }, data: { address: 'bcrt1qw508d6qejxtdg4y5r3zarvary0c5xw7kygt080' } })).rejects.toThrow()
    await expect(prisma.gen2DestinationAuthorization.delete({ where: { id: row.id } })).rejects.toThrow()
    for (const bad of [{ role: 'ARBITER_1' }, { role: 'BUYER', fundingTxid: 'AB'.repeat(32) }, { role: 'BUYER', fundingVout: -1 }, { role: 'BUYER', signature: 'x' }]) {
      await expect(prisma.gen2DestinationAuthorization.create({ data: { ...dest, ...bad } })).rejects.toThrow()
    }
    // A spend signature is recorded once per role, path and transaction and never rewritten or removed.
    const sig = { escrowId: e.escrow.id, txid: 'ef'.repeat(32), path: 'SELLER_WITH_QUORUM', role: 'ARBITER_2', pubkey: '12'.repeat(32), signature: '34'.repeat(64) }
    const sigRow = await prisma.gen2SpendSignature.create({ data: sig })
    await expect(prisma.gen2SpendSignature.create({ data: { ...sig, signature: '56'.repeat(64) } })).rejects.toThrow()
    // Two paths can give the same transaction id (the txid has no witness): a role that signed one still records the other.
    const party = { ...sig, role: 'SELLER', path: 'BILATERAL' }
    await prisma.gen2SpendSignature.create({ data: party })
    await expect(prisma.gen2SpendSignature.create({ data: { ...party, path: 'SELLER_WITH_QUORUM', signature: '78'.repeat(64) } })).resolves.toMatchObject({ path: 'SELLER_WITH_QUORUM', role: 'SELLER' })
    await expect(prisma.gen2SpendSignature.create({ data: { ...party, signature: '56'.repeat(64) } })).rejects.toThrow()
    await expect(prisma.gen2SpendSignature.update({ where: { id: sigRow.id }, data: { signature: '56'.repeat(64) } })).rejects.toThrow()
    await expect(prisma.gen2SpendSignature.delete({ where: { id: sigRow.id } })).rejects.toThrow()
    for (const bad of [{ path: 'SPLIT' }, { role: 'ARBITER_4' }, { txid: 'EF'.repeat(32) }, { signature: '34'.repeat(65) }]) {
      await expect(prisma.gen2SpendSignature.create({ data: { ...sig, role: 'ARBITER_1', ...bad } })).rejects.toThrow()
    }
    // The plan is recorded once per (escrow, path, kind); the escrow's complete spend once per escrow; neither is rewritten.
    const plan = { escrowId: e.escrow.id, kind: 'REFUND', path: 'SELLER_WITH_QUORUM', payee: 'SELLER', address: dest.address, valueSats: 90_000n, feeSats: 10_000n, maxFeeRateSatPerVb: 50, txid: 'ef'.repeat(32), psbt: 'cHNidP8B' }
    const planRow = await prisma.gen2SpendPlan.create({ data: plan })
    await expect(prisma.gen2SpendPlan.create({ data: { ...plan, valueSats: 89_000n } })).rejects.toThrow()
    await expect(prisma.gen2SpendPlan.update({ where: { id: planRow.id }, data: { maxFeeRateSatPerVb: 2 } })).rejects.toThrow()
    await expect(prisma.gen2SpendPlan.delete({ where: { id: planRow.id } })).rejects.toThrow()
    for (const bad of [{ payee: 'BUYER' }, { kind: 'SPLIT' }, { feeSats: 0n }, { txid: 'x' }]) {
      await expect(prisma.gen2SpendPlan.create({ data: { ...plan, path: 'BILATERAL', ...bad } })).rejects.toThrow()
    }
    const spent = await prisma.gen2SpendBroadcast.create({ data: { escrowId: e.escrow.id, planId: planRow.id, txid: plan.txid, rawHex: '0200' } })
    const otherPlan = await prisma.gen2SpendPlan.create({ data: { ...plan, kind: 'RELEASE', path: 'BILATERAL', payee: 'BUYER' } })
    await expect(prisma.gen2SpendBroadcast.create({ data: { escrowId: e.escrow.id, planId: otherPlan.id, txid: '12'.repeat(32), rawHex: '0200' } })).rejects.toThrow() // one spend per outpoint
    await expect(prisma.gen2SpendBroadcast.update({ where: { id: spent.id }, data: { rawHex: '0300' } })).rejects.toThrow()
    await expect(prisma.gen2SpendBroadcast.delete({ where: { id: spent.id } })).rejects.toThrow()
    // With its refund recorded, the escrow cannot move to PAYMENT_PENDING (from which that refund could not complete).
    await prisma.escrow.update({ where: { id: e.escrow.id }, data: { status: 'FUNDS_LOCKED' } })
    await prisma.escrowFundingEvidence.create({ data: { escrowId: e.escrow.id, kind: 'OBSERVED_CONFIRMED', txid: dest.fundingTxid, vout: dest.fundingVout, amountSats: 100_000n } })
    await expect(escrowService.markPaymentSent(e.escrow.id, e.ids.BUYER)).rejects.toThrow(/already has a complete spend recorded/)
    expect((await prisma.escrow.findUniqueOrThrow({ where: { id: e.escrow.id } })).status).toBe('FUNDS_LOCKED')
  })

  it("the recovery-file record is one per party role, well-formed, and never rewritten or removed", async () => {
    pg.requirePostgres('append-only')
    const e = await newEscrow()
    const rec = { escrowId: e.escrow.id, role: 'BUYER', fundingTxid: 'ab'.repeat(32), fundingVout: 0 }
    const row = await prisma.gen2RecoveryFileRecord.create({ data: rec })
    await expect(prisma.gen2RecoveryFileRecord.create({ data: rec })).rejects.toThrow() // one per (escrow, role)
    await expect(prisma.gen2RecoveryFileRecord.update({ where: { id: row.id }, data: { fundingVout: 1 } })).rejects.toThrow()
    await expect(prisma.gen2RecoveryFileRecord.delete({ where: { id: row.id } })).rejects.toThrow()
    for (const bad of [{ role: 'ARBITER_1' }, { role: 'SELLER', fundingTxid: 'AB'.repeat(32) }, { role: 'SELLER', fundingVout: -1 }]) {
      await expect(prisma.gen2RecoveryFileRecord.create({ data: { ...rec, ...bad } })).rejects.toThrow()
    }
    expect(await prisma.gen2RecoveryFileRecord.count({ where: { escrowId: e.escrow.id } })).toBe(1)
  })
})

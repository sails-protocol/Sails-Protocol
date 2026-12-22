// Party-signed payout destinations and the authority decision v2 on new MULTISIG escrows (real PostgreSQL, real
// services). A new escrow gets no deposit address until both parties submitted their key with a signed record; a
// record never changes; a dispute on it resolves only with a decision v2 bound to its funding outpoint, and the ruling
// pays the signed destination, never the PayoutAddress. An escrow without the flag keeps today's flow (decision v1).
import { PrismaClient } from '@prisma/client'
import nacl from 'tweetnacl'
import { createHash } from 'crypto'
import { createPostgresIntegrationHarness } from './postgresTestHarness'
import { registerTestParticipantWithKey, closeTestRedis } from './identityTestHelpers'
import { commitTradePair, acceptedEnvelopeFor } from './helpers/committedPairFixture'
import { MULTISIG_CAPABILITY_PROFILE_V1 } from '@satsails/p2p-schemas'
import { participantKeys, testnetAddress } from './pendingRoundLifecycleHarness'
import { signPayoutDestination } from '../../packages/sails-sdk/src/modules/payout-destination'
import type { AuthorityDecisionPayload } from '../../src/modules/open-settlement/arbitration-authority'
import { insertGen1Escrow } from './helpers/gen1EscrowFixture' // new Gen-1 creation is closed by code: an existing Gen-1 escrow row

describe('party-signed payout destinations and decision v2 on new MULTISIG escrows (real PostgreSQL)', () => {
  jest.setTimeout(120_000)
  const pg = createPostgresIntegrationHarness()
  let prisma: PrismaClient
  let escrowService: any, identityService: any, liquidityRouter: any, tradeService: any, getDisputeService: any, payoutAddressService: any
  let signAuthorityDecision: typeof import('../../src/modules/open-settlement/arbitration-authority').signAuthorityDecision
  let realFetch: typeof fetch
  let config: any
  const ARBITER_ID = 'payout-records-test-arbiter'
  const arbiter = nacl.sign.keyPair()

  beforeAll(async () => {
    process.env.MOCK_ESCROW = 'false'
    process.env.MULTISIG_SEED = process.env.MULTISIG_SEED || 'payout-records-test-seed'
    process.env.TRUSTED_ARBITRATORS = ARBITER_ID
    await pg.probe()
    if (!pg.isAvailable()) return
    ;({ prisma } = require('../../src/common/database'))
    ;({ escrowService } = require('../../src/modules/open-settlement/escrow.service'))
    ;({ identityService } = require('../../src/modules/open-identity/identity.service'))
    ;({ liquidityRouter } = require('../../src/modules/open-liquidity/liquidity.service'))
    ;({ tradeService } = require('../../src/modules/open-p2p/trade.service'))
    ;({ getDisputeService } = require('../../src/modules/open-settlement/dispute.service'))
    ;({ payoutAddressService } = require('../../src/modules/open-settlement/payout-address.service'))
    ;({ signAuthorityDecision } = require('../../src/modules/open-settlement/arbitration-authority'))
    ;({ config } = require('../../src/config'))
    config.features.payoutRecordsOptional = false // this suite exercises the required records
    const { intentEngine } = require('../../src/core/intent-engine'); const { OpenP2PTradeIntentHandler } = require('../../src/modules/open-p2p/intent-handler')
    intentEngine.registerHandler(OpenP2PTradeIntentHandler)
    const publicKey = Buffer.from(arbiter.publicKey).toString('hex')
    await prisma.user.upsert({ where: { id: ARBITER_ID }, update: { publicKey }, create: { id: ARBITER_ID, publicKey, displayName: 'Payout Records Test Arbiter' } })
  })
  afterAll(async () => {
    if (prisma) await prisma.$disconnect()
    await closeTestRedis()
  })
  beforeEach(() => { realFetch = global.fetch })
  afterEach(() => { global.fetch = realFetch; if (config) config.features.payoutRecordsOptional = false })

  async function newEscrow(label: string) {
    const seller = await registerTestParticipantWithKey(identityService, 'Seller')
    const buyer = await registerTestParticipantWithKey(identityService, 'Buyer')
    const offer = await liquidityRouter.createOffer({ userId: seller.id, asset: 'BTC', side: 'SELL', priceUsd: '60000', minAmount: '0.001', maxAmount: '0.001', paymentMethod: 'OTHER' })
    const trade = await tradeService.createTrade({ offerId: offer.id, counterpartyId: buyer.id, amount: '0.001', acceptedEnvelopeId: await acceptedEnvelopeFor(prisma, seller, offer) })
    await commitTradePair(prisma, trade.id, seller, buyer)
    const escrow = await insertGen1Escrow(prisma, { tradeId: trade.id, lockedAmount: '0.001' })
    await prisma.trade.update({ where: { id: trade.id }, data: { escrowId: escrow.id } })
    const pair = await prisma.commitmentPair.findUniqueOrThrow({ where: { id: escrow.commitmentPairId! } })
    const keys = participantKeys()
    const dest = { BUYER: testnetAddress(`records-${label}-${escrow.id}-buyer`), SELLER: testnetAddress(`records-${label}-${escrow.id}-seller`) }
    const record = (role: 'BUYER' | 'SELLER', over: { escrowId?: string; destination?: string; network?: 'testnet' | 'mainnet' | 'regtest'; key?: Uint8Array } = {}) => {
      const destination = over.destination ?? dest[role]
      const network = over.network ?? 'testnet'
      const signature = signPayoutDestination(
        { commitmentDigest: pair.commitmentDigest, escrowId: over.escrowId ?? escrow.id, role, destination, network },
        over.key ?? (role === 'BUYER' ? keys.buyerKey : keys.sellerKey).privateKey!,
      )
      return { destination, network, signature }
    }
    return { escrow, trade, buyer, seller, keys, dest, record }
  }
  type E = Awaited<ReturnType<typeof newEscrow>>
  const submitBuyer = (e: E, rec?: unknown) => escrowService.submitParticipantKey(e.escrow.id, e.buyer.id, e.keys.BUYER_PUBKEY, MULTISIG_CAPABILITY_PROFILE_V1, rec)
  const submitSeller = (e: E, rec?: unknown) => escrowService.submitParticipantKey(e.escrow.id, e.seller.id, e.keys.SELLER_PUBKEY, MULTISIG_CAPABILITY_PROFILE_V1, rec)
  const outcome = (p: Promise<unknown>) => p.then(() => 'ok', (err: any) => ({ name: err.constructor?.name, code: err.code, statusCode: err.statusCode }))
  const row = (e: E) => prisma.escrow.findUniqueOrThrow({ where: { id: e.escrow.id } })
  const records = (e: E) => prisma.escrowPayoutDestination.findMany({ where: { escrowId: e.escrow.id } })

  async function disputed(label: string) {
    const f = await funded(label)
    const dispute = await getDisputeService().raiseDispute(f.trade.id, f.buyer.id, `payout records — ${label}`)
    return { ...f, disputeId: dispute.id as string }
  }

  async function funded(label: string) {
    const e = await newEscrow(label)
    await submitBuyer(e, e.record('BUYER'))
    await submitSeller(e, e.record('SELLER'))
    const txid = createHash('sha256').update(`records-${label}-${Date.now()}-${Math.random()}`).digest('hex')
    global.fetch = jest.fn(async (url: string) => {
      if (url.includes('/blocks/tip/height')) return { ok: true, text: async () => '100' } as any
      if (url.includes(`/tx/${txid}/status`)) return { ok: true, json: async () => ({ confirmed: true, block_height: 100 }) } as any
      if (url.includes('/fee-estimates')) return { ok: true, json: async () => ({ '3': 5 }) } as any
      return { ok: true, json: async () => [{ txid, vout: 0, value: 100_000, status: { confirmed: true } }] } as any
    }) as any
    await escrowService.lockFunds(e.escrow.id, e.seller.id)
    return { ...e, txid }
  }
  const sign = (escrowId: string, disputeId: string, over: Partial<AuthorityDecisionPayload> = {}) => {
    const payload: AuthorityDecisionPayload = {
      disputeId, escrowId, appealRound: 0, authorityId: ARBITER_ID, outcome: 'RELEASE', buyerBps: null, issuedAt: new Date().toISOString(), ...over,
    }
    return { signature: signAuthorityDecision(payload, arbiter.secretKey), issuedAt: payload.issuedAt }
  }
  const resolve = (d: { disputeId: string }, s: { signature: string; issuedAt: string }, version?: 2) =>
    getDisputeService().resolveDispute(d.disputeId, ARBITER_ID, 'RELEASE', undefined, undefined, undefined, s.signature, s.issuedAt, version)

  it("a new MULTISIG escrow requires the records; the database flag is write-once", async () => {
    pg.requirePostgres('flag')
    const e = await newEscrow('flag')
    expect((await row(e)).payoutRecordsRequired).toBe(true)
    await expect(prisma.escrow.update({ where: { id: e.escrow.id }, data: { payoutRecordsRequired: false } })).rejects.toThrow(/fixed at creation/)
  })

  it("a key without its signed destination is refused and nothing is stored (PAYOUT_DESTINATION_REQUIRED)", async () => {
    pg.requirePostgres('record required')
    const e = await newEscrow('required')
    expect(await outcome(submitBuyer(e))).toMatchObject({ code: 'PAYOUT_DESTINATION_REQUIRED', statusCode: 400 })
    expect(await prisma.escrowParticipantKey.count({ where: { escrowId: e.escrow.id, role: 'buyer' } })).toBe(0)
    expect(await records(e)).toHaveLength(0)
  })

  it("no deposit address until both parties' records exist; then both records are readable with the escrow", async () => {
    pg.requirePostgres('address after records')
    const e = await newEscrow('address')
    await submitBuyer(e, e.record('BUYER'))
    expect((await row(e)).multisigAddr).toBeNull()
    await submitSeller(e, e.record('SELLER'))
    expect((await row(e)).multisigAddr).toBeTruthy()
    const { escrowRepository } = require('../../src/modules/open-settlement/escrow-repository')
    const read = await escrowRepository.findByIdWithDetails(e.escrow.id)
    expect(read.payoutDestinations.map((r: any) => [r.role, r.destination]).sort()).toEqual([['BUYER', e.dest.BUYER], ['SELLER', e.dest.SELLER]])
    expect(read.commitmentPair.commitmentDigest).toMatch(/^[0-9a-f]{64}$/)
  })

  it.each([
    ["signed by another key", (e: E) => e.record('BUYER', { key: e.keys.sellerKey.privateKey! }), 'PAYOUT_DESTINATION_INVALID'],
    ["signed for the other role", (e: E) => e.record('SELLER', { destination: e.dest.BUYER }), 'PAYOUT_DESTINATION_INVALID'],
    ["signed for another escrow", (e: E) => e.record('BUYER', { escrowId: 'another-escrow' }), 'PAYOUT_DESTINATION_INVALID'],
    ["for another network", (e: E) => e.record('BUYER', { network: 'mainnet', destination: 'bc1qw508d6qejxtdg4y5r3zarvary0c5xw7kv8f3t4' }), 'PAYOUT_NETWORK_MISMATCH'],
    ["a destination of another network", (e: E) => e.record('BUYER', { destination: 'bc1qw508d6qejxtdg4y5r3zarvary0c5xw7kv8f3t4' }), 'PAYOUT_DESTINATION_INVALID'],
  ])("a record %s is refused (%s)", async (_label, build, code) => {
    pg.requirePostgres('record checks')
    const e = await newEscrow('checks')
    expect(await outcome(submitBuyer(e, build(e)))).toMatchObject({ code, statusCode: 400 })
    expect(await records(e)).toHaveLength(0)
  })

  it("an identical resubmission writes nothing; another destination for the same key is refused (409); records are immutable", async () => {
    pg.requirePostgres('no swap')
    const e = await newEscrow('swap')
    const rec = e.record('BUYER')
    await submitBuyer(e, rec)
    await submitBuyer(e, rec)
    expect(await records(e)).toHaveLength(1)
    const swapped = e.record('BUYER', { destination: testnetAddress(`records-swap-${e.escrow.id}-attacker`) })
    expect(await outcome(submitBuyer(e, swapped))).toMatchObject({ code: 'PAYOUT_DESTINATION_ALREADY_RECORDED', statusCode: 409 })
    const [stored] = await records(e)
    expect(stored.destination).toBe(e.dest.BUYER)
    await expect(prisma.escrowPayoutDestination.update({ where: { id: stored.id }, data: { destination: swapped.destination } })).rejects.toThrow()
    await expect(prisma.escrowPayoutDestination.delete({ where: { id: stored.id } })).rejects.toThrow()
  })

  it("resolve on a new escrow refuses a decision v1, a non-canonical issuedAt, and a decision for another outpoint (no fallback)", async () => {
    pg.requirePostgres('resolve v2 refusals')
    const d = await disputed('refusals')
    expect(await outcome(resolve(d, sign(d.escrow.id, d.disputeId)))).toMatchObject({ name: 'ValidationError' })
    const nonCanonical = new Date().toISOString().replace(/\.\d{3}Z$/, 'Z')
    expect(await outcome(resolve(d, { ...sign(d.escrow.id, d.disputeId), issuedAt: nonCanonical }, 2))).toMatchObject({ name: 'ValidationError' })
    const otherOutpoint = sign(d.escrow.id, d.disputeId, { version: 2, outpoint: `${'ee'.repeat(32)}:0` })
    expect(await outcome(resolve(d, otherOutpoint, 2))).toMatchObject({ name: 'ForbiddenError' })
    expect((await prisma.dispute.findUniqueOrThrow({ where: { id: d.disputeId } })).status).not.toBe('RESOLVED')
    expect(await prisma.escrowPendingTransaction.findUnique({ where: { escrowId: d.escrow.id } })).toBeNull()
  })

  it("a decision v2 for the escrow's outpoint resolves and the ruling pays the signed destination, never the PayoutAddress", async () => {
    pg.requirePostgres('resolve v2')
    const d = await disputed('v2')
    await payoutAddressService.setPayoutAddress(d.buyer.id, 'BTC', testnetAddress(`records-v2-${d.escrow.id}-payout-address`))
    const s = sign(d.escrow.id, d.disputeId, { version: 2, outpoint: `${d.txid}:0` })
    await resolve(d, s, 2)
    const dispute = await prisma.dispute.findUniqueOrThrow({ where: { id: d.disputeId } })
    expect(dispute.status).toBe('RESOLVED')
    expect(dispute.authorityDecisionVersion).toBe(2)
    const pending = await prisma.escrowPendingTransaction.findUnique({ where: { escrowId: d.escrow.id } })
    expect(pending!.toAddress).toBe(d.dest.BUYER)
  })

  it("an escrow without the flag keeps today's flow: no record needed, decision v1 resolves, a decision v2 is refused", async () => {
    pg.requirePostgres('legacy unchanged')
    config.features.payoutRecordsOptional = true
    const d = await disputed('legacy') // the records it submits are ignored for an escrow without the flag
    expect((await row(d)).payoutRecordsRequired).toBe(false)
    expect(await records(d)).toHaveLength(0)
    const v2 = sign(d.escrow.id, d.disputeId, { version: 2, outpoint: `${d.txid}:0` })
    expect(await outcome(resolve(d, v2, 2))).toMatchObject({ name: 'ValidationError' })
    const payoutAddress = testnetAddress(`records-legacy-${d.escrow.id}-payout-address`)
    await payoutAddressService.setPayoutAddress(d.buyer.id, 'BTC', payoutAddress)
    await resolve(d, sign(d.escrow.id, d.disputeId))
    const dispute = await prisma.dispute.findUniqueOrThrow({ where: { id: d.disputeId } })
    expect(dispute.status).toBe('RESOLVED')
    expect(dispute.authorityDecisionVersion).toBeNull()
    expect((await prisma.escrowPendingTransaction.findUnique({ where: { escrowId: d.escrow.id } }))!.toAddress).toBe(payoutAddress)
  })

  describe("release, refund and split pay the signed destination, never the PayoutAddress", () => {
    const pendingTx = () => require('../../src/modules/open-settlement/escrow-pending-tx')
    const pending = (f: { escrow: { id: string } }) => prisma.escrowPendingTransaction.findUniqueOrThrow({ where: { escrowId: f.escrow.id } })
    // The registration changed after the records were signed: it must not be paid.
    const rotate = async (f: Awaited<ReturnType<typeof funded>>) => {
      await payoutAddressService.setPayoutAddress(f.buyer.id, 'BTC', testnetAddress(`records-coop-${f.escrow.id}-buyer-registered`))
      await payoutAddressService.setPayoutAddress(f.seller.id, 'BTC', testnetAddress(`records-coop-${f.escrow.id}-seller-registered`))
    }

    it("release pays the buyer's signed destination after the registration changed; a divergent destination is refused", async () => {
      pg.requirePostgres('cooperative release')
      const f = await funded('coop-release'); await rotate(f)
      await escrowService.markPaymentSent(f.escrow.id, f.buyer.id)
      expect(await outcome(pendingTx().initiateRelease(f.escrow.id, testnetAddress(`records-coop-${f.escrow.id}-other`), f.seller.id)))
        .toMatchObject({ code: 'PAYOUT_DESTINATION_MISMATCH', statusCode: 409 })
      await pendingTx().initiateRelease(f.escrow.id, undefined, f.seller.id)
      expect((await pending(f)).toAddress).toBe(f.dest.BUYER)
    })

    it("refund pays the seller's signed destination after the registration changed; a divergent destination is refused", async () => {
      pg.requirePostgres('cooperative refund')
      const f = await funded('coop-refund'); await rotate(f)
      expect(await outcome(pendingTx().initiateRefund(f.escrow.id, f.seller.id, testnetAddress(`records-coop-${f.escrow.id}-other`))))
        .toMatchObject({ code: 'PAYOUT_DESTINATION_MISMATCH', statusCode: 409 })
      await pendingTx().initiateRefund(f.escrow.id, f.seller.id)
      expect((await pending(f)).toAddress).toBe(f.dest.SELLER)
    })

    it("split (a SPLIT ruling) pays both signed destinations after the registrations changed; a divergent destination is refused", async () => {
      pg.requirePostgres('split')
      const f = await disputed('coop-split'); await rotate(f) // SPLIT is reached only from a dispute ruling (RFC-021 D9)
      const s = sign(f.escrow.id, f.disputeId, { outcome: 'SPLIT', buyerBps: 5000, version: 2, outpoint: `${f.txid}:0` })
      await getDisputeService().resolveDispute(f.disputeId, ARBITER_ID, 'SPLIT', undefined, undefined, 5000, s.signature, s.issuedAt, 2)
      expect(await pending(f)).toMatchObject({ toAddress: f.dest.BUYER, toAddressSecondary: f.dest.SELLER })
      expect(await outcome(pendingTx().initiateSplit(f.escrow.id, undefined, testnetAddress(`records-coop-${f.escrow.id}-other`), 5000, ARBITER_ID)))
        .toMatchObject({ code: 'PAYOUT_DESTINATION_MISMATCH', statusCode: 409 })
    })

    it("a record that no longer verifies (another network) is refused, with no fallback to the PayoutAddress", async () => {
      pg.requirePostgres('cooperative invalid record')
      const f = await funded('coop-invalid'); await rotate(f)
      await escrowService.markPaymentSent(f.escrow.id, f.buyer.id)
      const network = config.multisig.network
      try {
        config.multisig.network = 'regtest'
        expect(await outcome(pendingTx().initiateRelease(f.escrow.id, undefined, f.seller.id))).toMatchObject({ code: 'PAYOUT_DESTINATION_INVALID', statusCode: 409 })
      } finally { config.multisig.network = network }
      expect(await prisma.escrowPendingTransaction.findUnique({ where: { escrowId: f.escrow.id } })).toBeNull()
    })
  })
})

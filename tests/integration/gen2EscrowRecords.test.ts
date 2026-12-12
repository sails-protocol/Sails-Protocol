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
    Object.assign(process.env, { MOCK_ESCROW: 'false', GEN2_TAPROOT_ESCROW: 'true', MULTISIG_NETWORK: 'regtest', TRUSTED_ARBITRATORS: OPERATORS.join(',') })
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
    const offer = await liquidityRouter.createOffer({ userId: seller.id, asset: 'BTC', side: 'SELL', priceUsd: '60000', minAmount: '0.001', maxAmount: '0.001', paymentMethod: 'OTHER' })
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
      const arbiterId = await arbiterFor((row.commitmentPair!.arbitration as any).arbiterRef as string)
      const d = await prisma.dispute.create({ data: { tradeId: row.tradeId, escrowId: row.id, openedBy: e.ids.BUYER, reason: 'gen-2 authority point', arbiterId } })
      return { disputeId: d.id, arbiterId }
    }
    const resolve = (disputeId: string, arbiterId: string) =>
      getDisputeService().resolveDispute(disputeId, arbiterId, 'RELEASE', undefined, undefined, undefined, 'ab'.repeat(32), new Date().toISOString())
    const committed = /ruling key is not the arbiter key committed/

    const tag = () => randomBytes(4).toString('hex')
    const other = await disputeFor(() => authority(`gen2-int-other-${tag()}`, Buffer.from(nacl.sign.keyPair().publicKey).toString('hex')))
    await expect(resolve(other.disputeId, other.arbiterId)).rejects.toMatchObject({ statusCode: 403, message: expect.stringMatching(committed) })

    const ruler = await disputeFor((arbiterRef) => authority(`gen2-int-ruler-${tag()}`, arbiterRef))
    const outcome = await resolve(ruler.disputeId, ruler.arbiterId).then(() => 'resolved', (err: any) => String(err?.message))
    expect(outcome).not.toMatch(committed) // past the authority point; what follows (signature, execution) is G2's
  })

  it("the records are append-only and their CHECKs hold (operator possession, write-once destination)", async () => {
    pg.requirePostgres('append-only')
    const e = await newEscrow()
    await e.register('BUYER')
    const key = await prisma.gen2EscrowKey.findFirstOrThrow({ where: { escrowId: e.escrow.id } })
    await expect(prisma.gen2EscrowKey.update({ where: { id: key.id }, data: { participantId: 'someone-else' } })).rejects.toThrow()
    await expect(prisma.gen2EscrowKey.delete({ where: { id: key.id } })).rejects.toThrow()
    const set = await prisma.gen2OperatorSet.findFirstOrThrow()
    await expect(prisma.gen2OperatorSet.update({ where: { digest: set.digest }, data: { operatorIds: ['x', 'y', 'z'] } })).rejects.toThrow()
    // Operators prove possession too; any other role is refused by the CHECK. A possession is never rewritten.
    const op = await prisma.gen2KeyPossession.create({ data: { escrowId: e.escrow.id, role: 'ARBITER_1', challenge: 'c'.repeat(64), signature: 's' } })
    await expect(prisma.gen2KeyPossession.create({ data: { escrowId: e.escrow.id, role: 'ARBITER_4', challenge: 'd'.repeat(64), signature: 's' } })).rejects.toThrow()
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
  })
})

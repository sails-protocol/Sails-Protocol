// tests/integration/staleDisputeCleanupSignatureRace.test.ts
//
// Issue #244 - stale dispute-pending cleanup (reconcileStalePendingDisputeTranslations()) must never delete a signing
// round that has a signature, nor the round of a ruling in force. Real PostgreSQL. What the whole ruling path leaves
// behind, and the scheduled entry of this cleanup, are in pendingRoundLifecycle.test.ts.
//
// Interleavings are forced with the real escrow-scoped advisory lock (withEscrowFundingLock()'s key): the test holds
// it, queues the contenders behind it in a known order (PostgreSQL grants a lock's waiters in queue order, observed in
// pg_locks), then releases it. Cleanup runs through its public entry point, its candidate scan narrowed to the rows
// this suite created (the scan otherwise covers every MULTISIG pending row in the shared database).
import { PrismaClient } from '@prisma/client'
import { randomBytes } from 'crypto'
import { createPostgresIntegrationHarness } from './postgresTestHarness'
import { closeTestRedis } from './identityTestHelpers'
import { createCommitmentFixture } from './helpers/committedPairFixture'
import nacl from 'tweetnacl'

// Issue #239 - this suite proves lock interleaving, not Bitcoin signatures: its rounds carry placeholder PSBTs, so the
// PSBT check is stubbed here (it is proven with real PSBTs in tests/integration/pendingRoundLifecycle.test.ts).
jest.mock('../../src/modules/open-settlement/multisig-round-proofs', () => ({
  ...jest.requireActual('../../src/modules/open-settlement/multisig-round-proofs'),
  verifySignerPartialSignature: (_unsigned: string, signed: string) => signed,
}))
// The round's PSBT is a placeholder here, so its input binding is stubbed too (proven with real PSBTs in
// multisigFundingBinding.test.ts). This suite is about lock timing, not what the round spends.
jest.mock('../../src/modules/open-settlement/multisig-round-input-binding', () => ({
  ...jest.requireActual('../../src/modules/open-settlement/multisig-round-input-binding'),
  assertRoundInputBinding: jest.fn(),
}))

describe('Issue #244 - stale dispute-pending cleanup vs a concurrent signature (real PostgreSQL)', () => {
  jest.setTimeout(60_000)
  const pg = createPostgresIntegrationHarness()
  let dbAvailable = false
  let prisma: PrismaClient
  let submitTransactionSignature: typeof import('../../src/modules/open-settlement/escrow-pending-tx').submitTransactionSignature
  let reconcileStalePendingDisputeTranslations: typeof import('../../src/modules/open-settlement/dispute-pending-reconciliation').reconcileStalePendingDisputeTranslations
  let mine: string[] = []
  // A failed assertion must not leave a held lock or a queued contender running into the next test.
  let held: Array<() => Promise<void>> = []
  let inflight: Array<Promise<unknown>> = []
  const track = <T>(p: Promise<T>): Promise<T> => { inflight.push(p.catch(() => undefined)); return p }

  beforeAll(async () => {
    await pg.probe()
    dbAvailable = pg.isAvailable()
    if (!dbAvailable) return
    ;({ prisma } = require('../../src/common/database'))
    ;({ submitTransactionSignature } = require('../../src/modules/open-settlement/escrow-pending-tx'))
    ;({ reconcileStalePendingDisputeTranslations } = require('../../src/modules/open-settlement/dispute-pending-reconciliation'))
  })

  beforeEach(() => {
    mine = []
    if (!dbAvailable) return
    const findMany = prisma.escrowPendingTransaction.findMany.bind(prisma.escrowPendingTransaction)
    jest.spyOn(prisma.escrowPendingTransaction, 'findMany').mockImplementation(((args: { where: object }) =>
      findMany({ ...args, where: { ...args.where, id: { in: mine } } })) as never)
  })

  afterEach(async () => {
    for (const release of held) await release().catch(() => undefined)
    await Promise.all(inflight)
    held = []
    inflight = []
    jest.restoreAllMocks()
  })

  afterAll(async () => {
    if (dbAvailable) {
      await prisma.$disconnect()
      await closeTestRedis()
    }
  })

  const newUser = () => prisma.user.create({ data: { publicKey: randomBytes(32).toString('hex') } })

  /** A MULTISIG escrow with a RESOLVED dispute (no durable Outcome) and a zero-signature round older than the margin: of an earlier ruling, or of the one in force. */
  async function fixture(requiredSigners: 'both' | 'buyer' = 'both', ofRuling: 'earlier' | 'inForce' = 'earlier') {
    // F4 deny-by-default: the trade is E21-admitted and its MULTISIG escrow is bound to a REAL COMMITTED pair signed by the real parties.
    const sellerKey = nacl.sign.keyPair(), buyerKey = nacl.sign.keyPair()
    const [buyer, seller, arbiter] = await Promise.all([
      prisma.user.create({ data: { publicKey: Buffer.from(buyerKey.publicKey).toString('hex') } }),
      prisma.user.create({ data: { publicKey: Buffer.from(sellerKey.publicKey).toString('hex') } }),
      newUser(),
    ])
    const fx = await createCommitmentFixture(prisma, { asset: 'BTC', rail: 'MULTISIG', maker: { id: seller.id, secretKey: Buffer.from(sellerKey.secretKey).toString('hex') }, taker: { id: buyer.id, secretKey: Buffer.from(buyerKey.secretKey).toString('hex') } })
    const { tradeId, pairId } = await fx.committedPair()
    const trade = { id: tradeId }
    const escrow = await prisma.escrow.create({ data: { tradeId: trade.id, type: 'MULTISIG', payoutRecordsRequired: false, asset: 'BTC', lockedAmount: '0.001', status: 'DISPUTED', commitmentPairId: pairId } })
    await prisma.trade.update({ where: { id: trade.id }, data: { escrowId: escrow.id } })
    const dispute = await prisma.dispute.create({
      data: { tradeId: trade.id, escrowId: escrow.id, openedBy: buyer.id, reason: '#244', arbiterId: arbiter.id, status: 'RESOLVED', ruling: 'RELEASE', resolvedAt: new Date() },
    })
    // Issue #239 - the signer's registered key is read under the escrow lock (the PSBT check itself is stubbed above).
    await prisma.escrowParticipantKey.createMany({ data: [
      { escrowId: escrow.id, role: 'buyer', participantId: buyer.id, pubkey: 'buyer-key' },
      { escrowId: escrow.id, role: 'seller', participantId: seller.id, pubkey: 'seller-key' },
    ] })
    const pending = await prisma.escrowPendingTransaction.create({
      data: {
        // A ruling's round (disputeId): the stale cleanup's own subject; a cooperative round takes no signature once DISPUTED (#239).
        disputeId: dispute.id, rulingAppealRound: 0, rulingArbiterId: arbiter.id, rulingOutcome: ofRuling === 'inForce' ? 'RELEASE' : 'REFUND',
        escrowId: escrow.id, kind: 'release', toAddress: 'bc1qtest', unsignedPsbtBase64: 'stub',
        requiredSigners: requiredSigners === 'both' ? [buyer.id, seller.id] : [buyer.id], triggeredBy: arbiter.id,
        createdAt: new Date(Date.now() - 10 * 60 * 1000),
      },
    })
    mine.push(pending.id)
    return { escrow, pending, buyer, seller }
  }

  const EMPTY = { reconciled: [], skippedTooYoung: [], requiresManualReview: [], failed: [] }
  const roundState = async (pendingId: string) => ({
    pending: (await prisma.escrowPendingTransaction.findUnique({ where: { id: pendingId }, select: { id: true } })) !== null,
    signatures: await prisma.escrowTransactionSignature.count({ where: { pendingTxId: pendingId } }),
  })

  const waitingOnAdvisoryLocks = async () => (await prisma.$queryRaw<Array<{ n: number }>>`
    SELECT count(*)::int AS n FROM pg_locks WHERE locktype = 'advisory' AND NOT granted AND database = (SELECT oid FROM pg_database WHERE datname = current_database())`)[0].n
  async function untilWaiting(n: number) {
    for (let i = 0; i < 500; i++) {
      if ((await waitingOnAdvisoryLocks()) === n) return
      await new Promise((r) => setTimeout(r, 10))
    }
    throw new Error(`expected ${n} advisory-lock waiter(s), saw ${await waitingOnAdvisoryLocks()}`)
  }
  /** Holds the escrow's advisory lock until the returned function is called; `inside` runs while it is held. */
  async function holdEscrowLock(escrowId: string) {
    let release!: (inside?: (tx: unknown) => Promise<unknown>) => void
    const released = new Promise<((tx: unknown) => Promise<unknown>) | undefined>((r) => { release = r })
    let acquired!: () => void
    const isHeld = new Promise<void>((r) => { acquired = r })
    const done = prisma.$transaction(async (tx) => {
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${escrowId})::bigint)`
      acquired()
      const inside = await released
      if (inside) await inside(tx)
    }, { timeout: 30_000 })
    await isHeld
    let once = false
    const releaseOnce = async (inside?: (tx: any) => Promise<unknown>) => { if (once) return; once = true; release(inside); await done }
    held.push(() => releaseOnce())
    return releaseOnce
  }

  it('signer first: a round whose ruling is not in force takes no signature, so the cleanup queued behind it still removes it', async () => {
    pg.requirePostgres('signer first')
    const { escrow, pending, buyer } = await fixture()
    const release = await holdEscrowLock(escrow.id)

    const signer = track(submitTransactionSignature(escrow.id, buyer.id, 'buyer-signed')).then(() => 'accepted', (err: Error) => err.message)
    await untilWaiting(1) // the signer is queued first, before writing anything
    const cleaner = track(reconcileStalePendingDisputeTranslations())
    await untilWaiting(2)
    await release()

    expect(await signer).toMatch(/no longer in force/)
    expect((await cleaner).reconciled).toEqual([{ escrowId: escrow.id, pendingTransactionId: pending.id, verdict: 'DELETED_RULING_NOT_IN_FORCE' }])
    expect(await roundState(pending.id)).toEqual({ pending: false, signatures: 0 })
  })

  it('a signature written after the cleanup read the round is seen under the lock: the round stays, for manual review', async () => {
    pg.requirePostgres('signature under the lock')
    const { escrow, pending, buyer } = await fixture()
    const release = await holdEscrowLock(escrow.id)
    const cleaner = track(reconcileStalePendingDisputeTranslations())
    await untilWaiting(1)
    await release((tx: any) => tx.escrowTransactionSignature.create({ data: { pendingTxId: pending.id, participantId: buyer.id, signedPsbtBase64: 'buyer-signed' } }))

    const kept = { ...EMPTY, requiresManualReview: [{ escrowId: escrow.id, pendingTransactionId: pending.id, code: 'DISPUTE_ROUND_RULING_NOT_IN_FORCE' }] }
    expect(await cleaner).toEqual(kept)
    expect(await reconcileStalePendingDisputeTranslations()).toEqual(kept)
    expect(await roundState(pending.id)).toEqual({ pending: true, signatures: 1 })
  })

  it('cleanup first (reverse order): the round is deleted, the later signature is refused explicitly and nothing is left behind', async () => {
    pg.requirePostgres('cleanup first')
    const { escrow, pending, buyer } = await fixture()
    const release = await holdEscrowLock(escrow.id)

    const cleaner = track(reconcileStalePendingDisputeTranslations())
    await untilWaiting(1)
    const signer = track(submitTransactionSignature(escrow.id, buyer.id, 'buyer-signed')).then(() => 'accepted', (err: Error) => err.message)
    await untilWaiting(2)
    await release()

    expect((await cleaner).reconciled).toEqual([{ escrowId: escrow.id, pendingTransactionId: pending.id, verdict: 'DELETED_RULING_NOT_IN_FORCE' }])
    expect(await signer).toMatch(/has no pending transaction awaiting signatures/)
    expect(await roundState(pending.id)).toEqual({ pending: false, signatures: 0 })
  })

  it('round identity: a round that replaced the snapshotted one before the delete is never deleted', async () => {
    pg.requirePostgres('round identity')
    const { escrow, pending, buyer, seller } = await fixture()
    const release = await holdEscrowLock(escrow.id)

    const cleaner = track(reconcileStalePendingDisputeTranslations())
    await untilWaiting(1)
    let replacement = ''
    await release(async (tx: any) => {
      await tx.escrowPendingTransaction.delete({ where: { id: pending.id } })
      replacement = (await tx.escrowPendingTransaction.create({
        data: { escrowId: escrow.id, kind: 'refund', toAddress: 'bc1qrefund', unsignedPsbtBase64: 'stub-b', requiredSigners: [buyer.id, seller.id], triggeredBy: seller.id },
      })).id
    })

    expect(await cleaner).toEqual(EMPTY)
    expect(await roundState(replacement)).toEqual({ pending: true, signatures: 0 })
  })

  it('an unsigned round of an earlier ruling is removed exactly once; the round of a ruling in force is not, with no recorded outcome or not matching it', async () => {
    pg.requirePostgres('legitimate cleanup')
    const outsider = await fixture()
    mine.pop() // another suite's stale round: the narrowed scan must leave it alone
    const earlier = await fixture()
    const noOutcome = await fixture('both', 'inForce')
    const mismatch = await fixture('both', 'inForce')
    const outcome = require('../../src/modules/open-settlement/dispute-outcome')
    const guard = require('../../src/modules/open-settlement/dispatch-translation-guard')
    const load = outcome.loadDisputeRulingRecord
    jest.spyOn(outcome, 'loadDisputeRulingRecord').mockImplementation(async (escrowId: unknown, round: unknown) =>
      escrowId === mismatch.escrow.id ? { outcomeContent: { ruling: 'RELEASE' } } : load(escrowId, round))
    jest.spyOn(outcome, 'fromDisputeRulingRow').mockReturnValue({ outcome: { content: { ruling: 'RELEASE' } } })
    jest.spyOn(guard, 'validateTranslatedOutputsAgainstOutcome').mockReturnValue({ ok: false, mismatches: ['destination'] })

    const review = [[noOutcome.escrow.id, 'DISPUTE_ROUND_NO_OUTCOME'], [mismatch.escrow.id, 'DISPUTE_ROUND_MISMATCH']].sort()
    const first = await reconcileStalePendingDisputeTranslations()
    expect(first.reconciled).toEqual([{ escrowId: earlier.escrow.id, pendingTransactionId: earlier.pending.id, verdict: 'DELETED_RULING_NOT_IN_FORCE' }])
    const second = await reconcileStalePendingDisputeTranslations()
    expect(second.reconciled).toEqual([])
    for (const pass of [first, second]) {
      expect(pass.requiresManualReview.map((r) => [r.escrowId, r.code]).sort()).toEqual(review)
      expect(pass.failed).toEqual([])
    }
    expect(await roundState(earlier.pending.id)).toEqual({ pending: false, signatures: 0 })
    for (const kept of [noOutcome, mismatch, outsider]) expect(await roundState(kept.pending.id)).toEqual({ pending: true, signatures: 0 })
    await prisma.escrowPendingTransaction.delete({ where: { id: outsider.pending.id } })
  })

  it('two cleanups racing on the same round: one delete, the other reports nothing and fails nothing', async () => {
    pg.requirePostgres('concurrent cleanup')
    const { escrow, pending } = await fixture()
    const release = await holdEscrowLock(escrow.id)

    const a = track(reconcileStalePendingDisputeTranslations())
    const b = track(reconcileStalePendingDisputeTranslations())
    await untilWaiting(2) // both read the same zero-signature snapshot
    await release()

    const reports = await Promise.all([a, b])
    expect(reports.flatMap((r) => r.reconciled)).toEqual([{ escrowId: escrow.id, pendingTransactionId: pending.id, verdict: 'DELETED_RULING_NOT_IN_FORCE' }])
    expect(reports.flatMap((r) => [...r.failed, ...r.requiresManualReview])).toEqual([])
    expect(await roundState(pending.id)).toEqual({ pending: false, signatures: 0 })
  })

  it('restart: a cleanup that dies after its delete and before commit leaves the round intact, and the next run removes it', async () => {
    pg.requirePostgres('restart')
    const { escrow, pending } = await fixture()
    const lifecycle = require('../../src/modules/open-settlement/escrow-lifecycle')
    const realLock = lifecycle.withEscrowFundingLock
    jest.spyOn(lifecycle, 'withEscrowFundingLock').mockImplementationOnce(((id: string, fn: (tx: unknown) => Promise<unknown>) =>
      realLock(id, async (tx: unknown) => { await fn(tx); throw new Error('process died before commit') })) as never)

    expect(await reconcileStalePendingDisputeTranslations()).toEqual({ reconciled: [], skippedTooYoung: [], requiresManualReview: [], failed: [{ escrowId: escrow.id, error: 'process died before commit' }] })
    expect(await roundState(pending.id)).toEqual({ pending: true, signatures: 0 }) // the delete rolled back with it

    expect((await reconcileStalePendingDisputeTranslations()).reconciled).toHaveLength(1)
    expect(await roundState(pending.id)).toEqual({ pending: false, signatures: 0 })
  })

  it('the signer holds the escrow lock only to write its signature: it is free again before the first economic gate', async () => {
    pg.requirePostgres('lock scope')
    const { escrow, buyer } = await fixture('buyer', 'inForce') // the buyer's signature completes the round
    const authority = require('../../src/modules/open-settlement/economic-disposition-authority')
    let lockFree: boolean | undefined
    jest.spyOn(authority, 'authorizeDisputedPendingExecution').mockImplementation(async () => {
      lockFree = await prisma.$transaction(async (tx) =>
        (await tx.$queryRaw<Array<{ free: boolean }>>`SELECT pg_try_advisory_xact_lock(hashtext(${escrow.id})::bigint) AS free`)[0].free)
      throw new Error('stop before the economic path (test)')
    })

    await expect(submitTransactionSignature(escrow.id, buyer.id, 'buyer-signed')).rejects.toThrow(/stop before the economic path/)
    expect(lockFree).toBe(true)
  })
})

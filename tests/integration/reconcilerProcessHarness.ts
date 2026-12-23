// tests/integration/reconcilerProcessHarness.ts
//
// Issue #253 - shared harness of the OS-process reconciler suites (reconcilerOsProcess*.test.ts).
//
// WHAT THESE FIXTURES ARE, AND ARE NOT (read before relying on this evidence):
//   - Every escrow is a MOCK escrow (type 'MOCK', MOCK_ESCROW=true). No Bitcoin, Lightning, EVM or WDK call is made and
//     no funds move: the "released/refunded/split" fact is a row seeded straight into escrows + escrow_events, the
//     exact state the settlement code leaves behind after a fund movement. What is real is everything DOWNSTREAM of
//     that fact: the projection claims, the event handlers, PASS 3 of the reconciler, the durable event store, the
//     reputation/counter/fee effects, real PostgreSQL 16 transactions and locks, and real OS processes.
//   - So these suites prove delivery idempotency and crash recovery of the PROJECTION layer. They say nothing about
//     fund movement, provider behaviour, on-chain finality, or the fee amounts being right: FEE is a fixture value.
//   - The mutants quoted in the PR (tests/integration/mutants/) are the only evidence that an assertion can fail.
//
// Coordination between the test and its workers is by files, never by sleeping (see reconcilerProcess.worker.ts).

import { spawn } from 'child_process'
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'fs'
import os from 'os'
import path from 'path'
import { createHash, randomBytes, randomUUID } from 'crypto'
import { Prisma, PrismaClient } from '@prisma/client'
// The first link of a real escrow transition chain (escrow-lifecycle.ts's computeEscrowEventHash()). Settlement
// provenance proves a cooperative settlement from this chain, so a fixture's hash must be one the writer would compute.
const genesisEscrowHash = (from: string, to: string, by: string) => createHash('sha256').update(`${from}|${to}|${by}|genesis`).digest('hex')

export const ROOT = path.resolve(__dirname, '..', '..')
export const WORKER = path.join(__dirname, 'reconcilerProcess.worker.ts')
export const CLOSED_REDIS_URL = 'redis://127.0.0.1:1'
// Issue #239 (O1): workers never reach a public explorer. Their own escrows never need one; other suites' MULTISIG
// escrows in the shared database get a local, refused connection instead of a real testnet read.
export const CLOSED_EXPLORER_URL = 'http://127.0.0.1:1'
export const AMOUNT = '0.001'
export const FEE = '0.00001'
const SATS = (btc: string) => BigInt(new Prisma.Decimal(btc).mul(1e8).toFixed(0))
export const AMOUNT_SATS = SATS(AMOUNT)
export const FEE_SATS = SATS(FEE)
export const CROSS_INSTANCE_CHANNEL = 'sails:cross-instance-events'

// REFUND_GEN2 and REFUND_NEVER_FUNDED are never in CYCLE: only their own seed makes one (a real committed pair, so a real capacity reservation).
export type Kind = 'RELEASE_RULED' | 'REFUND_CLEAN' | 'SPLIT' | 'REFUND_GEN2' | 'REFUND_NEVER_FUNDED'
export const CYCLE: Kind[] = ['RELEASE_RULED', 'REFUND_CLEAN', 'SPLIT']
export const isRefund = (k: Kind) => k === 'REFUND_CLEAN' || k === 'REFUND_GEN2' || k === 'REFUND_NEVER_FUNDED'
export const SPEC = {
  RELEASE_RULED: { from: 'DISPUTED', to: 'COMPLETED', eventName: 'settlement.escrow.released' },
  REFUND_CLEAN: { from: 'FUNDS_LOCKED', to: 'REFUNDED', eventName: 'settlement.escrow.refunded' },
  REFUND_GEN2: { from: 'FUNDS_LOCKED', to: 'REFUNDED', eventName: 'settlement.escrow.refunded' },
  REFUND_NEVER_FUNDED: { from: 'CREATED', to: 'REFUNDED', eventName: 'settlement.escrow.refunded' },
  SPLIT: { from: 'DISPUTED', to: 'SPLIT', eventName: 'settlement.escrow.split' },
} as const

/** The projections a transition of each kind must have produced once converged: the specification the claims are checked against. */
export const EXPECTED_CLAIMS: Record<Kind | 'RELEASE_HELD', string[]> = {
  RELEASE_RULED: ['fee-floor', 'reputation.outcome', 'reputation.outcome', 'reputation.vouch-burn', 'reputation.vouch-burned-notification', 'trade.completed-notification', 'trade.completion-counters', 'trade.status', 'transition.claimed', 'transition.dispute-provenance', 'transition.projected'],
  // A ruled settlement the reconciler claimed before the live writer: no durable provenance, outcomes held (fail closed).
  RELEASE_HELD: ['fee-floor', 'settlement.provenance-held', 'trade.completed-notification', 'trade.completion-counters', 'trade.status', 'transition.claimed', 'transition.projected'],
  // offer-capacity.release: the refunded projection asks the database for the offer capacity once per transition. These seeds
  // record no commitment pair, so no reservation exists and the answer is NOOP:no_reservation: the claim is checked, not a give-back.
  REFUND_CLEAN: ['offer-capacity.release', 'reputation.outcome', 'reputation.outcome', 'trade.status', 'transition.claimed', 'transition.projected'],
  SPLIT: ['reputation.outcome', 'reputation.outcome', 'trade.completed-notification', 'trade.completion-counters', 'trade.status', 'transition.claimed', 'transition.projected'],
  // The same refund on the Gen-2 rail, with a real reservation and depth-3 refund evidence: the claim is taken and answers KEEP (only the
  // reorg sweep, which observes the spend again, gives a recorded refund back).
  REFUND_GEN2: ['offer-capacity.release', 'reputation.outcome', 'reputation.outcome', 'trade.status', 'transition.claimed', 'transition.projected'],
  // A refund of an escrow that never had an address or a deposit, with a real reservation: the same claim answers RELEASED:L2.
  REFUND_NEVER_FUNDED: ['offer-capacity.release', 'reputation.outcome', 'reputation.outcome', 'trade.status', 'transition.claimed', 'transition.projected'],
}

export interface Seeded {
  kind: Kind
  tradeId: string
  escrowId: string
  sellerId: string
  voucherId: string | null
  /** '' while the transition is still unclaimed (mode 'unclaimed': a live-path worker claims it). */
  transitionId: string
  mode: SeedMode
  live: { escrowId: string; tradeId: string; from: string; to: string; triggeredBy: string; eventName: string; disputeId?: string }
  /** REFUND_GEN2 and REFUND_NEVER_FUNDED only: the trade anchor of its capacity reservation and the logical Offer it reserves. */
  capacity?: { anchorRef: string; logicalOfferId: string }
}
export type SeedMode = 'claimed' | 'published-twice' | 'unclaimed'

export interface WorkerStats {
  applied: Record<string, number>
  effectFailures: number
  fanoutReceived: number
  fanoutPublished: number
  fanoutPublishFailed: number
  publishes: number
  pool: { max: number; peakTotal: number; peakWaiting: number; saturatedSamples: number; samples: number }
}
export interface WorkerResult {
  label: string
  code: number | null
  signal: NodeJS.Signals | null
  stderr: string
  stats: WorkerStats | null
  txTimeouts: number
  killed: boolean
}
export interface WorkerHandle { label: string; pid: number; done: Promise<WorkerResult> }

export interface WorkerOptions {
  label: string
  escrowIds: string[]
  sync: Sync
  gates?: Array<{ name: string; at: string }>
  killAt?: string
  /** The process dies only once the test releases the `kill` gate, so the state at the moment of death can be read first. */
  killGate?: boolean
  /** The kill point first waits for this worker to stand at this gate. */
  killWith?: string
  /** stats.applied counts only these effect identities. */
  countIds?: string[]
  waitFor?: string[]
  livePublish?: Seeded['live'][]
  role?: 'publisher'
  redisUrl?: string
  fanout?: boolean
  poolMax?: number
  deadlineMs?: number
}

/**
 * A TCP relay between the workers and the real Redis, so the test can cut Redis away from them at a chosen instant
 * (every open connection is destroyed, nothing is accepted) and bring it back - without touching the Redis server,
 * which other suites share. Counts the PUBLISH/SUBSCRIBE commands that really crossed it.
 */
export class RedisProxy {
  private server: import('net').Server | null = null
  private sockets = new Set<import('net').Socket>()
  port = 0
  stats = { connections: 0, publish: 0, subscribe: 0 }
  get url(): string { return `redis://127.0.0.1:${this.port}` }

  async start(): Promise<void> {
    const net = require('net') as typeof import('net')
    const upstream = new URL(process.env.REDIS_URL ?? 'redis://127.0.0.1:6379')
    this.server = net.createServer((client) => {
      this.stats.connections++
      const up = net.connect(Number(upstream.port || 6379), upstream.hostname)
      this.sockets.add(client).add(up)
      client.on('data', (d) => { const s = d.toString('latin1'); this.stats.publish += s.match(/PUBLISH/gi)?.length ?? 0; this.stats.subscribe += s.match(/SUBSCRIBE/gi)?.length ?? 0 })
      client.pipe(up).pipe(client)
      const drop = () => { client.destroy(); up.destroy(); this.sockets.delete(client); this.sockets.delete(up) }
      client.on('error', drop).on('close', drop)
      up.on('error', drop).on('close', drop)
    })
    await new Promise<void>((resolve) => this.server!.listen(this.port, '127.0.0.1', resolve))
    this.port = (this.server.address() as import('net').AddressInfo).port
  }

  /** Redis becomes unreachable: established connections drop and new ones are refused. */
  async stop(): Promise<void> {
    for (const s of this.sockets) s.destroy()
    this.sockets.clear()
    await new Promise<void>((resolve) => (this.server ? this.server.close(() => resolve()) : resolve()))
    this.server = null
  }
}

/** Subscribers currently listening to the production cross-instance channel, asked of the real Redis directly. */
export async function channelSubscribers(): Promise<number> {
  const Redis = require('ioredis')
  const r = new Redis(process.env.REDIS_URL, { maxRetriesPerRequest: 1 })
  try {
    const reply = (await r.call('PUBSUB', 'NUMSUB', CROSS_INSTANCE_CHANNEL)) as [string, number]
    return Number(reply[1])
  } finally { r.disconnect() }
}

export const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))

export async function waitUntil<T>(probe: () => Promise<T | false | null | undefined> | T | false | null | undefined, what: string, timeoutMs = 60_000, intervalMs = 40): Promise<T> {
  const deadline = Date.now() + timeoutMs
  for (;;) {
    const v = await probe()
    if (v) return v as T
    if (Date.now() > deadline) throw new Error(`timed out after ${timeoutMs} ms waiting for: ${what}`)
    await sleep(intervalMs)
  }
}

export interface Arrival { label: string; pid: number; at: number; [k: string]: unknown }

/** A directory of marker files shared by the test and its workers: the test's only way to hold or release a worker. */
export class Sync {
  readonly dir = mkdtempSync(path.join(os.tmpdir(), 'osp-sync-'))
  arrival(name: string, label: string): Arrival | null {
    try { return JSON.parse(readFileSync(path.join(this.dir, `${label}.${name}.arrived`), 'utf8')) } catch { return null }
  }
  /** Resolves only when EVERY label is waiting at the gate - the proof that they are all in flight at the same moment. */
  async allArrived(name: string, labels: string[], timeoutMs = 90_000): Promise<Arrival[]> {
    return waitUntil(() => { const a = labels.map((l) => this.arrival(name, l)); return a.every(Boolean) ? (a as Arrival[]) : false }, `${labels.join(' + ')} at gate "${name}"`, timeoutMs)
  }
  release(name: string, label?: string): void { writeFileSync(path.join(this.dir, label ? `${label}.${name}.go` : `${name}.go`), '') }
  /**
   * The notifications published by claim transactions of these workers that rolled back, as the workers journaled them.
   * This is the only excuse Fixtures.verify() takes for a repeat: a failure, or a kill, that published nothing excuses nothing.
   */
  rolledBackNotices(evidenceLabel: string, labels: string[]): string[] {
    const entries = labels.flatMap((l) => {
      const file = path.join(this.dir, `${l}.rollbacks`)
      return existsSync(file) ? readFileSync(file, 'utf8').trim().split('\n').map((line) => JSON.parse(line) as { notice: string; transition: string; key: string }) : []
    })
    process.stdout.write(`[evidence] ${JSON.stringify({ label: `${evidenceLabel} rolled-back publications`, count: entries.length, entries })}\n`)
    return entries.map((e) => `${e.transition}:${e.notice}`)
  }
  cleanup(): void { rmSync(this.dir, { recursive: true, force: true }) }
}

export function startWorker(o: WorkerOptions): WorkerHandle {
  const child = spawn(process.execPath, ['-r', 'ts-node/register/transpile-only', WORKER], {
    cwd: ROOT,
    env: {
      ...process.env,
      REDIS_URL: o.redisUrl ?? CLOSED_REDIS_URL,
      MULTISIG_EXPLORER_API_URL: CLOSED_EXPLORER_URL,
      ESCROW_IDS: JSON.stringify(o.escrowIds),
      SYNC_DIR: o.sync.dir,
      WORKER_LABEL: o.label,
      PGAPPNAME: `osp-${o.label}`,
      ...(o.gates ? { GATES: JSON.stringify(o.gates) } : {}),
      ...(o.killAt ? { KILL_AT: o.killAt } : {}),
      ...(o.killGate ? { KILL_GATE: '1' } : {}),
      ...(o.killWith ? { KILL_WITH: o.killWith } : {}),
      ...(o.countIds ? { COUNT_IDS: JSON.stringify(o.countIds) } : {}),
      ...(o.waitFor ? { WAIT_FOR: o.waitFor.join(',') } : {}),
      ...(o.livePublish ? { LIVE_PUBLISH: JSON.stringify(o.livePublish) } : {}),
      ...(o.role ? { ROLE: o.role } : {}),
      ...(o.fanout ? { FANOUT: '1' } : {}),
      ...(o.poolMax ? { POOL_MAX: String(o.poolMax) } : {}),
      ...(o.deadlineMs ? { WORKER_DEADLINE_MS: String(o.deadlineMs) } : {}),
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  let stderr = ''
  let txTimeouts = 0
  const timeouts = (d: Buffer) => { txTimeouts += d.toString().match(/Transaction API error|P2028|Transaction not found|Unable to start a transaction/g)?.length ?? 0 }
  child.stderr.on('data', (d: Buffer) => { timeouts(d); stderr = (stderr + d.toString()).slice(-20_000) })
  child.stdout.on('data', timeouts)
  const done = new Promise<WorkerResult>((resolve) => child.on('exit', (code, signal) => {
    const raw = /WORKER_STATS (\{.*\})/.exec(stderr)?.[1]
    resolve({ label: o.label, code, signal, stderr, stats: raw ? JSON.parse(raw) : null, txTimeouts, killed: stderr.includes('SIGKILL_MARKER') && code !== 0 })
  }))
  const stop = async () => { child.kill('SIGKILL'); await done }
  running.add(stop)
  void done.then(() => running.delete(stop))
  return { label: o.label, pid: child.pid!, done }
}

const running = new Set<() => Promise<void>>()

/** After each test: a worker left behind by a failed test must not run on into the next one. */
export async function stopWorkers(): Promise<void> {
  await Promise.all([...running].map((stop) => stop()))
}

/**
 * Waits until worker `label` holds exactly `expected` open transactions. A transaction queued on a lock does not count:
 * it holds no claim and has published nothing. With the worker frozen at a kill point the number can only fall, so this
 * is what the kill will roll back, read from PostgreSQL rather than assumed.
 */
export async function quiesced(prisma: PrismaClient, label: string, expected: number): Promise<void> {
  await waitUntil(async () => {
    const rows = await prisma.$queryRaw<Array<{ n: bigint }>>`
      SELECT count(*) AS n FROM pg_stat_activity
      WHERE application_name = ${'osp-' + label} AND xact_start IS NOT NULL AND wait_event_type IS DISTINCT FROM 'Lock'`
    return Number(rows[0].n) === expected
  }, `worker ${label} holding exactly ${expected} open transaction(s)`)
}

/**
 * If a backend of worker `blocked` is, right now, waiting for a lock held by a backend of worker `blocker`, the kind of
 * lock it waits on ('transactionid' = the other transaction's uncommitted claim row; 'advisory' = a pg_advisory_xact_lock).
 */
export async function blockedBy(prisma: PrismaClient, blocked: string, blocker: string): Promise<string | null> {
  const rows = await prisma.$queryRaw<Array<{ app: string; blockers: string[] | null; locktype: string | null }>>`
    SELECT a.application_name AS app,
           (SELECT array_agg(b.application_name) FROM pg_stat_activity b WHERE b.pid = ANY(pg_blocking_pids(a.pid))) AS blockers,
           (SELECT l.locktype FROM pg_locks l WHERE l.pid = a.pid AND NOT l.granted LIMIT 1) AS locktype
    FROM pg_stat_activity a WHERE a.application_name LIKE 'osp-%'`
  return rows.find((r) => r.app === `osp-${blocked}` && (r.blockers ?? []).includes(`osp-${blocker}`))?.locktype ?? null
}


/** Sum, over the workers that exited normally, of the effects each applied: every effect must have been applied by exactly one process. */
export async function expectCrossProcessAccounting(prisma: PrismaClient, results: WorkerResult[], transitionIds: string[]): Promise<Record<string, number>> {
  const claims = await prisma.eventProjectionClaim.groupBy({ by: ['projectionKey'], where: { eventId: { in: transitionIds } }, _count: { _all: true } })
  const inDb = Object.fromEntries(claims.map((c) => [c.projectionKey, c._count._all]))
  const applied: Record<string, number> = {}
  for (const r of results) for (const [k, v] of Object.entries(r.stats?.applied ?? {})) applied[k] = (applied[k] ?? 0) + v
  // Evidence only (never changes an assertion): on a mismatch the log carries the direction, the counts, each worker's own bookkeeping and any sign of a double apply.
  const diff = Object.keys({ ...inDb, ...applied }).filter((k) => k !== 'transition.claimed' && k !== 'transition.dispute-provenance' && (applied[k] ?? 0) !== (inDb[k] ?? 0))
  if (diff.length > 0) {
    const perKey = diff.map((k) => ({ key: k, applied: applied[k] ?? 0, inDb: inDb[k] ?? 0, direction: (applied[k] ?? 0) < (inDb[k] ?? 0) ? 'applied<inDb (a claim without an applied count: test bookkeeping or a lost counter, not a double apply)' : 'applied>inDb (an effect counted more than once: possible double apply)' }))
    const workers = results.map((r) => ({ label: r.label, code: r.code, signal: r.signal, killed: r.killed, statsPresent: r.stats !== null, applied: r.stats?.applied ?? null, txTimeouts: r.txTimeouts }))
    process.stdout.write(`[evidence] ${JSON.stringify({ label: 'cross-process accounting MISMATCH', seededTransitions: transitionIds.length, perKey, workers, claimsInDb: inDb })}\n`)
  }
  for (const key of Object.keys(inDb)) if (key !== 'transition.claimed' && key !== 'transition.dispute-provenance') expect({ key, applied: applied[key] ?? 0 }).toEqual({ key, applied: inDb[key] })
  return applied
}

/** Open sessions per worker, from pg_stat_activity (proof the worker really holds database connections). */
export async function sessionCount(prisma: PrismaClient, label: string): Promise<number> {
  const rows = await prisma.$queryRaw<Array<{ n: bigint }>>`SELECT count(*) AS n FROM pg_stat_activity WHERE application_name = ${'osp-' + label}`
  return Number(rows[0].n)
}

export class Fixtures {
  prisma!: PrismaClient
  private eventBus: any
  private liquidityRouter: any
  private tradeService: any

  /** Call from beforeAll, after the database was probed: the modules must load only once MOCK_ESCROW is set. */
  init(): void {
    ;({ prisma: this.prisma } = require('../../src/common/database'))
    ;({ eventBus: this.eventBus } = require('../../src/common/events/event-bus'))
    ;({ liquidityRouter: this.liquidityRouter } = require('../../src/modules/open-liquidity/liquidity.service'))
    ;({ tradeService: this.tradeService } = require('../../src/modules/open-p2p/trade.service'))
    const { intentEngine } = require('../../src/core/intent-engine')
    const { OpenP2PTradeIntentHandler } = require('../../src/modules/open-p2p/intent-handler')
    intentEngine.registerHandler(OpenP2PTradeIntentHandler)
    // Deliberately no registerEventHandlers(): the only consumers of these transitions live in the workers.
  }

  /**
   * PASS 3 is database-wide and other suites leave unprojected transitions in the same database, so a worker would
   * project them too. Marks every claimed transition of the past as projected. Leftovers with no claim can still be
   * driven by the other passes, so kill points and stats.applied name the seeded transitions as well.
   */
  settleResidue = () => this.prisma.$executeRaw`
    INSERT INTO event_projection_claims (id, "eventId", "projectionKey", "subjectId")
    SELECT gen_random_uuid()::text, "eventId", 'transition.projected', "eventId" FROM event_projection_claims
    WHERE "projectionKey" = 'transition.claimed'
    ON CONFLICT DO NOTHING`

  user = (data: Record<string, unknown> = {}) => this.prisma.user.create({ data: { publicKey: randomBytes(32).toString('hex'), ...data } })

  /**
   * One trade + MOCK escrow per transition. 'claimed': the transition and its "projection owed" marker exist, nothing
   * was published (crash after the claim). 'published-twice': the same plus two durable events for the one transition
   * (a live publish overlapping PASS 3). 'unclaimed': the escrow is in its final status but no transition exists yet,
   * so a worker running the real emitEscrowTransition() claims and publishes it.
   */
  async seed(buyerId: string, n: number, modeOf: (i: number) => SeedMode = (i) => (i % 2 === 1 ? 'published-twice' : 'claimed')): Promise<Seeded[]> {
    const seeded: Seeded[] = []
    for (let i = 0; i < n; i++) {
      const kind = CYCLE[i % CYCLE.length]
      const spec = SPEC[kind]
      const mode = modeOf(i)
      const seller = await this.user()
      const offer = await this.liquidityRouter.createOffer({ userId: seller.id, asset: 'BTC', side: 'SELL', priceUsd: '60000', minAmount: AMOUNT, maxAmount: AMOUNT, paymentMethod: 'OTHER' })
      const trade = await this.tradeService.createTrade({ offerId: offer.id, counterpartyId: buyerId, amount: AMOUNT })
      const escrow = await this.prisma.escrow.create({
        data: { tradeId: trade.id, type: 'MOCK', status: spec.to as never, lockedAmount: AMOUNT, asset: 'BTC', txReleaseId: randomBytes(32).toString('hex'), ...(kind === 'RELEASE_RULED' ? { feeCharged: FEE } : {}) },
      })
      await this.prisma.trade.update({ where: { id: trade.id }, data: { escrowId: escrow.id, status: 'ACTIVE' } })
      let voucherId: string | null = null
      let disputeId: string | undefined
      if (kind === 'RELEASE_RULED') {
        const voucher = await this.user({ reputationScore: 10, totalTrades: 5 })
        voucherId = voucher.id
        disputeId = (await this.prisma.dispute.create({ data: { tradeId: trade.id, escrowId: escrow.id, openedBy: buyerId, reason: 'os-process', status: 'RESOLVED', ruling: 'RELEASE', arbiterId: 'k6-test-arbiter', resolvedAt: new Date() } })).id
        await this.prisma.vouch.create({ data: { voucherId: voucher.id, voucheeId: seller.id } })
      }
      seeded.push(await this.recordTransition(kind, mode, trade.id, escrow.id, seller.id, voucherId, disputeId))
    }
    return seeded
  }

  /** The transition of a seed in its final status, claimed (or not) and published as `mode` says. */
  private async recordTransition(kind: Kind, mode: SeedMode, tradeId: string, escrowId: string, sellerId: string, voucherId: string | null, disputeId?: string): Promise<Seeded> {
    const spec = SPEC[kind]
    let transitionId = ''
    if (mode !== 'unclaimed') {
      const transition = await this.prisma.escrowEvent.create({
        data: { escrowId, fromStatus: spec.from as never, toStatus: spec.to as never, triggeredBy: sellerId, entryHash: genesisEscrowHash(spec.from, spec.to, sellerId), prevHash: 'genesis' },
      })
      transitionId = transition.id
      await this.prisma.eventProjectionClaim.create({ data: { eventId: transition.id, projectionKey: 'transition.claimed', subjectId: escrowId, appliedAt: new Date(Date.now() - 600_000) } })
      // What emitEscrowTransition() records for a ruled settlement, so recovery can prove it was disputed.
      if (disputeId) await this.prisma.eventProjectionClaim.create({ data: { eventId: transition.id, projectionKey: 'transition.dispute-provenance', subjectId: disputeId } })
      if (mode === 'published-twice') {
        // Twice: a live publish overlapping PASS 3 leaves two durable eventIds for one source transition.
        for (let copy = 0; copy < 2; copy++) await this.eventBus.emit(spec.eventName, { escrowId, tradeId, from: spec.from, to: spec.to, triggeredBy: sellerId, transitionId: transition.id, ...(disputeId ? { disputeId } : {}) }, tradeId)
      }
    }
    return { kind, tradeId, escrowId, sellerId, voucherId, transitionId, mode, live: { escrowId, tradeId, from: spec.from, to: spec.to, triggeredBy: sellerId, eventName: spec.eventName, ...(disputeId ? { disputeId } : {}) } }
  }

  /** A participant with a real Ed25519 key, as a committed pair needs (user() has a random key and no secret). */
  async keyedUser(): Promise<{ id: string; secretKey: string }> {
    const nacl = require('tweetnacl')
    const k = nacl.sign.keyPair()
    const u = await this.prisma.user.create({ data: { publicKey: Buffer.from(k.publicKey).toString('hex') } })
    return { id: u.id, secretKey: Buffer.from(k.secretKey).toString('hex') }
  }

  /**
   * One refund of an escrow that was never funded (no address, no deposit, no evidence), with a REAL committed pair and its capacity
   * reservation: offer_capacity_try_release answers RELEASED:L2_NEVER_FUNDED_REFUND, and the refunded projection is what asks.
   */
  async seedNeverFundedRefund(buyer: { id: string; secretKey: string }, mode: SeedMode = 'claimed'): Promise<Seeded> {
    const seller = await this.keyedUser()
    const { createCommitmentFixture } = require('./helpers/committedPairFixture')
    const cfx = await createCommitmentFixture(this.prisma, { amount: '0.00100000', minAmount: '0.00100000', maker: seller, taker: buyer })
    const { tradeId, anchorRef, pairId } = await cfx.committedPair('ACTIVE')
    const escrow = await cfx.createTestEscrow({ type: 'MULTISIG', status: 'CREATED' }, { tradeId, pairId })
    await this.prisma.trade.update({ where: { id: tradeId }, data: { escrowId: escrow.id } })
    await this.prisma.intent.update({ where: { id: anchorRef }, data: { status: 'COMMITTED' } })
    await this.prisma.$executeRawUnsafe(`UPDATE escrows SET status='REFUNDED'::"EscrowStatus" WHERE id=$1`, escrow.id)
    const s = await this.recordTransition('REFUND_NEVER_FUNDED', mode, tradeId, escrow.id, seller.id, null)
    return { ...s, capacity: { anchorRef, logicalOfferId: cfx.logicalOfferId } }
  }

  /**
   * One Gen-2 refund whose capacity the database would give back: an admitted trade with a REAL committed pair (the commitment_pairs trigger
   * reserves AMOUNT of the seller's logical Offer), a MULTISIG_TAPROOT escrow REFUNDED through a recorded REFUND plan and broadcast,
   * and confirmed refund evidence at depth 3, so offer_capacity_try_release itself would answer RELEASED:L4_GEN2_CONFIRMED_REFUND (the same rows
   * as gen2Refunded() in offerCapacityOutcomeRule.test.ts). The transition itself is seeded like every other kind.
   */
  async seedGen2Refund(buyer: { id: string; secretKey: string }, mode: SeedMode = 'claimed'): Promise<Seeded> {
    const seller = await this.keyedUser()
    const { createCommitmentFixture } = require('./helpers/committedPairFixture')
    // amount = AMOUNT, in the envelope's 8-decimal form
    const cfx = await createCommitmentFixture(this.prisma, { rail: 'MULTISIG_TAPROOT', amount: '0.00100000', minAmount: '0.00100000', maker: seller, taker: buyer })
    const { tradeId, anchorRef, pairId } = await cfx.committedPair('ACTIVE')
    const escrow = await cfx.createTestEscrow({ type: 'MULTISIG_TAPROOT', status: 'CREATED' }, { tradeId, pairId })
    await this.prisma.trade.update({ where: { id: tradeId }, data: { escrowId: escrow.id } })
    // A funded escrow means its trade's Intent is COMMITTED (what the funding path leaves); the refund then moves it to FAILED.
    await this.prisma.intent.update({ where: { id: anchorRef }, data: { status: 'COMMITTED' } })
    const hex32 = () => randomBytes(32).toString('hex')
    const txid = hex32()
    await this.prisma.$executeRawUnsafe(`INSERT INTO gen2_escrow_public_policies ("escrowId",network,"internalXpub","leafKeys",descriptor,"policyVersion",address,"outputScript") VALUES ($1,'regtest',$2,array_fill('k'::text, ARRAY[10]),'tr(test)','pk2-qpzry9x8',$3,$4)`,
      escrow.id, `xpub-${hex32()}`, `bcrt1p${randomBytes(20).toString('hex')}`, `5120${hex32()}`)
    // The terminal status is set once: the database freezes it as soon as the settlement result exists.
    await this.prisma.$executeRawUnsafe(`UPDATE escrows SET status='REFUNDED'::"EscrowStatus", "txLockId"=$2, "txLockVout"=0, "txReleaseId"=$3 WHERE id=$1`, escrow.id, hex32(), txid)
    const planId = randomUUID()
    await this.prisma.$executeRawUnsafe(`INSERT INTO gen2_spend_plans (id,"escrowId",kind,path,payee,address,"valueSats","feeSats","maxFeeRateSatPerVb",txid,psbt) VALUES ($1,$2,'REFUND','BILATERAL','SELLER','bcrt1qpayee',1000,100,5,$3,'psbt')`, planId, escrow.id, txid)
    await this.prisma.$executeRawUnsafe(`INSERT INTO gen2_spend_broadcasts (id,"escrowId","planId",txid,"rawHex") VALUES ($1,$2,$3,$4,'00')`, randomUUID(), escrow.id, planId, txid)
    // 3 confirmations (observed at 100, tip 102) = GEN2_SPEND_CONFIRMATIONS.
    await this.prisma.$executeRawUnsafe(`INSERT INTO escrow_release_evidence (id,"escrowId",kind,txid,"observedAtHeight","tipHeightAtObservation","recordedAt") VALUES ($1,$2,'OBSERVED_CONFIRMED'::"EscrowFundingEvidenceKind",$3,100,102,now())`, randomUUID(), escrow.id, txid)
    const s = await this.recordTransition('REFUND_GEN2', mode, tradeId, escrow.id, seller.id, null)
    return { ...s, capacity: { anchorRef, logicalOfferId: cfx.logicalOfferId } }
  }

  /** The capacity reservation of a seed that has one (asserted to be exactly one) and what its logical Offer still holds open. */
  async capacityOf(s: Seeded): Promise<{ state: string; releaseKind: string | null; releasedAt: Date | null; amountSats: bigint; openSats: bigint }> {
    const rows = await this.prisma.$queryRaw<Array<{ state: string; releaseKind: string | null; releasedAt: Date | null; amount: string }>>`
      SELECT state::text AS state, "releaseKind"::text AS "releaseKind", "releasedAt", amount::text AS amount
      FROM offer_capacity_reservations WHERE "tradeIntentId" = ${s.capacity!.anchorRef}`
    expect({ tradeId: s.tradeId, reservations: rows.length }).toEqual({ tradeId: s.tradeId, reservations: 1 })
    const [o] = await this.prisma.$queryRaw<Array<{ open: string }>>`
      SELECT coalesce(sum(amount), 0)::text AS open FROM offer_capacity_reservations WHERE "logicalOfferId" = ${s.capacity!.logicalOfferId} AND state = 'RESERVED'`
    const r = rows[0]
    return { state: r.state, releaseKind: r.releaseKind, releasedAt: r.releasedAt, amountSats: SATS(r.amount), openSats: SATS(o.open) }
  }

  /** The transition ids as they are in the database now (an unclaimed seed has one only after a worker claimed it). */
  async transitionIds(seeded: Seeded[]): Promise<string[]> {
    const rows = await this.prisma.escrowEvent.findMany({ where: { escrowId: { in: seeded.map((s) => s.escrowId) } }, select: { id: true } })
    return rows.map((r) => r.id)
  }

  /** What each user must hold once every seeded transition was projected exactly once - derived from the seeds, not from the code. */
  expectedLedger(buyerId: string, seeded: Seeded[], held: ReadonlySet<string> = new Set()): Map<string, { trades: number; volume: bigint; fees: bigint; rep: number }> {
    const m = new Map<string, { trades: number; volume: bigint; fees: bigint; rep: number }>()
    const get = (id: string, rep = 0, trades = 0) => { if (!m.has(id)) m.set(id, { trades, volume: 0n, fees: 0n, rep }); return m.get(id)! }
    get(buyerId)
    for (const s of seeded) {
      const seller = get(s.sellerId)
      if (s.voucherId) get(s.voucherId, 10, 5)
      if (isRefund(s.kind)) continue
      for (const u of [get(buyerId), seller]) { u.trades += 1; u.volume += AMOUNT_SATS }
      if (s.kind === 'RELEASE_RULED') {
        for (const u of [get(buyerId), seller]) u.fees += FEE_SATS
        if (held.has(s.escrowId)) continue
        get(buyerId).rep += 2
        seller.rep -= 5
        get(s.voucherId!).rep -= 5
      }
    }
    return m
  }

  /**
   * Score notifications each user is owed, with no crash: one per outcome effect they took part in (neutral ones too),
   * by the transition that owes it. A burned vouch names no trade, so the voucher's carries tradeId null.
   */
  expectedScoreNotifications(buyerId: string, seeded: Seeded[], held: ReadonlySet<string> = new Set()): Map<string, Array<{ transitionId: string; tradeId: string | null }>> {
    const m = new Map<string, Array<{ transitionId: string; tradeId: string | null }>>()
    const add = (id: string, transitionId: string, tradeId: string | null) => m.set(id, [...(m.get(id) ?? []), { transitionId, tradeId }])
    for (const s of seeded) {
      if (held.has(s.escrowId)) continue
      add(buyerId, s.transitionId, s.tradeId)
      add(s.sellerId, s.transitionId, s.tradeId)
      if (s.voucherId) add(s.voucherId, s.transitionId, null)
    }
    return m
  }

  /** Plants a repeat of a score notification, as a redelivery with no rollback behind it would. */
  async repeatScoreNotification(userId: string, tradeId: string): Promise<void> {
    const user = (await this.prisma.user.findUnique({ where: { id: userId } }))!
    await this.eventBus.emit('reputation.score.updated', { userId, newScore: user.reputationScore, totalTrades: user.totalTrades, tradeId, ratingGiven: 0 }, tradeId)
  }

  async scoreNotifications(userId: string) {
    return this.prisma.$queryRaw<Array<{ newScore: number; totalTrades: number; tradeId: string | null; publishedAt: string }>>`
      SELECT (payload->>'newScore')::float AS "newScore", (payload->>'totalTrades')::int AS "totalTrades", payload->>'tradeId' AS "tradeId", "publishedAt"
      FROM durable_events WHERE "eventName" = 'reputation.score.updated' AND payload->>'userId' = ${userId}
      ORDER BY "publishedAt" ASC`
  }

  private async countEvents(eventName: string, correlationIds: string[]): Promise<Map<string, number>> {
    const rows = await this.prisma.$queryRaw<Array<{ id: string; n: bigint }>>`
      SELECT "correlationId" AS id, count(*) AS n FROM durable_events WHERE "eventName" = ${eventName} AND "correlationId" = ANY(${correlationIds}) GROUP BY 1`
    return new Map(rows.map((r) => [r.id, Number(r.n)]))
  }

  /**
   * The full economic and notification state, against what the seeds say it must be. Economic effects are exact (no
   * tolerance); notifications are at-least-once, so each may exceed what is owed by at most `maxRepeatedNotifications`
   * IN TOTAL - the number of transactions the test knows were rolled back after publishing (a kill inside the claim
   * transaction, or an effect failure a worker reported) - and may never fall short.
   */
  async verify(buyerId: string, seeded: Seeded[], o: { label: string; maxRepeatedNotifications?: number; excused?: string[] }): Promise<{ repeatedNotifications: number; durableByName: Record<string, number> }> {
    const sats = (d: Prisma.Decimal | null | undefined) => (d == null ? null : BigInt(new Prisma.Decimal(d).mul(1e8).toFixed(0)))
    // Only a seed no writer claimed can end up claimed by the reconciler, the one publisher with no disputeId to record.
    const transitionOf = new Map((await this.prisma.escrowEvent.findMany({ where: { escrowId: { in: seeded.map((s) => s.escrowId) } } })).map((t) => [t.escrowId, t.id]))
    const proven = new Set((await this.prisma.eventProjectionClaim.findMany({ where: { projectionKey: 'transition.dispute-provenance', eventId: { in: [...transitionOf.values()] } } })).map((c) => c.eventId))
    const held = new Set(seeded.filter((s) => s.kind === 'RELEASE_RULED' && !proven.has(transitionOf.get(s.escrowId) ?? '')).map((s) => s.escrowId))
    for (const s of seeded) if (held.has(s.escrowId)) expect({ escrowId: s.escrowId, mode: s.mode }).toEqual({ escrowId: s.escrowId, mode: 'unclaimed' })
    const ledger = this.expectedLedger(buyerId, seeded, held)
    const baseline = (id: string) => (seeded.some((s) => s.voucherId === id) ? 10 : 0)

    // 1. Every participant's counters, volume and fees: buyer, every seller, every voucher.
    for (const [id, exp] of ledger) {
      const u = (await this.prisma.user.findUnique({ where: { id } }))!
      expect({ who: id === buyerId ? 'buyer' : seeded.find((s) => s.sellerId === id) ? 'seller' : 'voucher', trades: u.totalTrades, volume: sats(u.totalVolumeBtc), fees: sats(u.cumulativeFeesObserved), rep: u.reputationScore, disputes: u.disputeCount })
        .toEqual({ who: id === buyerId ? 'buyer' : seeded.find((s) => s.sellerId === id) ? 'seller' : 'voucher', trades: exp.trades, volume: exp.volume, fees: exp.fees, rep: exp.rep, disputes: 0 })
    }

    // 2. Every transition: projected, the escrow itself untouched, exactly the projections its kind owes.
    for (const s of seeded) {
      const spec = SPEC[s.kind]
      const trade = (await this.prisma.trade.findUnique({ where: { id: s.tradeId } }))!
      expect(trade.status).toBe(isRefund(s.kind) ? 'CANCELLED' : 'COMPLETED')
      const escrow = (await this.prisma.escrow.findUnique({ where: { id: s.escrowId } }))!
      expect({ type: escrow.type, status: escrow.status, locked: sats(escrow.lockedAmount), fee: sats(escrow.feeCharged) })
        .toEqual({ type: s.kind === 'REFUND_GEN2' ? 'MULTISIG_TAPROOT' : s.kind === 'REFUND_NEVER_FUNDED' ? 'MULTISIG' : 'MOCK', status: spec.to, locked: AMOUNT_SATS, fee: s.kind === 'RELEASE_RULED' ? FEE_SATS : null })
      // A refund that was never funded gives its offer capacity back exactly once, by the amount it reserved; a Gen-2 refund with a
      // recorded spend keeps it here, whatever its evidence says. Checked before the claim list, so a wrong answer fails here, by name.
      if (s.capacity) {
        const kept = s.kind === 'REFUND_GEN2'
        const c = await this.capacityOf(s)
        expect({ tradeId: s.tradeId, state: c.state, releaseKind: c.releaseKind, released: c.releasedAt !== null, amountSats: c.amountSats, openSats: c.openSats })
          .toEqual({ tradeId: s.tradeId, state: kept ? 'RESERVED' : 'RELEASED', releaseKind: kept ? null : 'L2_NEVER_FUNDED_REFUND', released: !kept, amountSats: AMOUNT_SATS, openSats: kept ? AMOUNT_SATS : 0n })
      }
      const transitions = await this.prisma.escrowEvent.findMany({ where: { escrowId: s.escrowId } })
      expect(transitions).toHaveLength(1)
      const claims = await this.prisma.eventProjectionClaim.findMany({ where: { eventId: transitions[0].id } })
      expect(claims.map((c) => c.projectionKey).sort()).toEqual([...EXPECTED_CLAIMS[held.has(s.escrowId) ? 'RELEASE_HELD' : s.kind]].sort())
      if (s.voucherId) {
        const vouches = await this.prisma.vouch.findMany({ where: { voucherId: s.voucherId } })
        expect(vouches.length > 0 && vouches.every((v) => (v.burnedAt !== null) === !held.has(s.escrowId))).toBe(true)
      }
    }

    // 3. Notifications: never fewer than owed, repeats only as many as known rolled-back publications allow.
    let repeated = 0
    const surplus = (what: string, notice: string, actual: number, owed: number) => {
      expect({ what, atLeastOwed: actual >= owed }).toEqual({ what, atLeastOwed: true })
      repeated += actual - owed
      // With `excused`, each repeat must match a rolled-back publication of that same notification.
      if (o.excused) expect({ what, repeats: actual - owed, unexplained: Math.max(0, actual - owed - o.excused.filter((n) => n === notice).length) }).toEqual({ what, repeats: actual - owed, unexplained: 0 })
    }
    for (const [userId, owed] of this.expectedScoreNotifications(buyerId, seeded, held)) {
      const list = await this.scoreNotifications(userId)
      for (const { transitionId, tradeId } of owed) surplus(`score notifications of ${userId} for trade ${tradeId}`, `${transitionId}:score:${userId}:${tradeId}`, list.filter((n) => n.tradeId === tradeId).length, 1)
      expect({ userId, strays: list.filter((n) => !owed.some((x) => x.tradeId === n.tradeId)).map((n) => n.tradeId) }).toEqual({ userId, strays: [] })
      const persisted = (await this.prisma.user.findUnique({ where: { id: userId } }))!.reputationScore
      // The newest one reports the score the database holds; every one lies between the starting score and it.
      expect(list[list.length - 1].newScore).toBe(persisted)
      for (const n of list) expect(n.newScore >= Math.min(baseline(userId), persisted) && n.newScore <= Math.max(baseline(userId), persisted)).toBe(true)
    }
    const completed = await this.countEvents('openp2p.trade.completed', seeded.map((s) => s.tradeId))
    for (const s of seeded) surplus(`completed notification of ${s.tradeId}`, `${s.transitionId}:completed:${s.tradeId}`, completed.get(s.tradeId) ?? 0, isRefund(s.kind) ? 0 : 1)
    const burned = await this.countEvents('reputation.vouch.burned', seeded.map((s) => s.sellerId))
    for (const s of seeded) surplus(`vouch.burned notification of ${s.sellerId}`, `${s.transitionId}:burned:${s.sellerId}`, burned.get(s.sellerId) ?? 0, s.kind === 'RELEASE_RULED' && !held.has(s.escrowId) ? 1 : 0)
    const allowedRepeats = o.excused?.length ?? o.maxRepeatedNotifications ?? 0
    expect(repeated).toBeLessThanOrEqual(allowedRepeats)

    const durable = await this.prisma.durableEventRecord.groupBy({ by: ['eventName'], where: { correlationId: { in: [...seeded.map((s) => s.tradeId), ...seeded.map((s) => s.sellerId), ...seeded.flatMap((s) => (s.voucherId ? [s.voucherId] : []))] } }, _count: { _all: true } })
    const durableByName = Object.fromEntries(durable.map((d) => [d.eventName, d._count._all]))
    const buyer = (await this.prisma.user.findUnique({ where: { id: buyerId } }))!
    process.stdout.write(`[evidence] ${JSON.stringify({ label: o.label, transitions: seeded.length, buyer: { trades: buyer.totalTrades, volumeSats: String(sats(buyer.totalVolumeBtc)), feesSats: String(sats(buyer.cumulativeFeesObserved)), rep: buyer.reputationScore }, repeatedNotifications: repeated, allowedRepeats, durable: durableByName })}\n`)
    return { repeatedNotifications: repeated, durableByName }
  }
}

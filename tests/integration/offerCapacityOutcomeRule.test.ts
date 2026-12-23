/**
 * Offer capacity: the release rule by outcome (migration 20261222130000), real Postgres.
 * A completed sale consumes its capacity and a split stays retained (both rails); a cancellation without escrow (L1), a Gen-1 refund
 * proven final (L3) and a Gen-2 refund confirmed at depth >= 3 by the reorg sweep's evidence (L4) give it back; the L5 release
 * (a cancelled Gen-2 trade whose escrow is still CREATED) is disabled pending design and keeps the reservation. Repetition releases once; the unblock criterion (offer_capacity_settlement_proof) is
 * untouched; the deposit absence fact is written only through gen2_record_deposit_absence; the app callers never throw.
 */
import { Client } from 'pg'
import { randomUUID, randomBytes } from 'crypto'
import { readFileSync } from 'fs'
import { join } from 'path'
import { createPostgresIntegrationHarness } from './postgresTestHarness'
import { createCommitmentFixture } from './helpers/committedPairFixture'

describe("offer capacity by outcome: sale consumes, split retains, refunds and cancellations give back (real PG)", () => {
  jest.setTimeout(240_000)
  const pg = createPostgresIntegrationHarness()
  let prisma: any, db: Client, db2: Client
  let realFetch: typeof fetch
  const savedNetwork = process.env.MULTISIG_NETWORK
  beforeAll(async () => {
    process.env.MULTISIG_NETWORK = 'regtest' // the Gen-2 escrows here are regtest policies; the absence writer checks this node runs Gen-2 on that network
    await pg.probe()
    if (!pg.isAvailable()) return
    ;({ prisma } = require('../../src/common/database'))
    db = new Client({ connectionString: process.env.DATABASE_URL }); await db.connect()
    db2 = new Client({ connectionString: process.env.DATABASE_URL }); await db2.connect()
    // the absence writer refuses a height behind the highest one already recorded in this (reused) database
    tip = 900_000 + Number((await db.query(`SELECT greatest(coalesce((SELECT max("tipHeight") FROM gen2_deposit_absence_checks),0), coalesce((SELECT max("tipHeightAtObservation") FROM escrow_release_evidence),0), coalesce((SELECT max("tipHeightAtObservation") FROM escrow_funding_evidence),0))::int AS m`)).rows[0].m)
  })
  afterAll(async () => { if (savedNetwork === undefined) delete process.env.MULTISIG_NETWORK; else process.env.MULTISIG_NETWORK = savedNetwork; for (const c of [db, db2]) if (c) await c.end().catch(() => undefined); if (prisma) await prisma.$disconnect() })
  beforeEach(() => { realFetch = global.fetch })
  afterEach(() => { global.fetch = realFetch })
  const run = (name: string, fn: () => Promise<void>) => it(name, async () => { if (!pg.isAvailable()) return; await fn() })

  // ── helpers ────────────────────────────────────────────────────────────────────────────────────────────────
  const release = async (c: Client, anchor: string) => (await c.query(`SELECT offer_capacity_try_release($1) AS r`, [anchor])).rows[0].r as string
  const state = async (anchor: string) => (await db.query(`SELECT state, "releaseKind" FROM offer_capacity_reservations WHERE "tradeIntentId"=$1`, [anchor])).rows[0]
  const open = async (offer: string) => Number((await db.query(`SELECT coalesce(sum(amount),0)::text AS s FROM offer_capacity_reservations WHERE "logicalOfferId"=$1 AND state='RESERVED'`, [offer])).rows[0].s)
  const setEscrow = (id: string, sets: string) => db.query(`UPDATE escrows SET ${sets} WHERE id=$1`, [id])
  // the 2 ms sleep keeps a fact checked right after the cancel strictly later: both stamps are TIMESTAMP(3) and an equal ms reads as "before the cancel" (KEEP)
  const cancel = async (tradeId: string) => {
    await db.query(`UPDATE trades SET status='CANCELLED', "cancelledAt"=(clock_timestamp() AT TIME ZONE 'UTC') WHERE id=$1`, [tradeId])
    await db.query('SELECT pg_sleep(0.002)')
  }
  const T = (s: number) => new Date(Date.UTC(2026, 11, 18, 12, 0, s)).toISOString()
  const hex32 = () => randomBytes(32).toString('hex')
  let tip = 900_000 // strictly increasing; set from the database in beforeAll
  const nextTip = () => ++tip

  async function scenario(seed: number, rail: 'MULTISIG' | 'MULTISIG_TAPROOT', escrow: Record<string, unknown> | null = { status: 'CREATED' }, capacity?: string) {
    const fx = await createCommitmentFixture(prisma, { seed, ...(rail === 'MULTISIG_TAPROOT' ? { rail } : {}) })
    // a suite's own declaration (the fixture declares a huge one only when none exists); signature checked elsewhere, not by the trigger
    if (capacity) await db.query(`INSERT INTO offer_capacity ("ownerPublicKey","logicalOfferId","capacityTotal","capacityRevision","declaredAt","declaration","declarationSignature") VALUES ($1,$2,$3,1,now(),$4,$5)`,
      [fx.envelopeRow.ownerPublicKey, fx.logicalOfferId, capacity, JSON.stringify({ tag: 'sails-offer-capacity-v1' }), 'ab'.repeat(64)])
    const c = await fx.committedPair()
    const e = escrow ? await fx.createTestEscrow({ type: rail, ...escrow }, { tradeId: c.tradeId, pairId: c.pairId }) : null
    return { fx, ...c, escrow: e, offer: fx.logicalOfferId as string }
  }
  const releaseEv = (escrowId: string, kind: string, txid: string | null, h: number | null, tipH: number | null, at: string) => db.query(
    `INSERT INTO escrow_release_evidence (id,"escrowId",kind,txid,"observedAtHeight","tipHeightAtObservation","recordedAt") VALUES ($1,$2,$3::"EscrowFundingEvidenceKind",$4,$5,$6,$7)`,
    [randomUUID(), escrowId, kind, txid, h, tipH, at])
  const fundingEv = (escrowId: string, kind: string, at: string) => db.query(
    `INSERT INTO escrow_funding_evidence (id,"escrowId",kind,"recordedAt") VALUES ($1,$2,$3::"EscrowFundingEvidenceKind",$4)`, [randomUUID(), escrowId, kind, at])
  const publicPolicy = async (escrowId: string) => {
    const address = `bcrt1p${randomBytes(20).toString('hex')}`
    await db.query(`INSERT INTO gen2_escrow_public_policies ("escrowId",network,"internalXpub","leafKeys",descriptor,"policyVersion",address,"outputScript") VALUES ($1,'regtest',$2,array_fill('k'::text, ARRAY[10]),'tr(test)','pk2-qpzry9x8',$3,$4)`,
      [escrowId, `xpub-${randomUUID()}`, address, `5120${hex32()}`])
    return address
  }
  const v1Policy = async (escrowId: string) => {
    const address = `bcrt1q${randomBytes(20).toString('hex')}`
    await db.query(`INSERT INTO gen2_escrow_policies ("escrowId",network,template,keys,"descriptorChecksum",address,"outputScript") VALUES ($1,'regtest','test-v1',array_fill('k'::text, ARRAY[6]),'qpzry9x8',$2,$3)`,
      [escrowId, address, `0020${hex32()}`])
    return address
  }
  const absence = (c: Client, escrowId: string, address: string, chain = 0, mempool = 0, tipH = nextTip()) =>
    c.query(`SELECT gen2_record_deposit_absence($1,$2,$3,$4,$5,'test') AS id`, [escrowId, address, chain, mempool, tipH]).then((r) => r.rows[0].id as string)

  /** A Gen-2 escrow funded, then closed (REFUNDED by default) through a recorded plan/broadcast and transition; evidence added per case.
   *  The terminal status is set once: the database freezes it as soon as the settlement result exists. */
  async function gen2Refunded(seed: number, opts: { kind?: string; path?: string; planTxid?: string; event?: boolean; status?: string; txid?: string } = {}) {
    const s = await scenario(seed, 'MULTISIG_TAPROOT')
    const txid = opts.txid ?? hex32()
    await publicPolicy(s.escrow.id)
    const status = opts.status ?? 'REFUNDED'
    await setEscrow(s.escrow.id, `status='${status}'::"EscrowStatus", "txLockId"='${hex32()}', "txLockVout"=0, "txReleaseId"='${txid}'`)
    const planId = randomUUID()
    await db.query(`INSERT INTO gen2_spend_plans (id,"escrowId",kind,path,payee,address,"valueSats","feeSats","maxFeeRateSatPerVb",txid,psbt) VALUES ($1,$2,$3,$4,$5,'bcrt1qpayee',1000,100,5,$6,'psbt')`,
      [planId, s.escrow.id, opts.kind ?? 'REFUND', opts.path ?? 'BILATERAL', (opts.kind ?? 'REFUND') === 'REFUND' ? 'SELLER' : 'BUYER', opts.planTxid ?? txid])
    await db.query(`INSERT INTO gen2_spend_broadcasts (id,"escrowId","planId",txid,"rawHex") VALUES ($1,$2,$3,$4,'00')`, [randomUUID(), s.escrow.id, planId, txid])
    if (opts.event !== false) await db.query(`INSERT INTO escrow_events (id,"escrowId","fromStatus","toStatus","triggeredBy") VALUES ($1,$2,'FUNDS_LOCKED',$3::"EscrowStatus",'test')`, [randomUUID(), s.escrow.id, status])
    return { ...s, txid }
  }
  /** A Gen-1 escrow funded and closed with a recorded payout (txid), in the given terminal status; the fixture policy depth is 2. */
  async function gen1Final(seed: number, status: string, capacity?: string, txid = hex32()) {
    const s = await scenario(seed, 'MULTISIG', { status: 'CREATED', multisigAddr: `tb1qfunded-${randomUUID()}`, txLockId: `lock-${randomUUID()}`, txLockVout: 0 }, capacity)
    await setEscrow(s.escrow.id, `status='${status}'::"EscrowStatus", "txReleaseId"='${txid}', "feePolicyVersionId"=(SELECT "feePolicyVersionId" FROM commitment_pairs WHERE id='${s.pairId}')`)
    await fundingEv(s.escrow.id, 'OBSERVED_CONFIRMED', T(1))
    return { ...s, txid }
  }

  /** A Gen-1 escrow refunded without ever having an address or a deposit (L2). */
  async function neverFunded(seed: number) {
    const s = await scenario(seed, 'MULTISIG')
    await setEscrow(s.escrow.id, `status='REFUNDED'::"EscrowStatus"`)
    return s
  }

  // ── 1, 2. a completed sale does NOT reopen capacity (both rails) ───────────────────────────────────────────────
  run("1. Gen-1 completed sale, final at depth: KEEP:sale_consumes_capacity; the capacity stays consumed and a reservation above what is left is refused", async () => {
    const s = await gen1Final(0x31, 'COMPLETED', '0.01000000')
    await releaseEv(s.escrow.id, 'OBSERVED_CONFIRMED', s.txid, 100, 110, T(2))
    const before = await open(s.offer)
    expect(await release(db, s.anchorRef)).toBe('KEEP:sale_consumes_capacity')
    expect(await state(s.anchorRef)).toEqual({ state: 'RESERVED', releaseKind: null })
    expect(await open(s.offer)).toBe(before)
    // capacity 0.01, the sold trade holds 0.005: one more 0.005 fits, the next is refused because the sold volume still counts
    await s.fx.committedPair()
    const refused = await s.fx.committedPair().then(() => 'COMMITTED', (e: any) => `${e?.code ?? ''} ${e?.message ?? e}`)
    expect(refused).toContain('E25_OFFER_CAPACITY_EXCEEDED')
  })

  run("2. Gen-2 completed sale with a RELEASE broadcast confirmed at depth 3: KEEP:sale_consumes_capacity", async () => {
    const s = await gen2Refunded(0x32, { kind: 'RELEASE', status: 'COMPLETED' })
    await releaseEv(s.escrow.id, 'OBSERVED_CONFIRMED', s.txid, 100, 102, T(2))
    expect(await release(db, s.anchorRef)).toBe('KEEP:sale_consumes_capacity')
    expect((await state(s.anchorRef)).state).toBe('RESERVED')
  })

  // ── 3. Gen-1 confirmed refund, evidence as the sweep writes it ─────────────────────────────────────────────────
  run("3. Gen-1 refund: one confirmed observation at the policy depth (as the sweep records it) => RELEASED:L3; a shallow observation alone is KEEP", async () => {
    const s = await gen1Final(0x33, 'REFUNDED')
    await releaseEv(s.escrow.id, 'OBSERVED_CONFIRMED', s.txid, 100, 101, T(2)) // the sweep's single first-observation row, depth 2
    expect(await release(db, s.anchorRef)).toBe('RELEASED:L3_FINALIZED_SETTLEMENT')
    expect(await open(s.offer)).toBe(0)
    const shallow = await gen1Final(0x34, 'REFUNDED')
    await releaseEv(shallow.escrow.id, 'OBSERVED_CONFIRMED', shallow.txid, 100, 100, T(2)) // depth 1 < 2; the reorg sweep records the deeper one (test 13c)
    expect(await release(db, shallow.anchorRef)).toBe('KEEP:release_not_deep_enough')
  })

  // ── 4. Gen-2 confirmed refund (L4) and its adversarial cases ───────────────────────────────────────────────────
  run("4. Gen-2 refund: REFUND plan = broadcast = txReleaseId, REFUNDED transition, evidence at depth 3 => RELEASED:L4 (BILATERAL and SELLER_WITH_QUORUM)", async () => {
    for (const [seed, path] of [[0x41, 'BILATERAL'], [0x42, 'SELLER_WITH_QUORUM']] as const) {
      const s = await gen2Refunded(seed, { path })
      expect(await release(db, s.anchorRef)).toBe('KEEP:no_release_evidence') // what the refunded event sees: the sweep has not observed yet
      await releaseEv(s.escrow.id, 'OBSERVED_CONFIRMED', s.txid, 100, 102, T(2))
      expect(await release(db, s.anchorRef)).toBe('RELEASED:L4_GEN2_CONFIRMED_REFUND')
      expect(await state(s.anchorRef)).toEqual({ state: 'RELEASED', releaseKind: 'L4_GEN2_CONFIRMED_REFUND' })
      expect(await open(s.offer)).toBe(0)
      const proof = JSON.parse((await db.query(`SELECT "releaseProof" FROM offer_capacity_reservations WHERE "tradeIntentId"=$1`, [s.anchorRef])).rows[0].releaseProof)
      expect(proof).toMatchObject({ rule: 'L4', escrowId: s.escrow.id, broadcastTxid: s.txid, observedAtHeight: 100, tipHeightAtObservation: 102, required: 3 })
    }
  })

  run("4b. Gen-2 refund adversarial: depth 2, a later reorg, a tie, another txid, a RELEASE plan, plan/broadcast mismatch, no transition, an open dispute => all KEEP", async () => {
    const cases: Array<[number, (s: any) => Promise<void>, string]> = [
      [0x43, async (s) => { await releaseEv(s.escrow.id, 'OBSERVED_CONFIRMED', s.txid, 100, 101, T(2)) }, 'KEEP:release_not_deep_enough'],
      [0x44, async (s) => { await releaseEv(s.escrow.id, 'OBSERVED_CONFIRMED', s.txid, 100, 110, T(2)); await releaseEv(s.escrow.id, 'REORGED_INVALIDATED', s.txid, null, null, T(3)) }, 'KEEP:release_not_confirmed_or_reorged'],
      [0x45, async (s) => { await releaseEv(s.escrow.id, 'OBSERVED_CONFIRMED', s.txid, 100, 110, T(2)); await releaseEv(s.escrow.id, 'AMBIGUOUS', null, null, null, T(2)) }, 'KEEP:release_evidence_tie'],
      [0x46, async (s) => { await releaseEv(s.escrow.id, 'OBSERVED_CONFIRMED', hex32(), 100, 110, T(2)) }, 'KEEP:release_evidence_other_txid'],
      [0x49, async (s) => {
        await releaseEv(s.escrow.id, 'OBSERVED_CONFIRMED', s.txid, 100, 110, T(2))
        await db.query(`INSERT INTO disputes (id,"tradeId","escrowId","openedBy",reason,"updatedAt") VALUES ($1,$2,$3,'buyer','test',now())`, [randomUUID(), s.tradeId, s.escrow.id])
      }, 'KEEP:open_dispute'],
    ]
    for (const [seed, arrange, reason] of cases) {
      const s = await gen2Refunded(seed)
      await arrange(s)
      expect([seed, await release(db, s.anchorRef)]).toEqual([seed, reason])
      expect((await state(s.anchorRef)).state).toBe('RESERVED')
    }
    const relPlan = await gen2Refunded(0x47, { kind: 'RELEASE' })
    await releaseEv(relPlan.escrow.id, 'OBSERVED_CONFIRMED', relPlan.txid, 100, 110, T(2))
    expect(await release(db, relPlan.anchorRef)).toBe('KEEP:gen2_spend_not_refund')
    const mismatch = await gen2Refunded(0x48, { planTxid: hex32() })
    await releaseEv(mismatch.escrow.id, 'OBSERVED_CONFIRMED', mismatch.txid, 100, 110, T(2))
    expect(await release(db, mismatch.anchorRef)).toBe('KEEP:gen2_broadcast_mismatch')
    const noEvent = await gen2Refunded(0x4a, { event: false })
    await releaseEv(noEvent.escrow.id, 'OBSERVED_CONFIRMED', noEvent.txid, 100, 110, T(2))
    expect(await release(db, noEvent.anchorRef)).toBe('KEEP:gen2_refund_transition_not_recorded')
  })

  // ── 5. the depth literal is pinned to GEN2_SPEND_CONFIRMATIONS ─────────────────────────────────────────────────
  run("5. the L4 depth literal in the database equals GEN2_SPEND_CONFIRMATIONS (gen2-gate.ts) and the literal in the migration file", async () => {
    const gate = readFileSync(join(__dirname, '../../src/modules/open-settlement/gen2-gate.ts'), 'utf8')
    const constant = Number(/export const GEN2_SPEND_CONFIRMATIONS = (\d+)/.exec(gate)![1])
    const src = (await db.query(`SELECT prosrc FROM pg_proc WHERE proname='offer_capacity_release_proof'`)).rows[0].prosrc as string
    const inDb = [...src.matchAll(/"observedAtHeight" \+ 1\) < (\d+)/g)].map((m) => Number(m[1]))
    const file = readFileSync(join(__dirname, '../../prisma/migrations/20261222130000_offer_capacity_outcome_rule/migration.sql'), 'utf8')
    const inFile = [...file.matchAll(/"observedAtHeight" \+ 1\) < (\d+)/g)].map((m) => Number(m[1]))
    expect(inDb).toEqual([constant])
    expect(inFile).toEqual([constant])
    expect(/"required":(\d+)/.exec(src)![1]).toBe(String(constant))
  })

  const refusedPair = (fx: any) => fx.committedPair().then(() => 'COMMITTED', (e: any) => `${e?.code ?? ''} ${e?.message ?? e}`)
  // ── 6. L5 release disabled pending design: a cancelled Gen-2 trade with its escrow still CREATED keeps its reservation ──────
  const DISABLED = 'KEEP:l5_release_disabled_pending_design'

  run("6a. L5 disabled: every case that used to release (no address ever, a v1 0/0 fact, a v2 0/0 fact) keeps the reservation; a live trade keeps its own reason; the writer still checks the address", async () => {
    const noAddr = await scenario(0x61, 'MULTISIG_TAPROOT')
    expect(await release(db, noAddr.anchorRef)).toBe('KEEP:escrow_not_terminal_CREATED') // trade still live
    await cancel(noAddr.tradeId)
    expect(await release(db, noAddr.anchorRef)).toBe(DISABLED)

    const v1 = await scenario(0x62, 'MULTISIG_TAPROOT'); const v1Addr = await v1Policy(v1.escrow.id)
    await cancel(v1.tradeId)
    await expect(absence(db, v1.escrow.id, `bcrt1q${randomBytes(20).toString('hex')}`)).rejects.toThrow(/not the deposit address/)
    await absence(db, v1.escrow.id, v1Addr)
    expect(await release(db, v1.anchorRef)).toBe(DISABLED)

    const v2 = await scenario(0x63, 'MULTISIG_TAPROOT'); const v2Addr = await publicPolicy(v2.escrow.id)
    await cancel(v2.tradeId); await absence(db, v2.escrow.id, v2Addr)
    expect(await release(db, v2.anchorRef)).toBe(DISABLED)

    for (const s of [noAddr, v1, v2]) {
      expect(await state(s.anchorRef)).toEqual({ state: 'RESERVED', releaseKind: null })
      expect(await open(s.offer)).toBeGreaterThan(0)
    }
    const live = await scenario(0x6c, 'MULTISIG_TAPROOT'); const liveAddr = await publicPolicy(live.escrow.id)
    await absence(db, live.escrow.id, liveAddr)
    expect(await release(db, live.anchorRef)).toBe('KEEP:escrow_not_terminal_CREATED')
  })

  run("6b. L5 disabled: a reservation kept by the disabled rule stays RESERVED through every later escrow status of its trade (FUNDS_LOCKED, PAYMENT_PENDING, COMPLETED with release evidence at depth 3), and the Offer's reserved total does not change", async () => {
    const s = await scenario(0x64, 'MULTISIG_TAPROOT')
    const addr = await publicPolicy(s.escrow.id)
    const before = await open(s.offer)
    expect(before).toBeGreaterThan(0)
    await cancel(s.tradeId)
    await absence(db, s.escrow.id, addr)
    expect(await release(db, s.anchorRef)).toBe(DISABLED)
    // a later escrow status: FUNDS_LOCKED with its funding evidence
    await setEscrow(s.escrow.id, `status='FUNDS_LOCKED'::"EscrowStatus", "txLockId"='${hex32()}', "txLockVout"=0`)
    await fundingEv(s.escrow.id, 'OBSERVED_CONFIRMED', new Date().toISOString())
    expect(await release(db, s.anchorRef)).toMatch(/^KEEP:/)
    await setEscrow(s.escrow.id, `status='PAYMENT_PENDING'::"EscrowStatus"`)
    expect(await release(db, s.anchorRef)).toMatch(/^KEEP:/)
    // a later escrow status: COMPLETED with its recorded plan, broadcast, transition and evidence at depth 3
    const txid = hex32(); const planId = randomUUID()
    await setEscrow(s.escrow.id, `status='COMPLETED'::"EscrowStatus", "txReleaseId"='${txid}'`)
    await db.query(`INSERT INTO gen2_spend_plans (id,"escrowId",kind,path,payee,address,"valueSats","feeSats","maxFeeRateSatPerVb",txid,psbt) VALUES ($1,$2,'RELEASE','BILATERAL','BUYER','bcrt1qpayee',1000,100,5,$3,'psbt')`, [planId, s.escrow.id, txid])
    await db.query(`INSERT INTO gen2_spend_broadcasts (id,"escrowId","planId",txid,"rawHex") VALUES ($1,$2,$3,$4,'00')`, [randomUUID(), s.escrow.id, planId, txid])
    await db.query(`INSERT INTO escrow_events (id,"escrowId","fromStatus","toStatus","triggeredBy") VALUES ($1,$2,'PAYMENT_PENDING','COMPLETED','test')`, [randomUUID(), s.escrow.id])
    await releaseEv(s.escrow.id, 'OBSERVED_CONFIRMED', txid, 100, 102, new Date().toISOString())
    expect(await release(db, s.anchorRef)).toBe('KEEP:sale_consumes_capacity')
    expect(await state(s.anchorRef)).toEqual({ state: 'RESERVED', releaseKind: null })
    expect(await open(s.offer)).toBe(before) // the reserved total is unchanged: the admission check counts it (test 1 shows the refusal)
  })

  run("6-writer. the absence writer: database clock only (an INSERT with another date is re-stamped), validation of escrow/rail/counts/height, append-only (UPDATE, DELETE, TRUNCATE refused)", async () => {
    const s = await scenario(0x75, 'MULTISIG_TAPROOT'); const addr = await publicPolicy(s.escrow.id)
    await db.query(`INSERT INTO gen2_deposit_absence_checks (id,"escrowId",address,"chainTxCount","mempoolTxCount","tipHeight","checkedAt",source) VALUES ($1,$2,$3,0,0,$4,'2000-01-01','direct')`, [randomUUID(), s.escrow.id, addr, nextTip()])
    const stamped = (await db.query(`SELECT "checkedAt" > (clock_timestamp() AT TIME ZONE 'UTC') - interval '1 minute' AS fresh FROM gen2_deposit_absence_checks WHERE source='direct' AND "escrowId"=$1`, [s.escrow.id])).rows[0].fresh
    expect(stamped).toBe(true)
    const g1 = await scenario(0x76, 'MULTISIG')
    await expect(absence(db, g1.escrow.id, addr)).rejects.toThrow(/not a Gen-2 escrow/)
    const noPol = await scenario(0x77, 'MULTISIG_TAPROOT')
    await expect(absence(db, noPol.escrow.id, addr)).rejects.toThrow(/no deposit address/)
    await expect(absence(db, s.escrow.id, addr, -1, 0)).rejects.toThrow(/counts must be >= 0/)
    await expect(absence(db, s.escrow.id, addr, 0, 0, 1)).rejects.toThrow(/behind the highest recorded height/)
    await expect(db.query(`UPDATE gen2_deposit_absence_checks SET "chainTxCount"=0 WHERE "escrowId"=$1`, [s.escrow.id])).rejects.toThrow()
    await expect(db.query(`DELETE FROM gen2_deposit_absence_checks WHERE "escrowId"=$1`, [s.escrow.id])).rejects.toThrow()
    await expect(db.query(`TRUNCATE gen2_deposit_absence_checks`)).rejects.toThrow()
    const fn = (await db.query(`SELECT prosrc FROM pg_proc WHERE proname='gen2_record_deposit_absence'`)).rows[0].prosrc as string
    expect(fn).not.toMatch(/\bEXECUTE\b/) // no dynamic SQL
    expect(fn.match(/\b(INSERT|UPDATE|DELETE|TRUNCATE)\b/g)).toEqual(['INSERT']) // its one write
  })

  // ── 7, 8. cancellation without escrow; split retains ───────────────────────────────────────────────────────────
  run("7. cancelled trade without escrow => RELEASED:L1 (unchanged)", async () => {
    const s = await scenario(0x78, 'MULTISIG', null)
    await cancel(s.tradeId)
    expect(await release(db, s.anchorRef)).toBe('RELEASED:L1_TRADE_CANCELLED_NO_ESCROW')
  })

  run("8. a split retains on both rails: KEEP:split_retained_until_rule even when final", async () => {
    const g1 = await gen1Final(0x81, 'SPLIT')
    await releaseEv(g1.escrow.id, 'OBSERVED_CONFIRMED', g1.txid, 100, 110, T(2))
    expect(await release(db, g1.anchorRef)).toBe('KEEP:split_retained_until_rule')
    const g2 = await gen2Refunded(0x82, { status: 'SPLIT' })
    await releaseEv(g2.escrow.id, 'OBSERVED_CONFIRMED', g2.txid, 100, 110, T(2))
    expect(await release(db, g2.anchorRef)).toBe('KEEP:split_retained_until_rule')
  })

  // ── 9. repetition releases once ────────────────────────────────────────────────────────────────────────────────
  run("9. repetition: the same closure processed again (sequential, two concurrent sessions) releases ONCE; the capacity comes back once", async () => {
    const s = await gen2Refunded(0x91)
    await releaseEv(s.escrow.id, 'OBSERVED_CONFIRMED', s.txid, 100, 102, T(2))
    const rs = await Promise.all([release(db, s.anchorRef), release(db2, s.anchorRef)])
    expect(rs.filter((x) => x.startsWith('RELEASED:'))).toHaveLength(1)
    expect(rs.filter((x) => x === 'NOOP:already_released')).toHaveLength(1)
    expect(await release(db, s.anchorRef)).toBe('NOOP:already_released')
    expect(await open(s.offer)).toBe(0)
  })

  // ── 10. the reorg sweep is the main path for a confirmed refund ────────────────────────────────────────────────
  const blockHashAt = (h: number) => h.toString(16).padStart(64, '0')
  function mockChain(txid: string, tipHeight: number, blockHeight: number, canonicalAt: (h: number) => string = blockHashAt) {
    const tx = new (require('bitcoinjs-lib').Transaction)()
    tx.addInput(Buffer.alloc(32, 0xee), 0); tx.addOutput(Buffer.from(`0014${'22'.repeat(20)}`, 'hex'), 1000n)
    global.fetch = jest.fn(async (url: string) => {
      if (url.includes('/blocks/tip/height')) return { ok: true, status: 200, text: async () => String(tipHeight) } as any
      if (url.includes(`/tx/${txid}/hex`)) return { ok: true, status: 200, text: async () => tx.toHex() } as any
      if (url.includes(`/tx/${txid}/status`)) return { ok: true, status: 200, json: async () => ({ confirmed: true, block_height: blockHeight, block_hash: blockHashAt(blockHeight) }) } as any
      if (url.includes('/block-height/')) return { ok: true, status: 200, text: async () => canonicalAt(Number(url.split('/block-height/')[1])) } as any // the canonical chain
      return { ok: false, status: 400, json: async () => ({}), text: async () => '' } as any // every other escrow of the shared database: a failed read
    }) as any
  }

  run("10. the reorg sweep gives a confirmed Gen-2 refund back in the pass that records its evidence (event saw KEEP); next pass NOOP; a buriedEnough refund is released before the continue", async () => {
    const { sweepMultisigReleaseReorgs } = require('../../src/modules/open-settlement/multisig-release-reorg-sweep')
    const s = await gen2Refunded(0xa1)
    expect(await release(db, s.anchorRef)).toBe('KEEP:no_release_evidence')
    mockChain(s.txid, 102, 100)
    const first = await sweepMultisigReleaseReorgs()
    expect(first.observedBaseline).toContain(s.escrow.id)
    expect(first.capacity).toContainEqual({ escrowId: s.escrow.id, outcome: 'RELEASED:L4_GEN2_CONFIRMED_REFUND' })
    expect(await open(s.offer)).toBe(0)
    const second = await sweepMultisigReleaseReorgs()
    expect(second.capacity).toContainEqual({ escrowId: s.escrow.id, outcome: 'NOOP:already_released' })

    const buried = await gen2Refunded(0xa2)
    await releaseEv(buried.escrow.id, 'OBSERVED_CONFIRMED', buried.txid, 100, 102, T(2)) // recorded earlier; reservation still RESERVED
    mockChain(buried.txid, 100 + 10_000, 100) // far beyond the safety window: buriedEnough
    const pass = await sweepMultisigReleaseReorgs()
    expect(pass.buriedEnough).toContain(buried.escrow.id)
    expect(pass.capacity).toContainEqual({ escrowId: buried.escrow.id, outcome: 'RELEASED:L4_GEN2_CONFIRMED_REFUND' })

    const sale = await gen2Refunded(0xa3, { kind: 'RELEASE', status: 'COMPLETED' })
    mockChain(sale.txid, 102, 100)
    const salePass = await sweepMultisigReleaseReorgs()
    expect(salePass.observedBaseline).toContain(sale.escrow.id)
    expect(salePass.capacity.map((c: any) => c.escrowId)).not.toContain(sale.escrow.id) // a sale is never asked
    expect((await state(sale.anchorRef)).state).toBe('RESERVED')
  })

  // ── 10b. a Gen-2 refund first seen shallow is observed once more at the spend depth, then given back ───────────
  run("10b. the reorg sweep: a Gen-2 refund first seen at depth 1 is KEEP; once the same spend in the same block is 3 deep, one new observation and RELEASED:L4; no third row; a spend moved to another block is KEEP with one new observation of that block", async () => {
    const { sweepMultisigReleaseReorgs } = require('../../src/modules/open-settlement/multisig-release-reorg-sweep')
    const rows = async (escrowId: string) => (await db.query(`SELECT kind::text, "observedAtHeight", "tipHeightAtObservation" FROM escrow_release_evidence WHERE "escrowId"=$1 ORDER BY "recordedAt", id`, [escrowId])).rows
    const s = await gen2Refunded(0xd5)
    mockChain(s.txid, 100, 100) // first seen in the tip block: depth 1
    const first = await sweepMultisigReleaseReorgs()
    expect(first.observedBaseline).toContain(s.escrow.id)
    expect(first.capacity.map((c: any) => c.escrowId)).not.toContain(s.escrow.id) // 1 deep now: not asked (re-observation)
    expect((await state(s.anchorRef)).state).toBe('RESERVED')
    mockChain(s.txid, 102, 100) // same block, now 3 deep
    const second = await sweepMultisigReleaseReorgs()
    expect(second.capacity).toContainEqual({ escrowId: s.escrow.id, outcome: 'RELEASED:L4_GEN2_CONFIRMED_REFUND' })
    expect(await rows(s.escrow.id)).toEqual([
      { kind: 'OBSERVED_CONFIRMED', observedAtHeight: 100, tipHeightAtObservation: 100 },
      { kind: 'OBSERVED_CONFIRMED', observedAtHeight: 100, tipHeightAtObservation: 102 },
    ])
    mockChain(s.txid, 110, 100)
    const third = await sweepMultisigReleaseReorgs()
    expect(third.capacity).toContainEqual({ escrowId: s.escrow.id, outcome: 'NOOP:already_released' })
    expect(await rows(s.escrow.id)).toHaveLength(2)

    const moved = await gen2Refunded(0xd6)
    await releaseEv(moved.escrow.id, 'OBSERVED_CONFIRMED', moved.txid, 100, 100, T(2))
    mockChain(moved.txid, 110, 104) // the spend now sits in block 104: not the observed block, so it is not given back this pass
    const pass = await sweepMultisigReleaseReorgs()
    expect(pass.capacity.map((c: any) => c.escrowId)).not.toContain(moved.escrow.id)
    expect((await state(moved.anchorRef)).state).toBe('RESERVED')
    expect(await rows(moved.escrow.id)).toEqual([
      { kind: 'OBSERVED_CONFIRMED', observedAtHeight: 100, tipHeightAtObservation: 100 },
      { kind: 'OBSERVED_CONFIRMED', observedAtHeight: 104, tipHeightAtObservation: 110 },
    ])
  })

  // ── 10d. a deep observation is not trusted after a failed give-back: the spend is observed again first ──────────
  run("10d. the reorg sweep: the give-back fails with the refund 3 deep; the same refund is then mined in another block: KEEP with one new observation; once that block is 3 deep: RELEASED:L4 once; the next pass is NOOP with no new row and no block", async () => {
    const { sweepMultisigReleaseReorgs } = require('../../src/modules/open-settlement/multisig-release-reorg-sweep')
    const releaseMod = require('../../src/modules/open-liquidity/offer-capacity-release')
    const rows = async (escrowId: string) => (await db.query(`SELECT kind::text, "observedAtHeight", "tipHeightAtObservation" FROM escrow_release_evidence WHERE "escrowId"=$1 ORDER BY "recordedAt", id`, [escrowId])).rows
    const s = await gen2Refunded(0xd7)
    await releaseEv(s.escrow.id, 'OBSERVED_CONFIRMED', s.txid, 100, 102, T(2)) // 3 deep when recorded
    // pass 1: the release call fails (a database error returns null, test 11): the reservation stays
    const failing = jest.spyOn(releaseMod, 'releaseOfferCapacityForEscrow').mockResolvedValueOnce(null)
    mockChain(s.txid, 104, 100)
    expect((await sweepMultisigReleaseReorgs()).capacity).toContainEqual({ escrowId: s.escrow.id, outcome: null })
    failing.mockRestore()
    expect((await state(s.anchorRef)).state).toBe('RESERVED')
    // pass 2: reorg, the same refund now sits in block 104 (2 deep): the historical depth-3 row is not trusted
    mockChain(s.txid, 105, 104)
    expect((await sweepMultisigReleaseReorgs()).capacity.map((c: any) => c.escrowId)).not.toContain(s.escrow.id)
    expect((await state(s.anchorRef)).state).toBe('RESERVED')
    expect(await rows(s.escrow.id)).toEqual([
      { kind: 'OBSERVED_CONFIRMED', observedAtHeight: 100, tipHeightAtObservation: 102 },
      { kind: 'OBSERVED_CONFIRMED', observedAtHeight: 104, tipHeightAtObservation: 105 },
    ])
    // pass 3: block 104 is 3 deep: one deeper observation, then RELEASED:L4
    mockChain(s.txid, 106, 104)
    expect((await sweepMultisigReleaseReorgs()).capacity).toContainEqual({ escrowId: s.escrow.id, outcome: 'RELEASED:L4_GEN2_CONFIRMED_REFUND' })
    expect((await state(s.anchorRef)).state).toBe('RELEASED')
    expect(await rows(s.escrow.id)).toHaveLength(3)
    // pass 4: already released, same block, deep: NOOP, no new row and the Offer is not blocked
    mockChain(s.txid, 120, 104)
    expect((await sweepMultisigReleaseReorgs()).capacity).toContainEqual({ escrowId: s.escrow.id, outcome: 'NOOP:already_released' })
    expect(await rows(s.escrow.id)).toHaveLength(3)
    expect(await openBlocks(s.escrow.id)).toEqual([])
  })

  // ── 10e. same height, another block: the canonical chain has a different block at the height the spend names ────
  run("10e. the reorg sweep: a Gen-2 refund 3 deep whose block at that height is not the canonical one is KEEP, nothing is recorded and the reservation stays RESERVED; with the canonical block it is RELEASED:L4", async () => {
    const { sweepMultisigReleaseReorgs } = require('../../src/modules/open-settlement/multisig-release-reorg-sweep')
    const rows = async (escrowId: string) => (await db.query(`SELECT kind::text FROM escrow_release_evidence WHERE "escrowId"=$1`, [escrowId])).rows
    const s = await gen2Refunded(0xd8)
    await releaseEv(s.escrow.id, 'OBSERVED_CONFIRMED', s.txid, 100, 102, T(2)) // 3 deep when recorded
    mockChain(s.txid, 104, 100, () => 'cd'.repeat(32)) // the spend says block 100, the canonical chain has another block there
    expect((await sweepMultisigReleaseReorgs()).capacity.map((c: any) => c.escrowId)).not.toContain(s.escrow.id)
    expect((await state(s.anchorRef)).state).toBe('RESERVED')
    expect(await rows(s.escrow.id)).toHaveLength(1)
    mockChain(s.txid, 104, 100) // the same spend in the canonical block
    expect((await sweepMultisigReleaseReorgs()).capacity).toContainEqual({ escrowId: s.escrow.id, outcome: 'RELEASED:L4_GEN2_CONFIRMED_REFUND' })
  })

  // ── 10c. invalidation evidence after a real L4 or L5 release blocks the Offer's capacity ─────────────────────
  const openBlocks = async (escrowId: string) => (await db.query(`SELECT reason FROM offer_capacity_blocks WHERE "escrowId"=$1 AND "clearedAt" IS NULL`, [escrowId])).rows.map((r) => r.reason)

  run("10c-L4. a real L4 release by the sweep, then the sweep itself sees the refund back in the mempool and records REORGED_INVALIDATED: the Offer is blocked and a new pair is refused; AMBIGUOUS blocks too", async () => {
    const { sweepMultisigReleaseReorgs } = require('../../src/modules/open-settlement/multisig-release-reorg-sweep')
    const bitcoin = require('bitcoinjs-lib')
    const refund = new bitcoin.Transaction(); const prev = hex32()
    refund.addInput(Buffer.from(prev, 'hex').reverse(), 0); refund.addOutput(Buffer.from(`0014${'22'.repeat(20)}`, 'hex'), 1000n)
    const s = await gen2Refunded(0xd1, { txid: refund.getId() })
    mockChain(s.txid, 102, 100)
    expect((await sweepMultisigReleaseReorgs()).capacity).toContainEqual({ escrowId: s.escrow.id, outcome: 'RELEASED:L4_GEN2_CONFIRMED_REFUND' })
    expect(await openBlocks(s.escrow.id)).toEqual([])
    // World B for Gen-2 through the real explorer reads: the refund's bytes exist, it is unconfirmed, and its input is spent by it
    global.fetch = jest.fn(async (url: string) => {
      if (url.includes('/blocks/tip/height')) return { ok: true, status: 200, text: async () => '103' } as any
      if (url.endsWith(`/tx/${s.txid}/hex`)) return { ok: true, status: 200, text: async () => refund.toHex() } as any
      if (url.endsWith(`/tx/${s.txid}/status`)) return { ok: true, status: 200, json: async () => ({ confirmed: false }) } as any
      if (url.endsWith(`/tx/${prev}/outspend/0`)) return { ok: true, status: 200, json: async () => ({ spent: true, txid: s.txid }) } as any
      return { ok: false, status: 400, json: async () => ({}), text: async () => '' } as any
    }) as any
    expect((await sweepMultisigReleaseReorgs()).requiresManualReview.map((r: any) => r.escrowId)).toContain(s.escrow.id)
    expect((await db.query(`SELECT kind::text FROM escrow_release_evidence WHERE "escrowId"=$1 ORDER BY "recordedAt" DESC, id DESC LIMIT 1`, [s.escrow.id])).rows[0].kind).toBe('REORGED_INVALIDATED')
    expect(await openBlocks(s.escrow.id)).toEqual(['EVIDENCE_REORGED_INVALIDATED'])
    expect(await refusedPair(s.fx)).toContain('E25_OFFER_CAPACITY_BLOCKED')

    const amb = await gen2Refunded(0xd2)
    mockChain(amb.txid, 102, 100)
    expect((await sweepMultisigReleaseReorgs()).capacity).toContainEqual({ escrowId: amb.escrow.id, outcome: 'RELEASED:L4_GEN2_CONFIRMED_REFUND' })
    // World D through the real reads: the refund is gone (404) and the deposit outpoint was spent by another transaction
    const lock = (await db.query(`SELECT "txLockId" FROM escrows WHERE id=$1`, [amb.escrow.id])).rows[0].txLockId as string
    const other = hex32()
    global.fetch = jest.fn(async (url: string) => {
      if (url.includes('/blocks/tip/height')) return { ok: true, status: 200, text: async () => '103' } as any
      if (url.endsWith(`/tx/${amb.txid}/hex`)) return { ok: false, status: 404, text: async () => '' } as any
      if (url.endsWith(`/tx/${lock}/outspend/0`)) return { ok: true, status: 200, json: async () => ({ spent: true, txid: other }) } as any
      return { ok: false, status: 400, json: async () => ({}), text: async () => '' } as any
    }) as any
    expect((await sweepMultisigReleaseReorgs()).requiresManualReview.map((r: any) => r.escrowId)).toContain(amb.escrow.id)
    expect(await openBlocks(amb.escrow.id)).toEqual(['EVIDENCE_AMBIGUOUS'])
  })

  run("10c-L5. with L5 disabled nothing is given back on a cancelled Gen-2 escrow, so later evidence on it blocks nothing: no block, a new pair is still accepted", async () => {
    const s = await scenario(0xd3, 'MULTISIG_TAPROOT')
    await cancel(s.tradeId)
    expect(await release(db, s.anchorRef)).toBe(DISABLED)
    await fundingEv(s.escrow.id, 'AMBIGUOUS', new Date().toISOString())
    expect(await openBlocks(s.escrow.id)).toEqual([])
    expect(await refusedPair(s.fx)).toBe('COMMITTED')
  })

  run("10c-controls. unchanged: an L3 release is still blocked by invalidation; a kept (COMPLETED) sale and a confirmation are never blocked", async () => {
    const l3 = await gen1Final(0xd7, 'REFUNDED')
    await releaseEv(l3.escrow.id, 'OBSERVED_CONFIRMED', l3.txid, 100, 101, T(2))
    expect(await release(db, l3.anchorRef)).toBe('RELEASED:L3_FINALIZED_SETTLEMENT')
    await releaseEv(l3.escrow.id, 'REORGED_INVALIDATED', l3.txid, null, null, T(3))
    expect(await openBlocks(l3.escrow.id)).toEqual(['EVIDENCE_REORGED_INVALIDATED'])

    const sale = await gen2Refunded(0xd8, { kind: 'RELEASE', status: 'COMPLETED' })
    await releaseEv(sale.escrow.id, 'OBSERVED_CONFIRMED', sale.txid, 100, 102, T(2))
    expect(await release(db, sale.anchorRef)).toBe('KEEP:sale_consumes_capacity')
    await releaseEv(sale.escrow.id, 'REORGED_INVALIDATED', sale.txid, null, null, T(3))
    expect(await openBlocks(sale.escrow.id)).toEqual([]) // nothing was given back, so nothing to block

    const ok = await gen2Refunded(0xd9)
    mockChain(ok.txid, 102, 100)
    const { sweepMultisigReleaseReorgs } = require('../../src/modules/open-settlement/multisig-release-reorg-sweep')
    await sweepMultisigReleaseReorgs()
    await releaseEv(ok.escrow.id, 'RECONFIRMED', ok.txid, 100, 103, new Date().toISOString()) // a confirmation is not invalidation
    expect(await openBlocks(ok.escrow.id)).toEqual([])
  })

  // ── 11. failure never loses the closure; the app callers never throw ───────────────────────────────────────────
  run("11. a release that fails in the database, through the app's call after a cancel, returns null and changes nothing (the closure stays, the reservation stays); the next ask releases once", async () => {
    const { releaseOfferCapacityAfterCancel, releaseOfferCapacityForEscrow } = require('../../src/modules/open-liquidity/offer-capacity-release')
    const s = await neverFunded(0xb1)
    // another session holds the capacity row; the app's release waits for it (read from pg_blocking_pids) and its statement is cancelled
    const holder = (await db2.query(`SELECT pg_backend_pid() AS pid`)).rows[0].pid
    await db2.query('BEGIN')
    try {
      await db2.query(`SELECT 1 FROM offer_capacity WHERE "logicalOfferId"=$1 FOR UPDATE`, [s.offer])
      const asked = releaseOfferCapacityAfterCancel(s.tradeId)
      let cancelled = 0
      for (let i = 0; i < 200 && cancelled === 0; i++) {
        await new Promise((resolve) => setTimeout(resolve, 25))
        cancelled = (await db.query(`SELECT pg_cancel_backend(pid) FROM pg_stat_activity WHERE $1::int = ANY(pg_blocking_pids(pid))`, [holder])).rowCount ?? 0
      }
      expect(cancelled).toBe(1)
      expect(await asked).toBeNull()
    } finally { await db2.query('ROLLBACK') }
    expect((await db.query(`SELECT status FROM escrows WHERE id=$1`, [s.escrow.id])).rows[0].status).toBe('REFUNDED')
    expect((await state(s.anchorRef)).state).toBe('RESERVED')
    expect(await releaseOfferCapacityAfterCancel(s.tradeId)).toBe('RELEASED:L2_NEVER_FUNDED_REFUND')
    expect(await releaseOfferCapacityAfterCancel(s.tradeId)).toBe('NOOP:already_released')
    expect(await releaseOfferCapacityForEscrow('no-such-escrow')).toBeNull()
  })

  run("11b. after a cancel the app asks the release without reading the explorer (L5 disabled pending design): no absence fact is recorded and the reservation stays", async () => {
    const { releaseOfferCapacityAfterCancel } = require('../../src/modules/open-liquidity/offer-capacity-release')
    const fetchMock = jest.fn(async () => ({ ok: true, status: 200, json: async () => ({}), text: async () => '0' }))
    global.fetch = fetchMock as any
    const facts = async (escrowId: string) => Number((await db.query(`SELECT count(*)::int AS n FROM gen2_deposit_absence_checks WHERE "escrowId"=$1`, [escrowId])).rows[0].n)
    const s = await scenario(0xb2, 'MULTISIG_TAPROOT'); await publicPolicy(s.escrow.id); await cancel(s.tradeId)
    expect(await releaseOfferCapacityAfterCancel(s.tradeId)).toBe(DISABLED)
    expect(fetchMock).not.toHaveBeenCalled()
    expect(await facts(s.escrow.id)).toBe(0)
    expect((await state(s.anchorRef)).state).toBe('RESERVED')
  })

  run("11c. the cancelled-trade sweep releases what qualifies and skips a Gen-2 address that already saw a transaction", async () => {
    const { sweepCancelledTradeCapacity } = require('../../src/modules/open-liquidity/offer-capacity-release')
    const noEscrow = await scenario(0xb6, 'MULTISIG', null); await cancel(noEscrow.tradeId)
    const seen = await scenario(0xb7, 'MULTISIG_TAPROOT'); const seenAddr = await publicPolicy(seen.escrow.id); await cancel(seen.tradeId)
    await absence(db, seen.escrow.id, seenAddr, 2, 0)
    const created = await scenario(0xb8, 'MULTISIG_TAPROOT'); await publicPolicy(created.escrow.id); await cancel(created.tradeId)
    const fetchMock = jest.fn(async () => ({ ok: false, status: 400, json: async () => ({}) }))
    global.fetch = fetchMock as any // no explorer call should be made
    const r = await sweepCancelledTradeCapacity()
    expect(r.released).toContain(noEscrow.tradeId)
    expect(r.kept).toContainEqual({ tradeId: seen.tradeId, outcome: 'KEEP:gen2_deposit_seen' })
    expect(r.kept).toContainEqual({ tradeId: created.tradeId, outcome: DISABLED })
    expect(fetchMock).not.toHaveBeenCalled()
    expect((await state(noEscrow.anchorRef)).state).toBe('RELEASED')
    expect((await state(seen.anchorRef)).state).toBe('RESERVED')
  })

  // ── 12. the unblock criterion is untouched ─────────────────────────────────────────────────────────────────────
  // ── 13. a refund with a recorded spend is given back only by the reorg sweep, on both rails ────────────────────
  const ONLY_SWEEP = 'KEEP:refund_released_only_by_reorg_sweep'
  const refunds = [
    { rail: 'Gen-2', make: (seed: number) => gen2Refunded(seed), need: 3, released: 'RELEASED:L4_GEN2_CONFIRMED_REFUND', seeds: [0xc2, 0xc3, 0xc4] },
    { rail: 'Gen-1', make: (seed: number) => gen1Final(seed, 'REFUNDED'), need: 2, released: 'RELEASED:L3_FINALIZED_SETTLEMENT', seeds: [0xc5, 0xc6, 0xc7] },
  ]
  const evidenceRows = async (escrowId: string) => (await db.query(`SELECT kind::text, "observedAtHeight", "tipHeightAtObservation" FROM escrow_release_evidence WHERE "escrowId"=$1 ORDER BY "recordedAt", id`, [escrowId])).rows
  const reorgSweep = async () => require('../../src/modules/open-settlement/multisig-release-reorg-sweep').sweepMultisigReleaseReorgs()
  /** What a projected refund leaves: the trade is CANCELLED, so the cancelled-trade sweep selects it. Asks through the sweep and directly. */
  const askOtherPaths = async (s: { tradeId: string; anchorRef: string }) => {
    const { sweepCancelledTradeCapacity, tryReleaseOfferCapacity } = require('../../src/modules/open-liquidity/offer-capacity-release')
    const swept = await sweepCancelledTradeCapacity()
    expect(swept.kept).toContainEqual({ tradeId: s.tradeId, outcome: ONLY_SWEEP })
    expect(await tryReleaseOfferCapacity(s.anchorRef)).toBe(ONLY_SWEEP)
    expect((await state(s.anchorRef)).state).toBe('RESERVED')
  }

  for (const { rail, make, need, released, seeds } of refunds) {
    run(`13a. ${rail}: deep evidence recorded, then the refund is mined again shallow: neither the cancelled-trade sweep nor a direct ask gives it back; the reorg sweep records the new block and gives it back once, at depth ${need}`, async () => {
      const s = await make(seeds[0]); await cancel(s.tradeId)
      await releaseEv(s.escrow.id, 'OBSERVED_CONFIRMED', s.txid, 100, 102, T(2))
      mockChain(s.txid, 104, 104) // 1 deep in another block
      await askOtherPaths(s)
      expect((await reorgSweep()).capacity.map((c: any) => c.escrowId)).not.toContain(s.escrow.id)
      expect(await evidenceRows(s.escrow.id)).toEqual([
        { kind: 'OBSERVED_CONFIRMED', observedAtHeight: 100, tipHeightAtObservation: 102 },
        { kind: 'OBSERVED_CONFIRMED', observedAtHeight: 104, tipHeightAtObservation: 104 },
      ])
      await askOtherPaths(s)
      mockChain(s.txid, 104 + need - 1, 104)
      expect((await reorgSweep()).capacity).toContainEqual({ escrowId: s.escrow.id, outcome: released })
      expect((await reorgSweep()).capacity).toContainEqual({ escrowId: s.escrow.id, outcome: 'NOOP:already_released' })
      expect(await evidenceRows(s.escrow.id)).toHaveLength(3)
    })

    run(`13b. ${rail}: the reorg sweep declines (block not canonical, spend unconfirmed, failed read) and records nothing; the other paths do not undo it; the canonical block gives it back`, async () => {
      const s = await make(seeds[1]); await cancel(s.tradeId)
      await releaseEv(s.escrow.id, 'OBSERVED_CONFIRMED', s.txid, 100, 102, T(2))
      const declined = async () => {
        const pass = await reorgSweep()
        expect(pass.buriedEnough).toContain(s.escrow.id) // past the safety window: the first read is skipped, so the re-observation is what declines
        expect(pass.capacity.map((c: any) => c.escrowId)).not.toContain(s.escrow.id)
        expect(await evidenceRows(s.escrow.id)).toHaveLength(1)
        await askOtherPaths(s)
      }
      const status = (answer: any) => {
        mockChain(s.txid, 10_100, 100)
        const chain = global.fetch
        global.fetch = jest.fn(async (url: string) => (url.includes(`/tx/${s.txid}/status`) ? answer : chain(url))) as any
      }
      mockChain(s.txid, 10_100, 100, () => 'cd'.repeat(32)); await declined()
      status({ ok: true, status: 200, json: async () => ({ confirmed: false }) }); await declined()
      status({ ok: false, status: 400, json: async () => ({}) }); await declined()
      mockChain(s.txid, 10_100, 100)
      expect((await reorgSweep()).capacity).toContainEqual({ escrowId: s.escrow.id, outcome: released })
    })

    run(`13c. ${rail}: a refund first seen at depth 1 is observed once more at depth ${need} and given back`, async () => {
      const s = await make(seeds[2])
      mockChain(s.txid, 100, 100)
      expect((await reorgSweep()).observedBaseline).toContain(s.escrow.id)
      expect((await state(s.anchorRef)).state).toBe('RESERVED')
      mockChain(s.txid, 100 + need - 1, 100)
      expect((await reorgSweep()).capacity).toContainEqual({ escrowId: s.escrow.id, outcome: released })
      expect(await evidenceRows(s.escrow.id)).toHaveLength(2)
    })
  }

  run("13d. Gen-1 past the safety window but mined in another block: KEEP with one new observation, given back on the next pass", async () => {
    const s = await gen1Final(0xc8, 'REFUNDED')
    await releaseEv(s.escrow.id, 'OBSERVED_CONFIRMED', s.txid, 100, 102, T(2))
    mockChain(s.txid, 10_100, 10_090)
    const pass = await reorgSweep()
    expect(pass.buriedEnough).toContain(s.escrow.id)
    expect(pass.capacity.map((c: any) => c.escrowId)).not.toContain(s.escrow.id)
    expect((await evidenceRows(s.escrow.id))[1]).toEqual({ kind: 'OBSERVED_CONFIRMED', observedAtHeight: 10_090, tipHeightAtObservation: 10_100 })
    expect((await reorgSweep()).capacity).toContainEqual({ escrowId: s.escrow.id, outcome: 'RELEASED:L3_FINALIZED_SETTLEMENT' })
  })

  run("13f. a Gen-1 refund given back, then back in the mempool: the sweep records it, the Offer is blocked and a new pair is refused; a Gen-1 completed sale in the same place records and blocks nothing", async () => {
    const bitcoin = require('bitcoinjs-lib')
    const payout = () => {
      const tx = new bitcoin.Transaction(); const prev = hex32()
      tx.addInput(Buffer.from(prev, 'hex').reverse(), 0); tx.addOutput(Buffer.from(`0014${'22'.repeat(20)}`, 'hex'), 1000n)
      return { txid: tx.getId() as string, hex: tx.toHex() as string, prev }
    }
    const inMempool = (p: ReturnType<typeof payout>) => {
      global.fetch = jest.fn(async (url: string) => {
        if (url.includes('/blocks/tip/height')) return { ok: true, status: 200, text: async () => '103' } as any
        if (url.endsWith(`/tx/${p.txid}/hex`)) return { ok: true, status: 200, text: async () => p.hex } as any
        if (url.endsWith(`/tx/${p.txid}/status`)) return { ok: true, status: 200, json: async () => ({ confirmed: false }) } as any
        if (url.endsWith(`/tx/${p.prev}/outspend/0`)) return { ok: true, status: 200, json: async () => ({ spent: true, txid: p.txid }) } as any
        return { ok: false, status: 400, json: async () => ({}), text: async () => '' } as any
      }) as any
    }
    const p = payout(); const s = await gen1Final(0xcc, 'REFUNDED', undefined, p.txid)
    mockChain(s.txid, 102, 100)
    expect((await reorgSweep()).capacity).toContainEqual({ escrowId: s.escrow.id, outcome: 'RELEASED:L3_FINALIZED_SETTLEMENT' })
    inMempool(p)
    expect((await reorgSweep()).requiresManualReview.map((r: any) => r.escrowId)).toContain(s.escrow.id)
    expect((await evidenceRows(s.escrow.id)).map((r) => r.kind)).toEqual(['OBSERVED_CONFIRMED', 'REORGED_INVALIDATED'])
    expect(await openBlocks(s.escrow.id)).toEqual(['EVIDENCE_REORGED_INVALIDATED'])
    expect(await refusedPair(s.fx)).toContain('E25_OFFER_CAPACITY_BLOCKED')
    await reorgSweep() // still unconfirmed: not recorded twice
    expect(await evidenceRows(s.escrow.id)).toHaveLength(2)

    const q = payout(); const sale = await gen1Final(0xcd, 'COMPLETED', undefined, q.txid)
    await releaseEv(sale.escrow.id, 'OBSERVED_CONFIRMED', sale.txid, 100, 102, T(2))
    inMempool(q)
    expect((await reorgSweep()).stillPending).toContain(sale.escrow.id)
    expect(await evidenceRows(sale.escrow.id)).toHaveLength(1)
    expect(await openBlocks(sale.escrow.id)).toEqual([])
  })

  for (const { rail, make, need, seeds } of [{ ...refunds[0], seeds: [0xce, 0xcf] }, { ...refunds[1], seeds: [0xda, 0xdb] }]) {
    // the criterion the reviewer's function reads for a blocked escrow of this rail
    const proof = async (escrowId: string) => (await db.query(`SELECT ${rail === 'Gen-2' ? 'offer_capacity_release_proof' : 'offer_capacity_settlement_proof'}($1) AS r`, [escrowId])).rows[0].r as string
    const blockedRefund = async (seed: number) => {
      const s = await make(seed)
      await releaseEv(s.escrow.id, 'OBSERVED_CONFIRMED', s.txid, 100, 102, T(2))
      expect(await release(db, s.anchorRef)).toMatch(/^RELEASED:/)
      await releaseEv(s.escrow.id, 'REORGED_INVALIDATED', s.txid, null, null, T(3))
      expect(await openBlocks(s.escrow.id)).toEqual(['EVIDENCE_REORGED_INVALIDATED'])
      return s
    }

    run(`13g. ${rail}, blocked after its release: mined again shallow, then in another block: the sweep follows it to depth ${need}, so the unblock proof is not stuck; the block itself stays`, async () => {
      const s = await blockedRefund(seeds[0])
      mockChain(s.txid, 104, 104); await reorgSweep() // RECONFIRMED, 1 deep
      mockChain(s.txid, 106, 106); await reorgSweep() // moved, never seen unconfirmed
      expect(await proof(s.escrow.id)).toBe('KEEP:release_not_deep_enough')
      mockChain(s.txid, 106 + need - 1, 106); await reorgSweep()
      expect(await proof(s.escrow.id)).toMatch(/^FINAL:/)
      expect((await evidenceRows(s.escrow.id)).slice(-2).map((r) => [r.observedAtHeight, r.tipHeightAtObservation])).toEqual([[106, 106], [106, 106 + need - 1]])
      expect(await openBlocks(s.escrow.id)).toHaveLength(1)
    })

    run(`13h. ${rail}, blocked after its release: a deep reconfirmation is not trusted once the refund moved to another block: the unblock proof becomes KEEP`, async () => {
      const s = await blockedRefund(seeds[1])
      mockChain(s.txid, 110, 104); await reorgSweep()
      expect(await proof(s.escrow.id)).toMatch(/^FINAL:/)
      mockChain(s.txid, 111, 111); await reorgSweep()
      expect(await proof(s.escrow.id)).toBe('KEEP:release_not_deep_enough')
    })
  }

  // ── 14. a refund already given back that changes block: blocked while shallow, for a reviewer to clear ─────────────
  for (const { rail, make, need, seeds, sale } of [
    { ...refunds[0], seeds: 0xe2, sale: () => gen2Refunded(0xe9, { kind: 'RELEASE', status: 'COMPLETED' }) },
    { ...refunds[1], seeds: 0xf2, sale: () => gen1Final(0xf9, 'COMPLETED') },
  ]) {
    /** Given back on a deep observation at height 100. */
    const givenBack = async (seed: number) => {
      const s = await make(seed)
      await releaseEv(s.escrow.id, 'OBSERVED_CONFIRMED', s.txid, 100, 102, T(2))
      expect(await release(db, s.anchorRef)).toMatch(/^RELEASED:/)
      return s
    }
    const kinds = async (escrowId: string) => (await evidenceRows(escrowId)).map((r) => r.kind)
    const BLOCKED = ['EVIDENCE_REORGED_INVALIDATED']

    run(`14a. ${rail}, given back, then mined in another block one short of ${need}: recorded, flagged, the Offer is blocked and a new pair refused; the next passes follow it without a second block; at depth ${need} only an independent reviewer clears it; a later shallow move blocks again`, async () => {
      const s = await givenBack(seeds)
      mockChain(s.txid, 104 + need - 2, 104)
      expect((await reorgSweep()).requiresManualReview.map((r: any) => r.escrowId)).toContain(s.escrow.id)
      expect(await kinds(s.escrow.id)).toEqual(['OBSERVED_CONFIRMED', 'REORGED_INVALIDATED'])
      expect((await db.query(`SELECT note FROM escrow_release_evidence WHERE "escrowId"=$1 AND kind='REORGED_INVALIDATED'`, [s.escrow.id])).rows[0].note)
        .toContain(`observed at height 100, now at height 104 with ${need - 1} of ${need} confirmations`)
      expect(await openBlocks(s.escrow.id)).toEqual(BLOCKED)
      expect(await refusedPair(s.fx)).toContain('E25_OFFER_CAPACITY_BLOCKED')
      await reorgSweep(); await reorgSweep()
      expect(await kinds(s.escrow.id)).toEqual(['OBSERVED_CONFIRMED', 'REORGED_INVALIDATED', 'RECONFIRMED'])
      mockChain(s.txid, 104 + need - 1, 104); await reorgSweep()
      expect(await openBlocks(s.escrow.id)).toEqual(BLOCKED) // depth alone never clears it

      const run8 = randomUUID().slice(0, 8), roles = [`d3_op_${run8}`, `d3_rev_${run8}`]
      const as = async (role: string, sql: string, params: unknown[]) => {
        const url = new URL(process.env.DATABASE_URL as string); url.username = role; url.password = 'p'
        const c = new Client({ connectionString: url.toString() }); await c.connect()
        try { return (await c.query(sql, params)).rows[0].r as string } finally { await c.end() }
      }
      await db.query(`CREATE ROLE ${roles[0]} LOGIN PASSWORD 'p'`)
      await db.query(`CREATE ROLE ${roles[1]} LOGIN PASSWORD 'p' IN ROLE sails_capacity_reviewer`)
      try {
        await db.query(`GRANT EXECUTE ON FUNCTION offer_capacity_request_unblock(text, jsonb, text) TO ${roles[0]}`)
        const blockId = (await db.query(`SELECT id FROM offer_capacity_blocks WHERE "escrowId"=$1 AND "clearedAt" IS NULL`, [s.escrow.id])).rows[0].id
        const file = () => as(roles[0], `SELECT offer_capacity_request_unblock($1,$2::jsonb,$3) AS r`, [blockId, JSON.stringify({ escrowId: s.escrow.id }), 'a'.repeat(64)])
        const id = await file(); await file() // the second one is never executed
        const execute = () => as(roles[1], `SELECT offer_capacity_execute_unblock($1,$2,$3) AS r`, [id, 'b'.repeat(64), 'ab'.repeat(64)])
        await expect(execute()).rejects.toMatchObject({ code: 'E2520' }) // deep enough, but not observed since the request
        await reorgSweep()
        expect(await execute()).toBe('EXECUTED')
        const rows = await evidenceRows(s.escrow.id)
        await reorgSweep() // the block is cleared: the request left over asks for no observation
        expect(await evidenceRows(s.escrow.id)).toEqual(rows)
      } finally {
        for (const role of roles) { await db.query(`DROP OWNED BY ${role}`); await db.query(`DROP ROLE ${role}`) }
      }
      expect(await openBlocks(s.escrow.id)).toEqual([])
      expect(await refusedPair(s.fx)).toBe('COMMITTED')
      mockChain(s.txid, 108 + need - 2, 108); await reorgSweep()
      expect(await openBlocks(s.escrow.id)).toEqual(BLOCKED)
    })

    run(`14b. ${rail}, no block: another block already ${need} deep (its position recorded once); still RESERVED and shallow (OBSERVED_CONFIRMED, kept); a completed sale`, async () => {
      const deep = await givenBack(seeds + 1)
      mockChain(deep.txid, 104 + need - 1, 104); await reorgSweep(); await reorgSweep()
      expect(await kinds(deep.escrow.id)).toEqual(['OBSERVED_CONFIRMED', 'OBSERVED_CONFIRMED'])
      expect(await openBlocks(deep.escrow.id)).toEqual([])

      const held = await make(seeds + 2)
      await releaseEv(held.escrow.id, 'OBSERVED_CONFIRMED', held.txid, 100, 102, T(2))
      mockChain(held.txid, 104 + need - 2, 104); await reorgSweep()
      expect(await kinds(held.escrow.id)).toEqual(['OBSERVED_CONFIRMED', 'OBSERVED_CONFIRMED'])
      expect((await state(held.anchorRef)).state).toBe('RESERVED')
      expect(await openBlocks(held.escrow.id)).toEqual([])

      const sold = await sale()
      await releaseEv(sold.escrow.id, 'OBSERVED_CONFIRMED', sold.txid, 100, 102, T(2))
      mockChain(sold.txid, 104, 104); await reorgSweep()
      expect(await evidenceRows(sold.escrow.id)).toHaveLength(1)
      expect(await openBlocks(sold.escrow.id)).toEqual([])
    })

    run(`14c. ${rail}, given back, nothing recorded and no block: same height with a lower tip; a tip below its block; a failed re-observation; past the safety window (no explorer read)`, async () => {
      const s = await givenBack(seeds + 3)
      const untouched = async () => { expect(await evidenceRows(s.escrow.id)).toHaveLength(1); expect(await openBlocks(s.escrow.id)).toEqual([]) }
      mockChain(s.txid, 100 + need - 2, 100); await reorgSweep(); await untouched()
      mockChain(s.txid, 102, 104); await reorgSweep(); await untouched()
      mockChain(s.txid, 104, 104)
      const chain = global.fetch; let reads = 0
      global.fetch = jest.fn(async (url: string) => (url.includes(`/tx/${s.txid}/status`) && ++reads > 1 ? { ok: false, status: 400, json: async () => ({}) } : chain(url))) as any
      await reorgSweep(); expect(reads).toBeGreaterThan(1); await untouched()
      mockChain(s.txid, 10_100, 10_100)
      expect((await reorgSweep()).buriedEnough).toContain(s.escrow.id)
      expect((global.fetch as jest.Mock).mock.calls.filter((c: any[]) => String(c[0]).includes(s.txid))).toEqual([])
      await untouched()
    })

    run(`14d. ${rail}, given back while the latest observation is already shallow (another pass recorded it): the next pass blocks; two passes at once open one block`, async () => {
      const s = await givenBack(seeds + 4)
      await releaseEv(s.escrow.id, 'OBSERVED_CONFIRMED', s.txid, 104, 104, T(3))
      expect(await openBlocks(s.escrow.id)).toEqual([])
      mockChain(s.txid, 104 + need - 2, 104); await reorgSweep()
      expect(await openBlocks(s.escrow.id)).toEqual(BLOCKED)

      const both = await givenBack(seeds + 5)
      mockChain(both.txid, 104 + need - 2, 104)
      await Promise.all([reorgSweep(), reorgSweep()])
      expect(await openBlocks(both.escrow.id)).toEqual(BLOCKED)
    })
  }

  // ── 15. a pending unblock request makes the sweep record the refund it has just seen again ─────────────────────────
  for (const { rail, make, need, seeds } of [{ ...refunds[0], seeds: [0x99, 0x92, 0x93, 0x94] }, { ...refunds[1], seeds: [0x95, 0x96, 0x97, 0x98] }]) {
    /** Blocked after its release, then observed again at height 104, `depth` deep. */
    const blockedAt104 = async (seed: number, depth: number) => {
      const s = await make(seed)
      await releaseEv(s.escrow.id, 'OBSERVED_CONFIRMED', s.txid, 100, 102, T(2))
      expect(await release(db, s.anchorRef)).toMatch(/^RELEASED:/)
      await releaseEv(s.escrow.id, 'REORGED_INVALIDATED', s.txid, null, null, T(3))
      await releaseEv(s.escrow.id, 'RECONFIRMED', s.txid, 104, 104 + depth - 1, T(4))
      return s
    }
    /** A request of the given age: a plain INSERT by the table's owner (no trigger stamps "requestedAt"). */
    const requestAged = (escrowId: string, age: string) => db.query(
      `INSERT INTO offer_capacity_unblock_requests (id,"blockId","ownerPublicKey","logicalOfferId",evidence,"requesterKey","requestedBySession",digest,"requestedAt")
       SELECT $1, b.id, b."ownerPublicKey", b."logicalOfferId", '{}'::jsonb, $2, session_user, $2, clock_timestamp() - $3::interval FROM offer_capacity_blocks b WHERE b."escrowId"=$4 AND b."clearedAt" IS NULL`,
      [randomUUID(), 'a'.repeat(64), age, escrowId])
    const added = async (escrowId: string) => (await evidenceRows(escrowId)).slice(3)

    run(`15a. ${rail}, request pending: a failed, unconfirmed, non-canonical or shallow read records nothing; a complete one records exactly one observation per pass`, async () => {
      const s = await blockedAt104(seeds[0], need)
      await requestAged(s.escrow.id, '1 minute')
      const deep = 104 + need - 1
      mockChain(s.txid, deep, 104, () => 'cd'.repeat(32)); await reorgSweep()
      mockChain(s.txid, deep - 1, 104); await reorgSweep()
      for (const answer of [{ ok: false, status: 400, json: async () => ({}) }, { ok: true, status: 200, json: async () => ({ confirmed: false }) }]) {
        mockChain(s.txid, 10_104, 104) // past the safety window: the re-observation is the only read of the refund
        const chain = global.fetch
        global.fetch = jest.fn(async (url: string) => (url.includes(`/tx/${s.txid}/status`) ? answer : chain(url))) as any
        await reorgSweep()
      }
      expect(await added(s.escrow.id)).toEqual([])
      mockChain(s.txid, deep, 104)
      await reorgSweep()
      expect(await added(s.escrow.id)).toEqual([{ kind: 'OBSERVED_CONFIRMED', observedAtHeight: 104, tipHeightAtObservation: deep }])
      expect(await openBlocks(s.escrow.id)).toHaveLength(1) // an observation never clears a block
    })

    run(`15b. ${rail}: only an open block with a request younger than 24 hours asks for it`, async () => {
      const s = await blockedAt104(seeds[1], need)
      mockChain(s.txid, 104 + need - 1, 104)
      await reorgSweep() // no request
      await requestAged(s.escrow.id, '24 hours 1 minute'); await reorgSweep()
      expect(await added(s.escrow.id)).toEqual([])
      await requestAged(s.escrow.id, '23 hours 59 minutes'); await reorgSweep()
      expect(await added(s.escrow.id)).toHaveLength(1)
    })

    run(`15c. ${rail}: a request filed after the pass started reading records nothing in that pass, and one in the next`, async () => {
      const s = await blockedAt104(seeds[2], need)
      mockChain(s.txid, 104 + need - 1, 104)
      const chain = global.fetch; let filed = false
      global.fetch = jest.fn(async (url: string) => {
        if (url.includes('/block-height/') && !filed) { filed = true; await requestAged(s.escrow.id, '0 seconds') }
        return chain(url)
      }) as any
      await reorgSweep()
      expect(filed).toBe(true)
      expect(await added(s.escrow.id)).toEqual([])
      await reorgSweep()
      expect(await added(s.escrow.id)).toHaveLength(1)
    })

    run(`15d. ${rail}: a shallow observation is deepened only in the canonical block, and that row is the only one of the pass`, async () => {
      const s = await blockedAt104(seeds[3], 1)
      await requestAged(s.escrow.id, '1 minute')
      mockChain(s.txid, 104 + need - 1, 104, () => 'cd'.repeat(32)); await reorgSweep()
      expect(await added(s.escrow.id)).toEqual([])
      mockChain(s.txid, 104 + need - 1, 104); await reorgSweep()
      expect(await added(s.escrow.id)).toHaveLength(1)
    })
  }

  run("14e. with the Offer blocked by one refund, another trade of the same Offer still closes: its own refund is given back", async () => {
    const s = await gen1Final(0xef, 'REFUNDED')
    const other = await s.fx.committedPair()
    const esc = await s.fx.createTestEscrow({ type: 'MULTISIG', status: 'CREATED' }, { tradeId: other.tradeId, pairId: other.pairId })
    const txid = hex32()
    await setEscrow(esc.id, `status='REFUNDED'::"EscrowStatus", "txReleaseId"='${txid}', "feePolicyVersionId"=(SELECT "feePolicyVersionId" FROM commitment_pairs WHERE id='${other.pairId}')`)
    await fundingEv(esc.id, 'OBSERVED_CONFIRMED', T(1))
    await releaseEv(s.escrow.id, 'OBSERVED_CONFIRMED', s.txid, 100, 102, T(2))
    expect(await release(db, s.anchorRef)).toMatch(/^RELEASED:/)
    mockChain(s.txid, 104, 104); await reorgSweep()
    expect(await openBlocks(s.escrow.id)).toHaveLength(1)
    mockChain(txid, 102, 100)
    expect((await reorgSweep()).capacity).toContainEqual({ escrowId: esc.id, outcome: 'RELEASED:L3_FINALIZED_SETTLEMENT' })
  })

  run("13e. with the reorg sweeper off, the real timer still gives back a cancellation without escrow (L1) and a never-funded refund (L2), reads no explorer, and keeps a refund with recorded evidence", async () => {
    const { config } = require('../../src/config')
    const { startCancelledCapacitySweep, sweepCancelledTradeCapacity } = require('../../src/modules/open-liquidity/offer-capacity-release')
    expect(config.features.multisigReleaseReorgSweeper).toBe(false)
    const l1 = await scenario(0xc9, 'MULTISIG', null); await cancel(l1.tradeId) // cancelled, and its first ask never happened
    const l2 = await neverFunded(0xca); await cancel(l2.tradeId)
    const l4 = await gen2Refunded(0xcb); await cancel(l4.tradeId)
    await releaseEv(l4.escrow.id, 'OBSERVED_CONFIRMED', l4.txid, 100, 102, T(2))
    const fetchMock = jest.fn(async () => ({ ok: false, status: 400, json: async () => ({}) }))
    global.fetch = fetchMock as any
    // the timer's own default sweep, observed: resolves with the result of its first pass
    let timer: NodeJS.Timeout | undefined
    const first: any = await new Promise((resolve, reject) => {
      timer = startCancelledCapacitySweep({ info: () => undefined, error: reject }, 50, async () => { const r = await sweepCancelledTradeCapacity(); resolve(r); return r })
      timer!.ref()
    }).finally(() => clearInterval(timer))
    expect(first.released).toEqual(expect.arrayContaining([l1.tradeId, l2.tradeId]))
    expect(first.kept).toContainEqual({ tradeId: l4.tradeId, outcome: ONLY_SWEEP })
    expect([await state(l1.anchorRef), await state(l2.anchorRef)].map((r) => r.releaseKind)).toEqual(['L1_TRADE_CANCELLED_NO_ESCROW', 'L2_NEVER_FUNDED_REFUND'])
    expect((await state(l4.anchorRef)).state).toBe('RESERVED')
    expect(fetchMock).not.toHaveBeenCalled()
  })

  run("12. offer_capacity_settlement_proof is not recreated: its source is byte-for-byte the one of migration 20261122132000", async () => {
    const mig = readFileSync(join(__dirname, '../../prisma/migrations/20261122132000_offer_capacity_release/migration.sql'), 'utf8')
    const body = /CREATE OR REPLACE FUNCTION offer_capacity_settlement_proof\(p_escrow_id text\)\nRETURNS text AS \$\$([\s\S]*?)\$\$ LANGUAGE plpgsql/.exec(mig)![1]
    const src = (await db.query(`SELECT prosrc FROM pg_proc WHERE proname='offer_capacity_settlement_proof'`)).rows[0].prosrc as string
    expect(src).toBe(body)
    const newMig = readFileSync(join(__dirname, '../../prisma/migrations/20261222130000_offer_capacity_outcome_rule/migration.sql'), 'utf8')
    expect(newMig).not.toMatch(/FUNCTION offer_capacity_settlement_proof/)
  })

  // ── 14. the reservation guard accepts the two new kinds only with a proof ──────────────────────────────────────
  run("14. guard: L4/L5 need a proof; an unknown kind is refused; RELEASED stays terminal", async () => {
    const s = await scenario(0xc1, 'MULTISIG', null)
    await expect(db.query(`UPDATE offer_capacity_reservations SET state='RELEASED', "releasedAt"=now(), "releaseKind"='L4_GEN2_CONFIRMED_REFUND', "releaseProof"=NULL WHERE "tradeIntentId"=$1`, [s.anchorRef])).rejects.toThrow(/five release kinds/)
    await expect(db.query(`UPDATE offer_capacity_reservations SET state='RELEASED', "releasedAt"=now(), "releaseKind"='L6_ANYTHING', "releaseProof"='a proof long enough' WHERE "tradeIntentId"=$1`, [s.anchorRef])).rejects.toThrow(/five release kinds/)
    await db.query(`UPDATE offer_capacity_reservations SET state='RELEASED', "releasedAt"=now(), "releaseKind"='L5_GEN2_CANCELLED_NO_DEPOSIT', "releaseProof"='{"rule":"L5","test":true}' WHERE "tradeIntentId"=$1`, [s.anchorRef])
    await expect(db.query(`UPDATE offer_capacity_reservations SET state='RESERVED', "releasedAt"=NULL, "releaseKind"=NULL, "releaseProof"=NULL WHERE "tradeIntentId"=$1`, [s.anchorRef])).rejects.toThrow(/terminal/)
  })
})

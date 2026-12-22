/**
 * Offer capacity: the release rule by outcome (migration 20261222130000), real Postgres.
 * A completed sale consumes its capacity and a split stays retained (both rails); a cancellation without escrow (L1), a Gen-1 refund
 * proven final (L3), a Gen-2 refund confirmed at depth >= 3 by the reorg sweep's evidence (L4) and a cancelled Gen-2 trade whose
 * deposit is proven absent (L5) give it back. Repetition releases once; the unblock criterion (offer_capacity_settlement_proof) is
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
  /** A backdated fact: superuser test setup turns off only the clock stamp, inside one transaction (the database never lets an application choose checkedAt). */
  const backdatedAbsence = async (escrowId: string, address: string, checkedAt: string) => {
    await db2.query('BEGIN')
    await db2.query(`ALTER TABLE gen2_deposit_absence_checks DISABLE TRIGGER gen2_deposit_absence_checks_stamp`)
    await db2.query(`INSERT INTO gen2_deposit_absence_checks (id,"escrowId",address,"chainTxCount","mempoolTxCount","tipHeight","checkedAt",source) VALUES ($1,$2,$3,0,0,$4,$5,'test')`,
      [randomUUID(), escrowId, address, nextTip(), checkedAt])
    await db2.query(`ALTER TABLE gen2_deposit_absence_checks ENABLE TRIGGER gen2_deposit_absence_checks_stamp`)
    await db2.query('COMMIT')
  }
  const utcMinus = async (minutes: number) => (await db.query(`SELECT to_char((clock_timestamp() AT TIME ZONE 'UTC') - make_interval(mins => $1), 'YYYY-MM-DD"T"HH24:MI:SS.MS') AS t`, [minutes])).rows[0].t as string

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
  /** A Gen-1 escrow funded and final at the fixture policy depth (2), in the given terminal status. */
  async function gen1Final(seed: number, status: string, capacity?: string) {
    const s = await scenario(seed, 'MULTISIG', { status: 'CREATED', multisigAddr: `tb1qfunded-${randomUUID()}`, txLockId: `lock-${randomUUID()}`, txLockVout: 0 }, capacity)
    await setEscrow(s.escrow.id, `status='${status}'::"EscrowStatus", "feePolicyVersionId"=(SELECT "feePolicyVersionId" FROM commitment_pairs WHERE id='${s.pairId}')`)
    await fundingEv(s.escrow.id, 'OBSERVED_CONFIRMED', T(1))
    return s
  }

  // ── 1, 2. a completed sale does NOT reopen capacity (both rails) ───────────────────────────────────────────────
  run("1. Gen-1 completed sale, final at depth: KEEP:sale_consumes_capacity; the capacity stays consumed and a reservation above what is left is refused", async () => {
    const s = await gen1Final(0x31, 'COMPLETED', '0.01000000')
    await releaseEv(s.escrow.id, 'OBSERVED_CONFIRMED', 'tx1', 100, 110, T(2))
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
  run("3. Gen-1 refund: one confirmed observation at the policy depth (as the sweep records it) => RELEASED:L3; a shallow first observation stays KEEP (pre-existing limit)", async () => {
    const s = await gen1Final(0x33, 'REFUNDED')
    await releaseEv(s.escrow.id, 'OBSERVED_CONFIRMED', 'tx1', 100, 101, T(2)) // the sweep's single first-observation row, depth 2
    expect(await release(db, s.anchorRef)).toBe('RELEASED:L3_FINALIZED_SETTLEMENT')
    expect(await open(s.offer)).toBe(0)
    const shallow = await gen1Final(0x34, 'REFUNDED')
    await releaseEv(shallow.escrow.id, 'OBSERVED_CONFIRMED', 'tx1', 100, 100, T(2)) // depth 1 < 2, never re-recorded by stillGood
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

  // ── 6. Gen-2 cancelled without deposit (L5) ────────────────────────────────────────────────────────────────────
  run("6a. Gen-2 cancelled, no policy in EITHER table (no address ever existed) => RELEASED:L5 with a null address", async () => {
    const s = await scenario(0x61, 'MULTISIG_TAPROOT')
    expect(await release(db, s.anchorRef)).toBe('KEEP:escrow_not_terminal_CREATED') // trade still live
    await cancel(s.tradeId)
    expect(await release(db, s.anchorRef)).toBe('RELEASED:L5_GEN2_CANCELLED_NO_DEPOSIT')
    expect(JSON.parse((await db.query(`SELECT "releaseProof" FROM offer_capacity_reservations WHERE "tradeIntentId"=$1`, [s.anchorRef])).rows[0].releaseProof)).toMatchObject({ rule: 'L5', address: null, absenceCheckId: null })
    expect(await open(s.offer)).toBe(0)
  })

  run("6a'. Gen-2 v1 policy only: without a fact KEEP; a 0/0 fact on the v1 address => RELEASED:L5; a fact for another address is refused by the writer", async () => {
    const s = await scenario(0x62, 'MULTISIG_TAPROOT')
    const addr = await v1Policy(s.escrow.id)
    await cancel(s.tradeId)
    expect(await release(db, s.anchorRef)).toBe('KEEP:gen2_deposit_not_proven_absent')
    await expect(absence(db, s.escrow.id, `bcrt1q${randomBytes(20).toString('hex')}`)).rejects.toThrow(/not the deposit address/)
    await absence(db, s.escrow.id, addr)
    expect(await release(db, s.anchorRef)).toBe('RELEASED:L5_GEN2_CANCELLED_NO_DEPOSIT')
  })

  run("6b-h. Gen-2 v2 policy: 0/0 after the cancel => L5; counts > 0, no fact, a fact before the cancel, a recorded deposit or spend/dispute traces, or a live trade => KEEP", async () => {
    const ok = await scenario(0x63, 'MULTISIG_TAPROOT')
    const okAddr = await publicPolicy(ok.escrow.id)
    await cancel(ok.tradeId)
    await absence(db, ok.escrow.id, okAddr)
    expect(await release(db, ok.anchorRef)).toBe('RELEASED:L5_GEN2_CANCELLED_NO_DEPOSIT')

    const seen = await scenario(0x64, 'MULTISIG_TAPROOT'); const seenAddr = await publicPolicy(seen.escrow.id)
    await cancel(seen.tradeId); await absence(db, seen.escrow.id, seenAddr, 1, 0)
    expect(await release(db, seen.anchorRef)).toBe('KEEP:gen2_deposit_not_proven_absent')
    const mem = await scenario(0x65, 'MULTISIG_TAPROOT'); const memAddr = await publicPolicy(mem.escrow.id)
    await cancel(mem.tradeId); await absence(db, mem.escrow.id, memAddr, 0, 1)
    expect(await release(db, mem.anchorRef)).toBe('KEEP:gen2_deposit_not_proven_absent')

    const none = await scenario(0x66, 'MULTISIG_TAPROOT'); await publicPolicy(none.escrow.id); await cancel(none.tradeId)
    expect(await release(db, none.anchorRef)).toBe('KEEP:gen2_deposit_not_proven_absent') // inconclusive read = no fact = kept

    const early = await scenario(0x67, 'MULTISIG_TAPROOT'); const earlyAddr = await publicPolicy(early.escrow.id)
    await absence(db, early.escrow.id, earlyAddr) // before the cancellation
    await cancel(early.tradeId)
    expect(await release(db, early.anchorRef)).toBe('KEEP:gen2_deposit_not_proven_absent')

    const traces: Array<[number, (s: any) => Promise<unknown>]> = [
      [0x68, (s) => setEscrow(s.escrow.id, `"txLockId"='${hex32()}', "txLockVout"=0`)],
      [0x69, (s) => db.query(`INSERT INTO gen2_destination_authorizations (id,"escrowId",role,"fundingTxid","fundingVout",address,signature) VALUES ($1,$2,'BUYER',$3,0,'bcrt1qdest',$4)`, [randomUUID(), s.escrow.id, hex32(), 'cd'.repeat(64)])],
      [0x6a, (s) => db.query(`INSERT INTO gen2_spend_plans (id,"escrowId",kind,path,payee,address,"valueSats","feeSats","maxFeeRateSatPerVb",txid,psbt) VALUES ($1,$2,'REFUND','BILATERAL','SELLER','bcrt1qpayee',1000,100,5,$3,'psbt')`, [randomUUID(), s.escrow.id, hex32()])],
      [0x6b, (s) => db.query(`INSERT INTO disputes (id,"tradeId","escrowId","openedBy",reason,"updatedAt") VALUES ($1,$2,$3,'buyer','test',now())`, [randomUUID(), s.tradeId, s.escrow.id])],
    ]
    for (const [seed, arrange] of traces) {
      const s = await scenario(seed, 'MULTISIG_TAPROOT'); const addr = await publicPolicy(s.escrow.id)
      await cancel(s.tradeId); await absence(db, s.escrow.id, addr); await arrange(s)
      expect([seed, await release(db, s.anchorRef)]).toEqual([seed, 'KEEP:gen2_deposit_not_proven_absent'])
    }

    const live = await scenario(0x6c, 'MULTISIG_TAPROOT'); const liveAddr = await publicPolicy(live.escrow.id)
    await absence(db, live.escrow.id, liveAddr)
    expect(await release(db, live.anchorRef)).toBe('KEEP:escrow_not_terminal_CREATED')
  })

  run("6i. a fact older than 10 minutes => KEEP; two latest facts at the same instant => KEEP:absence_check_tie", async () => {
    const stale = await scenario(0x6d, 'MULTISIG_TAPROOT'); const staleAddr = await publicPolicy(stale.escrow.id)
    await db.query(`UPDATE trades SET status='CANCELLED', "cancelledAt"=$2 WHERE id=$1`, [stale.tradeId, await utcMinus(30)])
    await backdatedAbsence(stale.escrow.id, staleAddr, await utcMinus(11))
    expect(await release(db, stale.anchorRef)).toBe('KEEP:gen2_deposit_not_proven_absent')
    await backdatedAbsence(stale.escrow.id, staleAddr, await utcMinus(9)) // a fresh one proves it
    expect(await release(db, stale.anchorRef)).toBe('RELEASED:L5_GEN2_CANCELLED_NO_DEPOSIT')

    const tie = await scenario(0x6e, 'MULTISIG_TAPROOT'); const tieAddr = await publicPolicy(tie.escrow.id)
    await db.query(`UPDATE trades SET status='CANCELLED', "cancelledAt"=$2 WHERE id=$1`, [tie.tradeId, await utcMinus(30)])
    const at = await utcMinus(2)
    await backdatedAbsence(tie.escrow.id, tieAddr, at); await backdatedAbsence(tie.escrow.id, tieAddr, at)
    expect(await release(db, tie.anchorRef)).toBe('KEEP:absence_check_tie')
  })

  run("6-CTO. a deposit observed or recorded AFTER the absence fact and BEFORE the release keeps the reservation, even with the fact under 10 minutes old", async () => {
    const arrangements: Array<[number, (s: any, addr: string) => Promise<unknown>]> = [
      [0x71, (s, addr) => absence(db, s.escrow.id, addr, 1, 0)], // observed: a later read sees a confirmed transaction
      [0x72, (s, addr) => absence(db, s.escrow.id, addr, 0, 1)], // observed: a later read sees it in the mempool
      [0x73, (s) => fundingEv(s.escrow.id, 'OBSERVED_CONFIRMED', new Date().toISOString())], // recorded: funding evidence
      [0x74, (s) => setEscrow(s.escrow.id, `"txLockId"='${hex32()}', "txLockVout"=0`)], // recorded: the deposit outpoint is bound
    ]
    for (const [seed, depositAppears] of arrangements) {
      const s = await scenario(seed, 'MULTISIG_TAPROOT'); const addr = await publicPolicy(s.escrow.id)
      await cancel(s.tradeId)
      await absence(db, s.escrow.id, addr) // 0/0, fresh
      await new Promise((r) => setTimeout(r, 10)) // a later read, not the same millisecond (that would be KEEP:absence_check_tie, also kept)
      await depositAppears(s, addr)
      expect([seed, await release(db, s.anchorRef)]).toEqual([seed, 'KEEP:gen2_deposit_not_proven_absent'])
      expect((await state(s.anchorRef)).state).toBe('RESERVED')
    }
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
    await releaseEv(g1.escrow.id, 'OBSERVED_CONFIRMED', 'tx1', 100, 110, T(2))
    expect(await release(db, g1.anchorRef)).toBe('KEEP:split_retained_until_rule')
    const g2 = await gen2Refunded(0x82, { status: 'SPLIT' })
    await releaseEv(g2.escrow.id, 'OBSERVED_CONFIRMED', g2.txid, 100, 110, T(2))
    expect(await release(db, g2.anchorRef)).toBe('KEEP:split_retained_until_rule')
  })

  // ── 9. repetition releases once ────────────────────────────────────────────────────────────────────────────────
  run("9. repetition: the same closure processed again (sequential, two concurrent sessions, the projection identity twice) releases ONCE; the capacity comes back once", async () => {
    const s = await gen2Refunded(0x91)
    await releaseEv(s.escrow.id, 'OBSERVED_CONFIRMED', s.txid, 100, 102, T(2))
    const rs = await Promise.all([release(db, s.anchorRef), release(db2, s.anchorRef)])
    expect(rs.filter((x) => x.startsWith('RELEASED:'))).toHaveLength(1)
    expect(rs.filter((x) => x === 'NOOP:already_released')).toHaveLength(1)
    expect(await release(db, s.anchorRef)).toBe('NOOP:already_released')
    expect(await open(s.offer)).toBe(0)

    // the handler's composition: one projection claim per (event, 'offer-capacity.release', trade anchor)
    const { applyEventProjectionOnce } = require('../../src/common/events/event-projection')
    const { tryReleaseOfferCapacity } = require('../../src/modules/open-liquidity/offer-capacity-release')
    const p = await gen2Refunded(0x92)
    await releaseEv(p.escrow.id, 'OBSERVED_CONFIRMED', p.txid, 100, 102, T(2))
    const eventId = randomUUID(); const outcomes: string[] = []
    const project = () => applyEventProjectionOnce(eventId, 'offer-capacity.release', p.anchorRef, async (tx: any) => { outcomes.push(await tryReleaseOfferCapacity(p.anchorRef, tx)) })
    expect(await project()).toBe(true)
    expect(await project()).toBe(false) // redelivery: not applied again
    expect(outcomes).toEqual(['RELEASED:L4_GEN2_CONFIRMED_REFUND'])
  })

  // ── 10. the reorg sweep is the main path for a confirmed refund ────────────────────────────────────────────────
  function mockChain(txid: string, tipHeight: number, blockHeight: number) {
    const tx = new (require('bitcoinjs-lib').Transaction)()
    tx.addInput(Buffer.alloc(32, 0xee), 0); tx.addOutput(Buffer.from(`0014${'22'.repeat(20)}`, 'hex'), 1000n)
    global.fetch = jest.fn(async (url: string) => {
      if (url.includes('/blocks/tip/height')) return { ok: true, status: 200, text: async () => String(tipHeight) } as any
      if (url.includes(`/tx/${txid}/hex`)) return { ok: true, status: 200, text: async () => tx.toHex() } as any
      if (url.includes(`/tx/${txid}/status`)) return { ok: true, status: 200, json: async () => ({ confirmed: true, block_height: blockHeight }) } as any
      return { ok: false, status: 400, json: async () => ({}), text: async () => '' } as any // every other escrow of the shared database: a failed read
    }) as any
  }

  run("10. the reorg sweep gives a confirmed Gen-2 refund back in the pass that records its evidence (event saw KEEP); next pass NOOP; a buriedEnough refund is released before the continue", async () => {
    const { sweepMultisigReleaseReorgs } = require('../../src/modules/open-settlement/multisig-release-reorg-sweep')
    const s = await gen2Refunded(0xa1)
    expect(await release(db, s.anchorRef)).toBe('KEEP:no_release_evidence') // the settlement.escrow.refunded projection's view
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
  run("10b. the reorg sweep: a Gen-2 refund first seen at depth 1 is KEEP; once the same spend in the same block is 3 deep, one new observation and RELEASED:L4; no third row; a spend moved to another block records nothing", async () => {
    const { sweepMultisigReleaseReorgs } = require('../../src/modules/open-settlement/multisig-release-reorg-sweep')
    const rows = async (escrowId: string) => (await db.query(`SELECT kind::text, "observedAtHeight", "tipHeightAtObservation" FROM escrow_release_evidence WHERE "escrowId"=$1 ORDER BY "recordedAt", id`, [escrowId])).rows
    const s = await gen2Refunded(0xd5)
    mockChain(s.txid, 100, 100) // first seen in the tip block: depth 1
    const first = await sweepMultisigReleaseReorgs()
    expect(first.observedBaseline).toContain(s.escrow.id)
    expect(first.capacity).toContainEqual({ escrowId: s.escrow.id, outcome: 'KEEP:release_not_deep_enough' })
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
    mockChain(moved.txid, 110, 104) // the spend now sits in block 104: not the observed context, the reorg branches decide
    const pass = await sweepMultisigReleaseReorgs()
    expect(pass.capacity).toContainEqual({ escrowId: moved.escrow.id, outcome: 'KEEP:release_not_deep_enough' })
    expect(await rows(moved.escrow.id)).toHaveLength(1)
  })

  // ── 10c. invalidation evidence after a real L4 or L5 release blocks the Offer's capacity ─────────────────────
  const openBlocks = async (escrowId: string) => (await db.query(`SELECT reason FROM offer_capacity_blocks WHERE "escrowId"=$1 AND "clearedAt" IS NULL`, [escrowId])).rows.map((r) => r.reason)
  const refusedPair = (fx: any) => fx.committedPair().then(() => 'COMMITTED', (e: any) => `${e?.code ?? ''} ${e?.message ?? e}`)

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

  run("10c-L5. an L5 release is NOT blocked by later evidence on its escrow (L5 stays outside the block trigger): no block, a new pair is still accepted", async () => {
    const s = await scenario(0xd3, 'MULTISIG_TAPROOT')
    await cancel(s.tradeId)
    expect(await release(db, s.anchorRef)).toBe('RELEASED:L5_GEN2_CANCELLED_NO_DEPOSIT')
    await fundingEv(s.escrow.id, 'AMBIGUOUS', new Date().toISOString())
    expect(await openBlocks(s.escrow.id)).toEqual([])
    expect(await refusedPair(s.fx)).toBe('COMMITTED')
  })

  run("10c-controls. unchanged: an L3 release is still blocked by invalidation; a kept (COMPLETED) sale and a confirmation are never blocked", async () => {
    const l3 = await gen1Final(0xd7, 'REFUNDED')
    await releaseEv(l3.escrow.id, 'OBSERVED_CONFIRMED', 'tx1', 100, 101, T(2))
    expect(await release(db, l3.anchorRef)).toBe('RELEASED:L3_FINALIZED_SETTLEMENT')
    await releaseEv(l3.escrow.id, 'REORGED_INVALIDATED', 'tx1', null, null, T(3))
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
  run("11. a failing release inside the projection rolls back only its own claim (the closure stays, the reservation stays, the retry releases); a failing call in a sweep returns null", async () => {
    const { applyEventProjectionOnce } = require('../../src/common/events/event-projection')
    const { tryReleaseOfferCapacity, releaseOfferCapacityForEscrow } = require('../../src/modules/open-liquidity/offer-capacity-release')
    const s = await gen2Refunded(0xb1)
    await releaseEv(s.escrow.id, 'OBSERVED_CONFIRMED', s.txid, 100, 102, T(2))
    const eventId = randomUUID()
    // the capacity row is held by another session: the release hits lock_timeout (a database error), the claim rolls back
    await db2.query('BEGIN')
    await db2.query(`SELECT 1 FROM offer_capacity WHERE "logicalOfferId"=$1 FOR UPDATE`, [s.offer])
    await expect(applyEventProjectionOnce(eventId, 'offer-capacity.release', s.anchorRef, async (tx: any) => {
      await tx.$executeRawUnsafe(`SET LOCAL lock_timeout = '500ms'`)
      await tryReleaseOfferCapacity(s.anchorRef, tx)
    })).rejects.toThrow()
    await db2.query('ROLLBACK')
    expect((await db.query(`SELECT status FROM escrows WHERE id=$1`, [s.escrow.id])).rows[0].status).toBe('REFUNDED')
    expect((await state(s.anchorRef)).state).toBe('RESERVED')
    expect(await applyEventProjectionOnce(eventId, 'offer-capacity.release', s.anchorRef, async (tx: any) => { await tryReleaseOfferCapacity(s.anchorRef, tx) })).toBe(true) // the redelivery applies
    expect((await state(s.anchorRef)).state).toBe('RELEASED')
    expect(await releaseOfferCapacityForEscrow('no-such-escrow')).toBeNull()
  })

  run("11b. after a cancel the app records the absence fact from a conclusive explorer read and releases (L5); an explorer failure or an answer for another address records nothing and keeps", async () => {
    const { releaseOfferCapacityAfterCancel } = require('../../src/modules/open-liquidity/offer-capacity-release')
    const explorer = (addr: string, body: (a: string) => unknown, status = 200) => {
      global.fetch = jest.fn(async (url: string) => {
        if (url.includes('/blocks/tip/height')) return { ok: true, status: 200, text: async () => String(nextTip()) } as any
        if (url.endsWith(`/address/${addr}`)) return { ok: status === 200, status, json: async () => body(addr) } as any
        return { ok: false, status: 400, json: async () => ({}) } as any
      }) as any
    }
    const facts = async (escrowId: string) => Number((await db.query(`SELECT count(*)::int AS n FROM gen2_deposit_absence_checks WHERE "escrowId"=$1`, [escrowId])).rows[0].n)

    const ok = await scenario(0xb2, 'MULTISIG_TAPROOT'); const okAddr = await publicPolicy(ok.escrow.id); await cancel(ok.tradeId)
    explorer(okAddr, (a) => ({ address: a, chain_stats: { tx_count: 0 }, mempool_stats: { tx_count: 0 } }))
    expect(await releaseOfferCapacityAfterCancel(ok.tradeId)).toBe('RELEASED:L5_GEN2_CANCELLED_NO_DEPOSIT')
    expect(await facts(ok.escrow.id)).toBe(1)

    const down = await scenario(0xb3, 'MULTISIG_TAPROOT'); const downAddr = await publicPolicy(down.escrow.id); await cancel(down.tradeId)
    explorer(downAddr, () => ({}), 503)
    expect(await releaseOfferCapacityAfterCancel(down.tradeId)).toBe('KEEP:gen2_deposit_not_proven_absent')
    expect(await facts(down.escrow.id)).toBe(0)

    const other = await scenario(0xb4, 'MULTISIG_TAPROOT'); const otherAddr = await publicPolicy(other.escrow.id); await cancel(other.tradeId)
    explorer(otherAddr, () => ({ address: 'bcrt1qsomeoneelse', chain_stats: { tx_count: 0 }, mempool_stats: { tx_count: 0 } }))
    expect(await releaseOfferCapacityAfterCancel(other.tradeId)).toBe('KEEP:gen2_deposit_not_proven_absent')
    expect(await facts(other.escrow.id)).toBe(0)

    const bad = await scenario(0xb5, 'MULTISIG_TAPROOT'); const badAddr = await publicPolicy(bad.escrow.id); await cancel(bad.tradeId)
    explorer(badAddr, (a) => ({ address: a, chain_stats: { tx_count: -1 }, mempool_stats: {} }))
    expect(await releaseOfferCapacityAfterCancel(bad.tradeId)).toBe('KEEP:gen2_deposit_not_proven_absent')
    expect(await facts(bad.escrow.id)).toBe(0)
  })

  run("11c. the cancelled-trade sweep releases what qualifies and skips a Gen-2 address that already saw a transaction", async () => {
    const { sweepCancelledTradeCapacity } = require('../../src/modules/open-liquidity/offer-capacity-release')
    const noEscrow = await scenario(0xb6, 'MULTISIG', null); await cancel(noEscrow.tradeId)
    const seen = await scenario(0xb7, 'MULTISIG_TAPROOT'); const seenAddr = await publicPolicy(seen.escrow.id); await cancel(seen.tradeId)
    await absence(db, seen.escrow.id, seenAddr, 2, 0)
    global.fetch = jest.fn(async () => ({ ok: false, status: 400, json: async () => ({}) })) as any // no explorer call should be needed
    const r = await sweepCancelledTradeCapacity()
    expect(r.released).toContain(noEscrow.tradeId)
    expect(r.kept).toContainEqual({ tradeId: seen.tradeId, outcome: 'KEEP:gen2_deposit_seen' })
    expect((await state(noEscrow.anchorRef)).state).toBe('RELEASED')
    expect((await state(seen.anchorRef)).state).toBe('RESERVED')
  })

  // ── 12. the unblock criterion is untouched ─────────────────────────────────────────────────────────────────────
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

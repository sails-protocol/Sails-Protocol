// tests/integration/fundedMultisigPrecondition.test.ts
//
// The funded-MULTISIG precondition of migration 20261205120000 (real PostgreSQL). The block is read from the migration file
// itself and run inside a transaction against TEMP "escrows" and "escrow_pending_transactions" tables, which shadow the real
// ones for this session only (pg_temp is searched first); the transaction is always rolled back, so the shared database is
// never touched.
import { readFileSync } from 'fs'
import { join } from 'path'
import { Client } from 'pg'
import { createPostgresIntegrationHarness } from './postgresTestHarness'

const sql = readFileSync(join(__dirname, '../../prisma/migrations/20261205120000_escrow_client_key_addr_unique/migration.sql'), 'utf8')
const blocks = [...sql.matchAll(/-- BEGIN funded-multisig-precondition\n([\s\S]*?)-- END funded-multisig-precondition/g)].map((m) => m[1])
const block = blocks[0]

type Row = { id: string; type: string; status: string; fundedAmount: string | null }
type Pending = { escrowId: string; kind: string }

describe("migration 20261205120000 refuses while a MULTISIG escrow holds funds or has a pending round", () => {
  const pg = createPostgresIntegrationHarness()
  let client: Client

  beforeAll(async () => {
    await pg.probe()
    if (!pg.isAvailable()) return
    client = new Client({ connectionString: pg.getUrl() })
    await client.connect()
  })
  afterAll(async () => { await client?.end() })

  it("the block run here is the single one between the markers, placed before the index is created", () => {
    expect(blocks).toHaveLength(1)
    expect(block).toMatch(/"status" IN \('FUNDS_LOCKED', 'PAYMENT_PENDING', 'DISPUTED', 'EXPIRED'\)/)
    expect(block).toMatch(/FROM "escrow_pending_transactions" p JOIN "escrows" e/)
    expect(sql.indexOf('-- END funded-multisig-precondition')).toBeLessThan(sql.indexOf('CREATE UNIQUE INDEX'))
  })

  async function run(rows: Row[], pending: Pending[] = []): Promise<string | null> {
    pg.requirePostgres('funded MULTISIG precondition')
    await client.query('BEGIN')
    try {
      await client.query('CREATE TEMP TABLE "escrows" ("id" text, "type" text, "status" text, "fundedAmount" numeric(24,8)) ON COMMIT DROP')
      await client.query('CREATE TEMP TABLE "escrow_pending_transactions" ("escrowId" text, "kind" text) ON COMMIT DROP')
      for (const r of rows) await client.query('INSERT INTO "escrows" VALUES ($1, $2, $3, $4)', [r.id, r.type, r.status, r.fundedAmount])
      for (const p of pending) await client.query('INSERT INTO "escrow_pending_transactions" VALUES ($1, $2)', [p.escrowId, p.kind])
      await client.query(block)
      return null
    } catch (e) {
      return (e as Error).message
    } finally {
      await client.query('ROLLBACK')
    }
  }

  it("applies on a database with no funded MULTISIG escrow", async () => {
    expect(await run([])).toBeNull()
  })

  it("applies when MULTISIG escrows are only unfunded or settled, and other types hold funds or have rounds", async () => {
    expect(await run([
      { id: 'e-created', type: 'MULTISIG', status: 'CREATED', fundedAmount: null },
      { id: 'e-completed', type: 'MULTISIG', status: 'COMPLETED', fundedAmount: null },
      { id: 'e-refunded', type: 'MULTISIG', status: 'REFUNDED', fundedAmount: '100400' },
      { id: 'e-split', type: 'MULTISIG', status: 'SPLIT', fundedAmount: null },
      { id: 'e-wdk', type: 'WDK_USDT_EVM', status: 'FUNDS_LOCKED', fundedAmount: null },
    ], [{ escrowId: 'e-wdk', kind: 'release' }])).toBeNull()
  })

  it("refuses, naming it, with a funded MULTISIG escrow whose fundedAmount is NULL (no fee policy)", async () => {
    const err = await run([{ id: 'e-legacy-null', type: 'MULTISIG', status: 'FUNDS_LOCKED', fundedAmount: null }])
    expect(err).toMatch(/MULTISIG escrows hold funds recorded before exact fundedAmount/)
    expect(err).toContain('e-legacy-null FUNDS_LOCKED fundedAmount=NULL')
  })

  // A fractional sat cannot be stored: the column is Decimal(24,8). The round check refuses one in memory (multisigRoundInputBinding).
  it("refuses with a funded MULTISIG escrow whose fundedAmount is in BTC but recorded before this change", async () => {
    const err = await run([{ id: 'e-btc', type: 'MULTISIG', status: 'PAYMENT_PENDING', fundedAmount: '0.001004' }])
    expect(err).toContain('e-btc PAYMENT_PENDING fundedAmount=0.00100400')
  })

  it("refuses with a funded MULTISIG escrow whose fundedAmount was written in sats (a whole number, wrong unit)", async () => {
    const err = await run([{ id: 'e-sats', type: 'MULTISIG', status: 'DISPUTED', fundedAmount: '100400' }])
    expect(err).toContain('e-sats DISPUTED fundedAmount=100400')
  })

  it("refuses for an EXPIRED MULTISIG escrow, whose funds are still at the address", async () => {
    expect(await run([{ id: 'e-expired', type: 'MULTISIG', status: 'EXPIRED', fundedAmount: null }])).toContain('e-expired EXPIRED')
  })

  it("refuses with a pending round on a MULTISIG escrow, even one already settled", async () => {
    const err = await run([{ id: 'e-done', type: 'MULTISIG', status: 'COMPLETED', fundedAmount: null }], [{ escrowId: 'e-done', kind: 'release' }])
    expect(err).toContain('pending rounds: e-done release')
  })
})

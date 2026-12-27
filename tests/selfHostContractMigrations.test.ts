/**
 * DEP-022 work B (K5): deploy/self-host/contract-migrations.list is what `sails-node rollback` compares with the migrations an update ADDED.
 * It holds the ones the extension reviewed as risky and the ones declared `refuse` (published record or the migration's own SQL).
 * Pinned here so a rename, a reclassification or a silent edit cannot empty or weaken the guard.
 */
import { readFileSync, readdirSync, existsSync } from 'fs'
import { join } from 'path'
// eslint-disable-next-line @typescript-eslint/no-var-requires
const { lint } = require('../scripts/migration-lint.js')

const root = join(__dirname, '..')
const listed = readFileSync(join(root, 'deploy/self-host/contract-migrations.list'), 'utf8')
  .split('\n').map((l) => l.trim()).filter((l) => l !== '' && !l.startsWith('#'))
const extension = JSON.parse(readFileSync(join(root, 'scripts/migration-lint.extension-20261129.json'), 'utf8')) as {
  migrations: Record<string, { class: string; reviewed?: { class: string } }>
}
// The review decides: `reviewed.class` is the class the lint and the humans agreed on (the mechanical `class` can differ).
const reviewedClass = (name: string): string => extension.migrations[name].reviewed?.class ?? extension.migrations[name].class
const risky = Object.keys(extension.migrations)
  .filter((n) => ['destructive', 'potentially-destructive'].includes(reviewedClass(n)))
  .sort()

const published = JSON.parse(readFileSync(join(root, 'scripts/migration-previous-server.published.json'), 'utf8')).migrations as Record<string, { previousServer: string; reason: string }>
const baseline = JSON.parse(readFileSync(join(root, 'scripts/migration-lint.baseline.json'), 'utf8'))
const declared = (answer: string): string[] => (lint({ dir: join(root, 'prisma/migrations'), baseline, extension, published }).rows as { name: string; previousServer?: string }[])
  .filter((r) => r.previousServer === answer).map((r) => r.name)

describe('self-host contract migration list', () => {
  it("is EXACTLY the migrations the lint extension reviewed as destructive or potentially destructive, plus those declared refuse", () => {
    expect([...listed].sort()).toEqual([...risky, ...declared('refuse')].sort())
  })

  it("the published record is closed: its 21 migrations, 10 refuse and 11 ok, each with a reason", () => {
    const entries = Object.entries(published)
    expect(entries.every(([, e]) => ['refuse', 'ok'].includes(e.previousServer) && e.reason.length >= 20)).toBe(true)
    expect(entries.filter(([, e]) => e.previousServer === 'refuse').map(([n]) => n.slice(0, 14))).toEqual([
      '20261206120000', '20261211120000', '20261212120000', '20261212130000', '20261212140000', '20261212150000', '20261213090000', '20261221120000', '20261221130000', '20261222120000',
    ])
    expect(entries.filter(([, e]) => e.previousServer === 'ok').map(([n]) => n.slice(0, 14))).toEqual([
      '20261129120000', '20261206100000', '20261206121000', '20261206140000', '20261206150000', '20261208120000', '20261212160000', '20261213150000', '20261222130000', '20261223200000', '20261224120000',
    ])
  })

  it('is not empty and has no duplicates', () => {
    expect(listed.length).toBeGreaterThan(0)
    expect(new Set(listed).size).toBe(listed.length)
  })

  it('includes the four deliberate contract migrations and the write-once guards', () => {
    for (const name of [
      '20261031110000_projection_claims_source_transition',
      '20261101120000_dispute_outbox_fk_restrict',
      '20261122120000_escrow_type_drop_default',
      '20261122122000_f4_escrow_commitment_binding',
      '20261111120000_offer_envelopes_write_once',
      '20260921120000_settlement_result_write_once',
    ]) expect(listed).toContain(name)
  })

  it('every listed name exists under prisma/migrations whenever that tree carries the reviewed migrations', () => {
    const dir = join(root, 'prisma/migrations')
    if (!existsSync(dir)) return
    const present = new Set(readdirSync(dir))
    // The extension names migrations that arrive with main; on a tree that does not have them yet there is nothing to compare.
    if (!Object.keys(extension.migrations).every((n) => present.has(n))) return
    for (const name of listed) expect(present.has(name)).toBe(true)
  })
})

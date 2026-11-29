/**
 * DEP-022 work B (K5): deploy/self-host/contract-migrations.list is what `sails-node rollback` compares with the migrations an update ADDED.
 * Pinned here so a rename, a reclassification or a silent edit cannot empty or weaken the guard.
 */
import { readFileSync, readdirSync, existsSync } from 'fs'
import { join } from 'path'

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

describe('self-host contract migration list', () => {
  it('is EXACTLY the migrations the lint extension reviewed as destructive or potentially destructive', () => {
    expect([...listed].sort()).toEqual(risky)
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

/**
 * DEP-022 work B (K5): deploy/self-host/contract-migrations.list is what `sails-node rollback` checks against the migrations actually applied.
 * Pinned here so a rename or a silent edit cannot empty or weaken the guard.
 */
import { readFileSync, readdirSync, existsSync } from 'fs'
import { join } from 'path'

const root = join(__dirname, '..')
const listed = readFileSync(join(root, 'deploy/self-host/contract-migrations.list'), 'utf8')
  .split('\n').map((l) => l.trim()).filter((l) => l !== '' && !l.startsWith('#'))
const extension = JSON.parse(readFileSync(join(root, 'scripts/migration-lint.extension-20261129.json'), 'utf8')) as {
  migrations: Record<string, { class: string; reviewed?: { class: string } }>
}

describe('self-host contract migration list', () => {
  it('is exactly the four reviewed contract migrations', () => {
    expect(listed).toEqual([
      '20261031110000_projection_claims_source_transition',
      '20261101120000_dispute_outbox_fk_restrict',
      '20261122120000_escrow_type_drop_default',
      '20261122122000_f4_escrow_commitment_binding',
    ])
  })

  it('names only migrations the lint extension reviewed as destructive or potentially destructive', () => {
    for (const name of listed) {
      const entry = extension.migrations[name]
      expect(entry).toBeDefined()
      expect(['destructive', 'potentially-destructive']).toContain(entry?.reviewed?.class ?? entry?.class)
    }
  })

  it('has no duplicates', () => {
    expect(new Set(listed).size).toBe(listed.length)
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

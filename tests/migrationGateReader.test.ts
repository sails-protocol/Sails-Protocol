/**
 * R7 (DEP-022, CTO 31 CP079 D3): the production migration gate reads the applied migrations ONLY through public.sails_migration_state().
 * The runtime role has no privilege on _prisma_migrations (CTO 225 matrix, tests/integration/runtimePrivileges.test.ts), so a direct read
 * fails with 42501 and the server never boots in production. This pins the source so the gate cannot drift back to the table; the real
 * boot as sails_runtime against a migrated database is proven by scripts/docker-runtime-test.sh and the kit tests in CI.
 */
import { readFileSync } from 'fs'
import { join } from 'path'

const source = readFileSync(join(__dirname, '..', 'src', 'common', 'database', 'index.ts'), 'utf8')

describe('production migration gate reader', () => {
  it('reads the four gate fields from public.sails_migration_state()', () => {
    expect(source).toContain('migration_name, checksum, finished_at, rolled_back_at FROM public.sails_migration_state()')
  })

  it('never selects from the _prisma_migrations table directly', () => {
    const code = source.split('\n').filter((l) => !l.trim().startsWith('//') && !l.trim().startsWith('*')).join('\n')
    expect(code).not.toMatch(/FROM\s+(public\.)?"?_prisma_migrations"?/i)
  })

  it('keeps the gate fail-closed: an unreadable state is refused by assertMigrationsApplied', async () => {
    const { assertMigrationsApplied } = await import('../src/common/database/migration-gate')
    await expect(assertMigrationsApplied(async () => { throw Object.assign(new Error('function public.sails_migration_state() does not exist'), { code: '42883' }) }))
      .rejects.toThrow(/not verifiably migrated/)
    await expect(assertMigrationsApplied(async () => { throw Object.assign(new Error('permission denied for function sails_migration_state'), { code: '42501' }) }))
      .rejects.toThrow(/Refusing to boot/)
  })
})

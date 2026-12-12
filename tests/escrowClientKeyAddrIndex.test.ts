// The one-address-per-escrow index must cover exactly the client-key escrow types: the keys of
// NON_CUSTODIAL_PROVIDERS (escrow-providers.ts), the types whose deposit address submitParticipantKey() commits.
// Read as text so the providers (and their configuration) are never loaded.
import { readFileSync } from 'fs'
import { join } from 'path'

const root = join(__dirname, '..')
const read = (p: string) => readFileSync(join(root, p), 'utf8')

const providerTypes = (): string[] => {
  const block = read('src/modules/open-settlement/escrow-providers.ts').match(/export const NON_CUSTODIAL_PROVIDERS[^=]*=\s*\{([^}]*)\}/)
  if (!block) throw new Error('NON_CUSTODIAL_PROVIDERS not found')
  return [...block[1].matchAll(/^\s*([A-Z_]+):/gm)].map((m) => m[1]).sort()
}

const sqlTypeLists = (sql: string): string[][] =>
  [...sql.matchAll(/"type" IN \(([^)]*)\)/g)].map((m) => [...m[1].matchAll(/'([A-Z_]+)'/g)].map((t) => t[1]).sort())

describe("escrows_client_key_addr_key covers every client-key escrow type", () => {
  const sql = read('prisma/migrations/20261205120000_escrow_client_key_addr_unique/migration.sql')

  it("the duplicate check and the index use the same type list as NON_CUSTODIAL_PROVIDERS", () => {
    const types = providerTypes()
    expect(types).toEqual(['LIGHTNING_HODL', 'MULTISIG', 'SAFE_GUARD_EVM'])
    const lists = sqlTypeLists(sql)
    expect(lists).toHaveLength(2) // the DO block's duplicate check and the CREATE UNIQUE INDEX predicate
    for (const list of lists) expect(list).toEqual(types)
  })

  it("is a partial unique index on multisigAddr that excludes NULL, and creates no table", () => {
    expect(sql).toMatch(/CREATE UNIQUE INDEX "escrows_client_key_addr_key" ON "escrows"\("multisigAddr"\)\s*WHERE "type" IN \([^)]*\) AND "multisigAddr" IS NOT NULL;/)
    expect(sql).not.toMatch(/CREATE TABLE/i)
  })
})

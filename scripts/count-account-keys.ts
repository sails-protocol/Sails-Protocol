// Read-only: counts the accounts, and those whose public key is not stored in lowercase. It prints totals only, never a key
// or an account, and changes nothing.
// Exit 0 = none; 1 = at least one; 2 = the count could not run (never read as "none").
//
// usage: DATABASE_URL=... ts-node scripts/count-account-keys.ts
import { prisma } from '../src/common/database'

export interface AccountKeyCount { accounts: number; notLowercase: number }

export async function countAccountKeys(): Promise<AccountKeyCount> {
  const [row] = await prisma.$queryRaw<AccountKeyCount[]>`
    SELECT count(*)::int AS "accounts",
           (count(*) FILTER (WHERE "publicKey" <> lower("publicKey")))::int AS "notLowercase"
    FROM "users"`
  return row
}

if (require.main === module) {
  countAccountKeys()
    .then((c) => {
      console.log(`accounts: ${c.accounts}; key not in lowercase: ${c.notLowercase}`)
      process.exitCode = c.notLowercase > 0 ? 1 : 0
    })
    .catch((e) => { console.error(e); process.exitCode = 2 })
    .finally(() => prisma.$disconnect())
}

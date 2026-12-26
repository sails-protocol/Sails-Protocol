// Read-only: lists the open escrows whose recorded roles need attention (src/modules/open-settlement/role-check.ts).
// Exit 0 = none; 1 = at least one, listed; 2 = the check could not run (never read as "none").
// RULING_WITHOUT_SPEND is also normal for a short time, between a ruling and its transaction: act on it only if it stays.
//
// usage: DATABASE_URL=... ts-node scripts/check-escrow-roles.ts
import { prisma } from '../src/common/database'
import { findEscrowsWithRoleFindings } from '../src/modules/open-settlement/role-check'

async function main(): Promise<void> {
  const reports = await findEscrowsWithRoleFindings()
  for (const r of reports) console.log(`${r.escrowId} ${r.type} ${r.status}: ${r.findings.join(', ')}`)
  console.log(`escrow roles: ${reports.length} open escrow(s) need attention`)
  process.exitCode = reports.length > 0 ? 1 : 0
}

main().catch((e) => { console.error(e); process.exitCode = 2 }).finally(() => prisma.$disconnect())

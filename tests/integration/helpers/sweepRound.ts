// The deposit sweep reads one page of escrows per pass, in id order, and the shared database keeps the escrows other test
// files left. So one pass may not reach a given escrow; one whole round of passes always does.
import type { PrismaClient } from '@prisma/client'
import type { ReconciliationReport } from '../../../src/modules/open-settlement/escrow-settlement-reconciliation.service'

const PAGE = 50 // INTERRUPTED_LOCK_BATCH

/** Restarts the sweep at the first escrow and runs passes until `done` accepts one, for at most one round. Whether it did. */
export async function sweepRound<R = ReconciliationReport>(
  prisma: PrismaClient, done: (report: R) => boolean | Promise<boolean>, pass?: () => Promise<R>,
): Promise<boolean> {
  const sweep = require('../../../src/modules/open-settlement/escrow-settlement-reconciliation.service')
  const run = pass ?? (() => sweep.reconcilePendingSettlements({ projectionGraceMs: 0 }))
  sweep.resetInterruptedLockCursor()
  for (let left = Math.floor((await prisma.escrow.count()) / PAGE) + 1; left > 0; left--) if (await done(await run())) return true
  return false
}

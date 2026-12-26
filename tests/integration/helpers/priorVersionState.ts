import type { DisputeStatus, PrismaClient } from '@prisma/client'

/**
 * A state left by an earlier version: that version cancelled a trade whose deposit was already recorded, writing these
 * two fields and nothing else. No current path produces it; every other row of the test comes from the real path.
 */
export async function cancelledByAnEarlierVersion(prisma: PrismaClient, tradeId: string): Promise<void> {
  await prisma.trade.update({ where: { id: tradeId }, data: { status: 'CANCELLED', cancelledAt: new Date() } })
}

/**
 * A state left by an earlier version: a step after the ruling failed, and that version undid the ruling without looking
 * at the signing round already stored for it. These are its two writes, and nothing else.
 */
export async function rulingUndoneByAnEarlierVersion(prisma: PrismaClient, escrowId: string, status: DisputeStatus): Promise<void> {
  const { revertDisputeRulingRecord } = require('../../../src/modules/open-settlement/dispute-outcome')
  await prisma.dispute.updateMany({
    where: { escrowId },
    data: { status, ruling: null, resolvedAt: null, resolution: null, authoritySignature: null, authorityIssuedAt: null, authorityBuyerBps: null, authorityDecisionVersion: null },
  })
  await revertDisputeRulingRecord(escrowId, 0, prisma)
}

import type { PrismaClient } from '@prisma/client'

/**
 * A state left by an earlier version: that version cancelled a trade whose deposit was already recorded, writing these
 * two fields and nothing else. No current path produces it; every other row of the test comes from the real path.
 */
export async function cancelledByAnEarlierVersion(prisma: PrismaClient, tradeId: string): Promise<void> {
  await prisma.trade.update({ where: { id: tradeId }, data: { status: 'CANCELLED', cancelledAt: new Date() } })
}

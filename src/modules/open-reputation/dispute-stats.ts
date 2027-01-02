/**
 * Dispute statistics counted per trade, read from the trades table (the additive companion of `disputeRate`).
 *
 * `disputeRate` (reputation.service.ts getScore(), liquidity.service.ts getOffer()) stays the frozen counter ratio
 * `users.disputeCount / users.totalTrades`: a disputed and refunded trade adds to the first and not to the second (completions
 * count only on release/split), so it can exceed 1. These three fields count each trade of the participant once, from one set:
 *   disputedTrades     trades whose escrow ever reached DISPUTED (escrow_events.toStatus)
 *   disputeBase        trades that ended COMPLETED (release or split) OR are in disputedTrades
 *   disputeRateByTrade disputedTrades / disputeBase, 0 when disputeBase is 0: between 0 and 1 by construction
 * A refund or cancellation without a dispute is in neither. Nor is a dispute over a deposit that followed the cancellation,
 * whatever its ruling: `users.disputeCount` leaves it out too (depositFollowedCancellation(), same two dates). Released by
 * that ruling, the trade still ends COMPLETED and is in the base.
 * Only counts leave this module, never a trade or escrow id.
 */
import { prisma } from '../../common/database'

export interface DisputeStats {
  disputedTrades: number
  disputeBase: number
  disputeRateByTrade: number
}

/**
 * The stats of every participant in `participantIds`, in ONE query. A trade appears once per participant: the rows are made
 * per role and deduplicated by (participant, trade) with UNION, so a trade between two participants of the same batch counts
 * for both, and a trade whose buyer and seller are the same participant counts once. getScore() and getOffer() call it with
 * one id; a caller with a page of participants calls it once for the page.
 */
export async function disputeStatsFor(participantIds: string[]): Promise<Map<string, DisputeStats>> {
  const ids = [...new Set(participantIds)]
  const out = new Map<string, DisputeStats>(ids.map((id) => [id, { disputedTrades: 0, disputeBase: 0, disputeRateByTrade: 0 }]))
  if (ids.length === 0) return out
  const rows = await prisma.$queryRaw<Array<{ pid: string; disputed: number; base: number }>>`
    WITH part AS (
      SELECT t."buyerId" AS pid, t."id" AS tid FROM "trades" t WHERE t."buyerId" = ANY(${ids})
      UNION
      SELECT t."sellerId" AS pid, t."id" AS tid FROM "trades" t WHERE t."sellerId" = ANY(${ids})
    ), flagged AS (
      SELECT p.pid, t."status" = 'COMPLETED' AS done,
             EXISTS (SELECT 1 FROM "escrows" e JOIN "escrow_events" ev ON ev."escrowId" = e."id"
                      WHERE e."tradeId" = p.tid AND ev."toStatus" = 'DISPUTED'
                        AND (t."cancelledAt" < e."lockedAt") IS NOT TRUE) AS disputed
        FROM part p JOIN "trades" t ON t."id" = p.tid
    )
    SELECT pid, (count(*) FILTER (WHERE disputed))::int AS disputed, (count(*) FILTER (WHERE disputed OR done))::int AS base
      FROM flagged GROUP BY pid`
  for (const r of rows) {
    out.set(r.pid, { disputedTrades: r.disputed, disputeBase: r.base, disputeRateByTrade: r.base > 0 ? r.disputed / r.base : 0 })
  }
  return out
}

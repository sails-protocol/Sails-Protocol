/**
 * Calls of offer_capacity_try_release, the database's only path that gives offer capacity back. The function re-derives every
 * fact under its own locks, so these callers only decide WHEN to ask: always after the closing transaction committed, never
 * inside an escrow lock. 'RELEASED:', 'KEEP:' and 'NOOP:' are outcomes; only a database error is a failure, and a failure never
 * undoes a closure: the reorg sweep and the cancelled-trade sweep ask again on their next pass.
 *
 * Who asks: a refund with a recorded spend (L3/L4) only through the release-leg reorg sweep, which observes the spend again
 * before it asks; a cancellation (L1 (L5 disabled pending design)) right after it commits and again through
 * sweepCancelledTradeCapacity, which also covers a never-funded refund (L2) of a cancelled trade. The settlement.escrow.refunded
 * projection does not ask. A completed sale or a split never asks: their reservation is kept by rule.
 */
import { prisma } from '../../common/database'
import { childLogger } from '../../common/logger'

const log = childLogger('offer-capacity-release')

/**
 * offer_capacity_try_release for one trade anchor. A database error throws. A refund with a recorded spend is not asked here:
 * the function reads the last RECORDED observation, never the chain, so only the reorg sweep, which observes the spend again
 * first, may ask for it (releaseOfferCapacityForEscrow).
 */
export async function tryReleaseOfferCapacity(tradeIntentId: string): Promise<string> {
  const rows = await prisma.$queryRaw<Array<{ r: string }>>`
    SELECT CASE WHEN EXISTS (
      SELECT 1 FROM "trades" t JOIN "escrows" e ON e."tradeId" = t."id"
       WHERE t."tradeIntentId" = ${tradeIntentId} AND e."status" = 'REFUNDED' AND e."txReleaseId" IS NOT NULL
    ) THEN 'KEEP:refund_released_only_by_reorg_sweep' ELSE offer_capacity_try_release(${tradeIntentId}) END AS r`
  return rows[0].r
}

/** The same for the trade of an escrow, for the reorg sweep only (it has just observed the refund's spend): never throws; null when the escrow has no trade anchor or the call failed. */
export async function releaseOfferCapacityForEscrow(escrowId: string): Promise<string | null> {
  try {
    const rows = await prisma.$queryRaw<Array<{ r: string }>>`
      SELECT offer_capacity_try_release(t."tradeIntentId") AS r FROM "escrows" e JOIN "trades" t ON t."id" = e."tradeId"
       WHERE e."id" = ${escrowId} AND t."tradeIntentId" IS NOT NULL`
    return rows[0]?.r ?? null
  } catch (err) {
    log.warn({ msg: 'offer capacity release failed; the next sweep pass asks again', escrowId, err: err instanceof Error ? err.message : String(err) })
    return null
  }
}

/**
 * After a cancellation committed, the release is asked (L1). L5 release disabled pending design: a cancelled trade whose Gen-2
 * escrow is still CREATED keeps its reservation, so no deposit absence fact is read or recorded for it.
 * Never throws: a failure leaves the reservation for the cancelled-trade sweep to ask again.
 */
export async function releaseOfferCapacityAfterCancel(tradeId: string): Promise<string | null> {
  try {
    const trade = await prisma.trade.findUnique({ where: { id: tradeId }, select: { tradeIntentId: true } })
    if (!trade?.tradeIntentId) return null
    return await tryReleaseOfferCapacity(trade.tradeIntentId)
  } catch (err) {
    log.warn({ msg: 'offer capacity release after cancel failed; the cancelled-trade sweep asks again', tradeId, err: err instanceof Error ? err.message : String(err) })
    return null
  }
}

/**
 * The capacity reservation of this escrow's trade (still RESERVED, or RELEASED), whether the escrow has an open capacity block, and
 * whether that block has an unexecuted unblock request less than 24 hours old, by the database clock (read only).
 */
export async function offerCapacityStateForEscrow(escrowId: string): Promise<{ reserved: boolean; released: boolean; blocked: boolean; reviewPending: boolean }> {
  const rows = await prisma.$queryRaw<Array<{ reserved: boolean; released: boolean; blocked: boolean; reviewPending: boolean }>>`
    SELECT r."state" = 'RESERVED' AS reserved, r."state" = 'RELEASED' AS released,
           EXISTS (SELECT 1 FROM "offer_capacity_blocks" b WHERE b."escrowId" = e."id" AND b."clearedAt" IS NULL) AS blocked,
           EXISTS (SELECT 1 FROM "offer_capacity_blocks" b JOIN "offer_capacity_unblock_requests" q ON q."blockId" = b."id"
                    WHERE b."escrowId" = e."id" AND b."clearedAt" IS NULL AND q."executedAt" IS NULL
                      AND q."requestedAt" > clock_timestamp() - interval '24 hours') AS "reviewPending"
      FROM "offer_capacity_reservations" r JOIN "trades" t ON t."tradeIntentId" = r."tradeIntentId" JOIN "escrows" e ON e."tradeId" = t."id"
     WHERE e."id" = ${escrowId}`
  return rows[0] ?? { reserved: false, released: false, blocked: false, reviewPending: false }
}

export interface CancelledCapacitySweepResult {
  released: string[]
  kept: Array<{ tradeId: string; outcome: string }>
  failed: string[]
}

/**
 * Safety net for cancellations: every CANCELLED trade whose reservation is still RESERVED is asked again (a refund projects
 * CANCELLED too: with a recorded spend it is kept for the reorg sweep, by tryReleaseOfferCapacity). A Gen-2 escrow whose
 * latest absence fact already saw a transaction is skipped: an address history does not lose transactions, so it cannot become
 * absent again (its late deposit follows the existing recovery path).
 */
export async function sweepCancelledTradeCapacity(): Promise<CancelledCapacitySweepResult> {
  const result: CancelledCapacitySweepResult = { released: [], kept: [], failed: [] }
  const rows = await prisma.$queryRaw<Array<{ tradeId: string; seen: boolean }>>`
    SELECT t."id" AS "tradeId",
           coalesce((SELECT a."chainTxCount" + a."mempoolTxCount" > 0 FROM "gen2_deposit_absence_checks" a JOIN "escrows" e ON e."id" = a."escrowId"
                      WHERE e."tradeId" = t."id" ORDER BY a."checkedAt" DESC, a."id" DESC LIMIT 1), false) AS seen
      FROM "offer_capacity_reservations" r JOIN "trades" t ON t."tradeIntentId" = r."tradeIntentId"
     WHERE r."state" = 'RESERVED' AND t."status" = 'CANCELLED'`
  for (const row of rows) {
    if (row.seen) { result.kept.push({ tradeId: row.tradeId, outcome: 'KEEP:gen2_deposit_seen' }); continue }
    const outcome = await releaseOfferCapacityAfterCancel(row.tradeId)
    if (outcome === null) result.failed.push(row.tradeId)
    else if (outcome.startsWith('RELEASED:')) result.released.push(row.tradeId)
    else result.kept.push({ tradeId: row.tradeId, outcome })
  }
  return result
}

interface SweepLogger { info: (o: Record<string, unknown>) => void; error: (o: Record<string, unknown>) => void }

/**
 * The cancelled-trade safety net on its own timer, whatever the release reorg sweeper's flag says: L1 (L5 disabled pending design) need no chain depth,
 * and a cancellation whose first ask failed must be asked again. unref()'d, never overlaps itself, never throws (it logs).
 * Returns the timer: clearInterval stops it.
 */
export function startCancelledCapacitySweep(log: SweepLogger, intervalMs: number, sweep: () => Promise<CancelledCapacitySweepResult> = sweepCancelledTradeCapacity): NodeJS.Timeout {
  let running = false
  const timer = setInterval(() => {
    if (running) return
    running = true
    sweep()
      .then(({ released, failed }) => {
        if (released.length || failed.length) log.info({ msg: 'Cancelled-trade capacity sweep completed', module: 'offer-capacity-release', released: released.length, failed: failed.length })
      })
      .catch((err) => log.error({ msg: 'Cancelled-trade capacity sweep failed', module: 'offer-capacity-release', err: err instanceof Error ? err.message : String(err) }))
      .finally(() => { running = false })
  }, intervalMs)
  timer.unref()
  return timer
}

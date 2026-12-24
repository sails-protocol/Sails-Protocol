/**
 * dispute-pending-reconciliation.ts - the sweep over the signing rounds of MULTISIG dispute rulings. Runs in every
 * settlement-reconciler tick (app.ts).
 *
 * A round is stored only after it was checked against its ruling's recorded outcome, in the same transaction
 * (escrow-pending-tx.ts), and a ruling is undone only when it has no round (dispute.service.ts). What is left for this
 * sweep is what an earlier version may have stored:
 * - a round whose ruling is no longer in force blocks the next ruling. With no signature and no execution authorization it
 *   is removed; with either, nobody removes it here: manual review.
 * - a round whose ruling is in force is never removed, even when it fails the check: the check reads today's cost limits
 *   (execution-cost-policy.ts), and removing it would leave a ruling nobody dispatches. Manual review.
 */
import { prisma } from '../../common/database'
import { config } from '../../config'
import { networkFor } from './multisig.provider'
import { loadDisputeRulingRecord, fromDisputeRulingRow } from './dispute-outcome'
import { validateTranslatedOutputsAgainstOutcome } from './dispatch-translation-guard'
import { economicDispositionLockKey, rulingInForce } from './economic-disposition-authority'
import { withEscrowFundingLock } from './escrow-lifecycle'

// A round younger than this may still belong to a request in progress. A safety margin, not an operator setting.
const MIN_AGE_MS = 5 * 60 * 1000

export interface StalePendingReconciliationReport {
  reconciled: Array<{ escrowId: string; pendingTransactionId: string; verdict: 'LEFT_GUARD_PASSED' | 'DELETED_RULING_NOT_IN_FORCE' }>
  skippedTooYoung: string[]
  requiresManualReview: Array<{ escrowId: string; pendingTransactionId: string; code: 'DISPUTE_ROUND_NO_OUTCOME' | 'DISPUTE_ROUND_MISMATCH' | 'DISPUTE_ROUND_RULING_NOT_IN_FORCE' }>
  failed: Array<{ escrowId: string; error: string }>
}

/** Everything is read again under the locks a signature and a new round take (escrow, then dispute). */
async function removeIfRulingNotInForce(round: { id: string; escrowId: string; disputeId: string }): Promise<'DELETED' | 'KEPT' | 'CHANGED'> {
  return withEscrowFundingLock(round.escrowId, async (tx) => {
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${economicDispositionLockKey(round.disputeId)})::bigint)`
    const live = await tx.escrowPendingTransaction.findUnique({ where: { id: round.id }, include: { escrow: { select: { status: true } } } })
    if (!live || live.escrow.status !== 'DISPUTED' || rulingInForce(await tx.dispute.findUnique({ where: { id: round.disputeId } }), live)) return 'CHANGED'
    if (await tx.economicDispositionAuthorization.count({ where: { pendingOperationId: round.id } })) return 'KEPT'
    const { count } = await tx.escrowPendingTransaction.deleteMany({ where: { id: round.id, signatures: { none: {} } } })
    return count === 1 ? 'DELETED' : 'KEPT'
  })
}

/** Safe to run again, and from several instances at once. */
export async function reconcileStalePendingDisputeTranslations(): Promise<StalePendingReconciliationReport> {
  const report: StalePendingReconciliationReport = { reconciled: [], skippedTooYoung: [], requiresManualReview: [], failed: [] }
  // One round per disputed escrow at most, so the page is the number of open disputes.
  const rounds = await prisma.escrowPendingTransaction.findMany({ where: { disputeId: { not: null }, escrow: { type: 'MULTISIG', status: 'DISPUTED' } } })

  for (const round of rounds) {
    const { escrowId, id: pendingTransactionId } = round
    try {
      if (Date.now() - round.createdAt.getTime() < MIN_AGE_MS) {
        report.skippedTooYoung.push(escrowId)
        continue
      }
      if (!rulingInForce(await prisma.dispute.findUnique({ where: { id: round.disputeId! } }), round)) {
        const done = await removeIfRulingNotInForce({ id: round.id, escrowId, disputeId: round.disputeId! })
        if (done === 'DELETED') report.reconciled.push({ escrowId, pendingTransactionId, verdict: 'DELETED_RULING_NOT_IN_FORCE' })
        if (done === 'KEPT') report.requiresManualReview.push({ escrowId, pendingTransactionId, code: 'DISPUTE_ROUND_RULING_NOT_IN_FORCE' })
        continue
      }
      const row = await loadDisputeRulingRecord(escrowId, round.rulingAppealRound!)
      const outcome = row?.outcomeContent ? fromDisputeRulingRow(row).outcome : undefined
      if (!outcome) {
        report.requiresManualReview.push({ escrowId, pendingTransactionId, code: 'DISPUTE_ROUND_NO_OUTCOME' })
        continue
      }
      const check = validateTranslatedOutputsAgainstOutcome(round.unsignedPsbtBase64, outcome, networkFor(config.multisig.network), round.minerFeeSats ?? undefined)
      if (check.ok) report.reconciled.push({ escrowId, pendingTransactionId, verdict: 'LEFT_GUARD_PASSED' })
      else report.requiresManualReview.push({ escrowId, pendingTransactionId, code: 'DISPUTE_ROUND_MISMATCH' })
    } catch (err) {
      report.failed.push({ escrowId, error: err instanceof Error ? err.message : String(err) })
    }
  }
  return report
}

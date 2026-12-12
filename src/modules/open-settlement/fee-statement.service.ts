/**
 * Issue #888: what a recipient is owed, line by line, from the entitlement ledger. Read-only.
 *
 * A line belongs to the participant named by DistributionRecipient.identityKey (User.id). Recipients without one
 * (singleton classes such as the treasury) are nobody's statement. A failed read throws; it is never an empty list.
 * A participant with no recipient registered gets NO_RECIPIENT and no list at all: that is not a balance of zero.
 */
import { prisma } from '../../common/database'
import { config } from '../../config'
import { nativeUnitDecimalsFor } from './entitlement-allocation.service'

export type FeeStatementStatus = 'RECEIVABLE' | 'REVERSED' | 'UNDER_REVIEW'

export async function getFeeStatement(participantId: string, page: { limit: number; offset: number }) {
  const rows = await prisma.entitlementLedgerEntry.findMany({
    where: { recipient: { identityKey: participantId } },
    orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
    take: page.limit,
    skip: page.offset,
    include: {
      reversedBy: { select: { id: true } },
      feeObligation: {
        select: {
          collectionStatus: true,
          feePolicyVersion: { select: { requiredConfirmations: true } },
          evidence: { where: { kind: 'CONFIRMED' }, orderBy: { seq: 'desc' }, take: 1, select: { id: true } },
        },
      },
    },
  })

  if (!rows.length && !(await prisma.distributionRecipient.findFirst({ where: { identityKey: participantId }, select: { id: true } }))) {
    return { state: 'NO_RECIPIENT' as const, entries: null, limit: page.limit, offset: page.offset }
  }

  return {
    state: 'OK' as const,
    entries: rows.map((row) => {
      const { collectionStatus, evidence, feePolicyVersion } = row.feeObligation
      // A reorg recorded but not yet reversed must not read as money owed.
      const current = collectionStatus === 'COLLECTED' && evidence[0]?.id === row.confirmationEvidenceId
      const status: FeeStatementStatus =
        row.kind === 'REVERSAL' || row.reversedBy.length ? 'REVERSED' : current ? 'RECEIVABLE' : 'UNDER_REVIEW'
      return {
        id: row.id,
        date: row.createdAt.toISOString(),
        type: row.kind,
        /** Signed, in the asset's smallest unit (satoshis for BTC); may be fractional. */
        amount: row.amount.toFixed(),
        nativeDecimals: nativeUnitDecimalsFor(row.asset),
        asset: row.asset,
        network: row.rail === 'MULTISIG' ? config.multisig.network : null,
        status,
        origin: { rail: row.rail, feeObligationId: row.feeObligationId },
        // No payout is executed yet: null means "not sent", never zero confirmations.
        txid: null as string | null,
        confirmations: { current: null as number | null, required: feePolicyVersion.requiredConfirmations },
        batch: null as { id: string; total: string } | null,
      }
    }),
    limit: page.limit,
    offset: page.offset,
  }
}

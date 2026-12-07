import type { Escrow } from '@satsails/p2p-trading-sdk'

/**
 * A MULTISIG escrow that requires signed payout destinations gets no deposit address until both parties record theirs.
 * Says whose record is missing for this viewer, or null when the rule does not apply or is already met.
 */
export function payoutRecordPending(
  escrow: Pick<Escrow, 'type' | 'payoutRecordsRequired' | 'payoutDestinations' | 'multisigAddr'> | null | undefined,
  role: 'buyer' | 'seller' | 'other',
): 'mine' | 'counterparty' | null {
  if (!escrow || role === 'other' || escrow.type !== 'MULTISIG' || !escrow.payoutRecordsRequired || escrow.multisigAddr) return null
  const recorded = new Set((escrow.payoutDestinations ?? []).map((d) => d.role))
  if (!recorded.has(role === 'buyer' ? 'BUYER' : 'SELLER')) return 'mine'
  return recorded.has(role === 'buyer' ? 'SELLER' : 'BUYER') ? null : 'counterparty'
}

import { decodeBitcoinAddressNetwork, type Escrow, type PayoutDestinationFields } from '@satsails/p2p-trading-sdk'
import { releaseProfile } from './releaseProfile'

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

/**
 * CTO 2026-12-07 (B): the destination is signed, and the capability profile declared, only by a build that can also
 * sign the release, and only on regtest. The release build is on HOLD and can do neither.
 */
export const canRecordPayout = (): boolean => !releaseProfile.signingHold && releaseProfile.network === 'regtest'

/** The network comes from a full decode of the address, never from its prefix. */
export const payoutAddressFits = (address: string): boolean => decodeBitcoinAddressNetwork(address) === 'regtest'

/** The record to sign for the address the participant typed and confirmed. Throws before any key is touched. */
export function payoutRecordFields(
  escrow: Pick<Escrow, 'id' | 'commitmentPair'>,
  role: 'buyer' | 'seller',
  destination: string,
): PayoutDestinationFields {
  if (!canRecordPayout()) throw new Error('This build does not record payout destinations')
  if (!payoutAddressFits(destination)) throw new Error('The payout destination is not a regtest address')
  const commitmentDigest = escrow.commitmentPair?.commitmentDigest
  if (!commitmentDigest) throw new Error(`Escrow ${escrow.id} has no commitment to bind the destination to`)
  return { commitmentDigest, escrowId: escrow.id, role: role === 'buyer' ? 'BUYER' : 'SELLER', destination, network: 'regtest' }
}

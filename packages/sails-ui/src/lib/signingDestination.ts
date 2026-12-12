/**
 * STG-001-C B2: the party a signing round pays (buyer on release, seller on refund) signs only if its destination is
 * the payout address they registered themselves or, on an escrow with signed payout records, the one they signed on
 * this device (never the node's copy of it). On those escrows the other signer also refuses a round that does not pay
 * what the node says the beneficiary recorded; that copy comes from the node, so it is not proof, and the signing card
 * shows it for a human check. Called on both signing paths, after the HOLD gate and before any key is decrypted.
 */
import type { EscrowPendingTransaction } from '@satsails/p2p-trading-sdk'
import { MultisigSigningIntentError } from './multisigSigningIntent'
import { t } from '../i18n'

/** Who is about to sign, and the payout address they registered for this trade's asset (null: none registered; undefined: could not be read). */
export interface SigningViewer {
  role: 'buyer' | 'seller' | 'other'
  ownPayoutAddress: string | null | undefined
  /** True when `ownPayoutAddress` is what this person signed on this device for this escrow. */
  signedOnDevice?: boolean
  /** On an escrow with signed payout records: each party's recorded destination as the node returns it. */
  recorded?: { buyer?: string; seller?: string }
}

export function assertOwnDestination(pending: Pick<EscrowPendingTransaction, 'kind' | 'toAddress'>, viewer: SigningViewer): void {
  const beneficiary = pending.kind === 'release' ? 'buyer' : pending.kind === 'refund' ? 'seller' : null
  if (!beneficiary || viewer.role === 'other') return
  if (viewer.role !== beneficiary) {
    if (viewer.recorded && pending.toAddress !== viewer.recorded[beneficiary]) {
      throw new MultisigSigningIntentError('Pending transaction does not pay the destination recorded for the other party.', t('escrow.multisig.counterpartyPayoutMismatch'))
    }
    return
  }
  if (viewer.ownPayoutAddress === undefined) {
    throw new MultisigSigningIntentError('Signer\'s registered payout address could not be read.', t('escrow.multisig.payoutUnknown'))
  }
  if (!viewer.ownPayoutAddress) {
    throw new MultisigSigningIntentError('Signer has no registered payout address to compare the destination with.', t(viewer.signedOnDevice ? 'escrow.multisig.noSignedPayout' : 'escrow.multisig.noOwnPayout'))
  }
  if (pending.toAddress !== viewer.ownPayoutAddress) {
    throw new MultisigSigningIntentError('Pending transaction pays an address other than the signer\'s registered payout address.', t(viewer.signedOnDevice ? 'escrow.multisig.signedPayoutMismatch' : 'escrow.multisig.payoutMismatch'))
  }
}

import { t, type MessageKey } from '../i18n'
import { displayAmount } from './offerAmount'

/** The node's depositObserved (all roles): detected = exact-value output seen, unconfirmed; confirmed = confirmed, not yet bound. */
export type DepositObserved = 'detected' | 'confirmed' | null | undefined

/**
 * The ONE deposit line of the Gen-2 panel. A deposit the node SAW but has not confirmed is never
 * "held", "confirmed" or "registered"; the old "no deposit seen" line never shows next to a detected one.
 * `bound` = the old view.deposit ('none' | 'seen' | 'confirmed'), derived from the bound funding output.
 */
export function depositKey(bound: 'none' | 'seen' | 'confirmed' | 'unknown', observed: DepositObserved, notChecked = false): MessageKey {
  if (bound === 'confirmed') return 'escrow.gen2.deposit.confirmed'
  if (bound === 'unknown') return 'escrow.gen2.deposit.unknown' // null count: never "seen"; the transaction may have vanished after a reorg
  if (bound === 'seen') return 'escrow.gen2.deposit.seen'
  if (observed === 'detected') return 'escrow.gen2.deposit.detected'
  if (observed === 'confirmed') return 'escrow.gen2.deposit.confirmed'
  if (notChecked) return 'escrow.gen2.checkUnavailable' // the node could not read the address: never "no deposit"
  return 'escrow.gen2.deposit.none'
}

export const depositLine = (bound: 'none' | 'seen' | 'confirmed' | 'unknown', observed: DepositObserved, notChecked = false): string => t(depositKey(bound, observed, notChecked))

/** Node field depositMismatch (seller only): a CONFIRMED output of another value. Both values in the approved format; never offers the registration. */
// Local on purpose: fundingInstruction.ts pulls the SDK runtime into this pure module.
const satsToBtcString = (sats: bigint): string => `${sats / 100000000n}.${(sats % 100000000n).toString().padStart(8, '0')}`

export function depositMismatchLine(m: { expectedSats: string; seenSats: string[] } | null | undefined, locale: string, asset = 'BTC'): string | null {
  if (!m || !/^\d{1,16}$/.test(m.expectedSats) || m.seenSats.length === 0 || m.seenSats.some((x) => !/^\d{1,16}$/.test(x))) return null
  const show = (sats: string) => displayAmount(satsToBtcString(BigInt(sats)), asset, asset, locale).text
  return t('escrow.gen2.deposit.mismatch', { seen: m.seenSats.map(show).join(', '), expected: show(m.expectedSats) })
}

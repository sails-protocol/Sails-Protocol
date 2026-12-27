import { amountText, canonicalDecimal, SATS_DISPLAY_BELOW } from './offerAmount'

/**
 * The deposit instruction (exact total + address) is shown only when the node's total is a valid positive amount
 * (up to 8 decimals). The node exposes no fee-reserve field in this view, so the text never cites a reserve; a bad or
 * zero total shows no send instruction at all.
 */
export function depositTotalValid(total: unknown): total is string {
  return typeof total === 'string' && /^\d{1,16}(\.\d{1,8})?$/.test(total) && /[1-9]/.test(total)
}

/**
 * The node's exact total, for the screen: the number in the viewer's format ("0,00005") and, when the total is below
 * 10 000 sats, the same amount in sats ("5.000") so it reads like the offer screens. Never the raw "0.00005000" string.
 * Only call with a total that passed depositTotalValid.
 */
export function depositTotalParts(total: string, locale: string): { amount: string; sats: string | null } {
  const raw = canonicalDecimal(total) ?? total
  const dec = raw.includes('.') ? raw.replace(/0+$/, '').replace(/\.$/, '') : raw
  const [w, f = ''] = dec.split('.')
  const sats = BigInt(w + f.padEnd(8, '0'))
  return { amount: amountText(dec, '', locale).trim(), sats: sats > 0n && sats < SATS_DISPLAY_BELOW ? sats.toLocaleString(locale) : null }
}

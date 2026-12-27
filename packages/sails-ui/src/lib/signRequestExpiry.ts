import { t } from '../i18n'

/**
 * The line about how long a signing request is valid. Pure: the validity is ONLY what the node reports
 * (never computed here); no validity -> nothing is shown. Local time, no seconds, no countdown; another day adds DD/MM (with the year when it is another year).
 */
export function signRequestLine(validUntil: string | null | undefined, nowMs: number, locale: string, otherPartyMissing = false, mineSigned = false): string | null {
  if (!validUntil) return null
  const end = new Date(validUntil)
  if (Number.isNaN(end.getTime())) return null
  if (end.getTime() <= nowMs) return t('escrow.sign.expired')
  const time = end.toLocaleTimeString(locale, { hour: '2-digit', minute: '2-digit' })
  const sameDay = end.toDateString() === new Date(nowMs).toDateString()
  // "The other party's signature is missing" only when the node says so AND my own signature is already registered; otherwise just the validity.
  const k = otherPartyMissing && mineSigned ? ['escrow.sign.validUntil', 'escrow.sign.validUntilDate'] as const : ['escrow.sign.validUntilShort', 'escrow.sign.validUntilShortDate'] as const
  return sameDay ? t(k[0], { time }) : t(k[1], { date: end.toLocaleDateString(locale, end.getFullYear() === new Date(nowMs).getFullYear() ? { day: '2-digit', month: '2-digit' } : { day: '2-digit', month: '2-digit', year: 'numeric' }), time })
}

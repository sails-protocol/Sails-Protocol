import { t } from '../../i18n'
import { SUPPORT_EMAIL } from '../../lib/docs'

/**
 * Where to report a spend case (sent, recorded or not readable): the support e-mail, shown in every one of those states.
 * Until the mailbox exists it reads "Em breve", the same as the footer; it never promises a reversal.
 */
export function SpendReportChannel() {
  const label = t('escrow.gen2.spend.report')
  return SUPPORT_EMAIL
    ? <p className="text-sm"><a href={`mailto:${SUPPORT_EMAIL}`} className="text-brand-text-secondary underline underline-offset-2 hover:text-brand-text">{label}</a></p>
    : <p className="text-sm text-brand-text-muted">{label} ({t('common.soon')})</p>
}

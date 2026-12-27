/**
 * Layer A: where the fiat payment goes. The host passes the method label,
 * the offer's free-text details and the visibility from deriveTradeState():
 * hidden until the escrow status records the funds as locked (buyer), muted
 * and collapsed once it is no longer an instruction to act on. The access
 * rule is the node's: the other party reads the offer's details only from
 * the recorded lock until the trade ends. Not a funding guarantee.
 */
import { CopyButton } from '../ui/CopyButton'
import { SafetyNote } from '../ui/SafetyNote'
import { SafetyCenterLink } from '../safety/SafetyCenterLink'
import { Alert } from '../ui/alert'
import { Button } from '../ui/button'
import type { InstructionsVisibility } from '../../lib/tradeState'
import { t } from '../../i18n'

interface Props {
  viewer: 'buyer' | 'seller'
  /** The trade's method is a bank method (lib/paymentCheck.ts): only then the own-account line shows. */
  bankMethod?: boolean
  visibility: InstructionsVisibility
  methodLabel: string
  details: string | null
  /** The details are being read again: no answer yet, so nothing is said about them missing. */
  loading?: boolean
  /** Inside the current-stage card: a divided section, not a box in a box. */
  embedded?: boolean
  /** Set while the local key is locked: the details exist but cannot be read here, so say that (never "none recorded"). */
  onUnlock?: () => void
  /** Gen-2 buyer: funds are locked but a receiving address is still unauthorized, so "after the lock" would be false. */
  waitingForDestinations?: boolean
  /** A refund request by agreement is open for these funds: the buyer is not guided to pay (the node's own plan). */
  waitingForRefund?: boolean
  /** A refund request by agreement is open and this buyer has not signed it (nor chosen to pay yet): the screen says so, not that they signed. */
  choosingRefund?: boolean
  /** The node says not to pay now (its payment window ended, for example). */
  payOnHold?: boolean
}

function Details({ viewer, details, loading, onUnlock }: Pick<Props, 'viewer' | 'details' | 'loading' | 'onUnlock'>) {
  if (loading) return <p role="status" className="text-sm text-brand-text-secondary">{t('trade.payment.loadingDetails')}</p>
  if (!details && onUnlock) {
    return (
      <Alert tone="warning">
        <p>{t(viewer === 'buyer' ? 'trade.payment.lockedBuyer' : 'trade.payment.lockedSeller')}</p>
        <Button variant="secondary" onClick={onUnlock} className="mt-2 min-h-11">{t('auth.unlock.action')}</Button>
      </Alert>
    )
  }
  if (!details) {
    // A safety warning (no details means no paying), not plain body text.
    return (
      <Alert tone="warning">
        {t(viewer === 'buyer' ? 'trade.payment.noDetailsBuyer' : 'trade.payment.noDetailsSeller')}
      </Alert>
    )
  }
  return (
    <div className="flex flex-col gap-2 sm:flex-row sm:items-start">
      <p className="min-w-0 flex-1 whitespace-pre-line text-sm text-brand-text [overflow-wrap:anywhere]">{details}</p>
      <CopyButton value={details} label={t('trade.payment.copyDetails')} className="w-fit shrink-0 min-h-11 px-3" />
    </div>
  )
}

export function PaymentInstructions({ viewer, bankMethod = false, visibility, methodLabel, details, loading, embedded = false, onUnlock, waitingForDestinations, waitingForRefund, choosingRefund, payOnHold }: Props) {
  const title = t(viewer === 'buyer' ? 'trade.payment.titleBuyer' : 'trade.payment.titleSeller', { method: methodLabel })

  if (visibility === 'inactive') {
    // Locked: the unlock button is the content, and inside a closed details the mouse cannot reach it (it sat under the aside on a narrow screen).
    return (
      <details open={!details && !!onUnlock ? true : undefined} className="rounded-lg border border-brand-border-subtle bg-brand-surface p-4">
        <summary className="min-h-11 cursor-pointer text-sm text-brand-text-secondary flex items-center">
          {title} <span className="ml-1">{t('trade.payment.noPendingAction')}</span>
        </summary>
        <div className="mt-2"><Details viewer={viewer} details={details} loading={loading} onUnlock={onUnlock} /></div>
      </details>
    )
  }

  return (
    <section id="payment-instructions" tabIndex={-1} aria-label={title} className={embedded ? 'border-t border-brand-border-subtle pt-4' : 'rounded-lg border border-brand-border-subtle bg-brand-surface p-4'}>
      <h2 className="text-sm font-semibold text-brand-text">{title}</h2>
      <div className="mt-2">
        {visibility === 'hidden' ? (
          <p className="text-sm text-brand-text-secondary">
            {t(payOnHold ? 'trade.payment.hiddenOnHold' : waitingForRefund ? 'trade.payment.hiddenUntilRefundDecided' : choosingRefund ? 'trade.payment.hiddenUntilRefundChoose' : waitingForDestinations ? 'trade.payment.hiddenUntilDestinations' : 'trade.payment.hiddenUntilLocked')}
          </p>
        ) : (
          <>
            <Details viewer={viewer} details={details} loading={loading} onUnlock={onUnlock} />
            {viewer === 'buyer' && details && (
              <SafetyNote className="mt-3">
                {t('trade.payment.safety')}{bankMethod ? ` ${t('trade.payment.ownAccount')}` : ''}{' '}
                <SafetyCenterLink page="thirdPartyPayments">{t('shell.safetyCenter.howToStaySafe')}</SafetyCenterLink>
              </SafetyNote>
            )}
            {viewer === 'seller' && details && (
              <p className="mt-2 text-xs text-brand-text-secondary">
                {t('trade.payment.sellerNote')}
              </p>
            )}
            {details && (
              <p className="mt-2 text-xs text-brand-text-secondary">
                {/* Payment details show only once the escrow is locked (hiddenUntilLocked), when neither party can cancel (cancel is only before the escrow): the seller warns the buyer in the chat or opens a dispute; the buyer does not pay. */}
                {t(viewer === 'seller' ? 'trade.payment.noEditAfterAgreement' : 'trade.payment.noEditAfterAgreementBuyer')}
              </p>
            )}
          </>
        )}
      </div>
    </section>
  )
}

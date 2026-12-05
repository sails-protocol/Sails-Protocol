/**
 * Layer A: the P-1 deposit read for a MULTISIG escrow, from deriveDepositStatus(). Presentational only: every string
 * comes from the view. Not mounted in the integrated app until the backend ships `settlement.deposits()` (CTO 31,
 * 2026-12-05); until then it is shown only on the dev preview with example data.
 */
import { useId } from 'react'
import type { DepositStatusView } from '../../lib/depositStatus'
import { Button } from '../ui/button'
import { t } from '../../i18n'

export function DepositStatusPanel({ view, onRefresh, refreshing = false }: { view: DepositStatusView; onRefresh?: () => void; refreshing?: boolean }) {
  const titleId = useId()
  const message = view.unavailable ?? view.empty
  return (
    <section aria-labelledby={titleId} className="mt-4 rounded-md bg-brand-surface p-3">
      <div className="flex flex-wrap items-start justify-between gap-2">
        <div className="min-w-0">
          <h3 id={titleId} className="text-sm font-semibold text-brand-text">{t('deposits.title')}</h3>
          <p className="text-caption text-brand-text-muted">{view.checkedAt}</p>
        </div>
        {onRefresh && (
          <Button variant="outline" onClick={onRefresh} loading={refreshing} className="h-auto min-h-9 touch:min-h-11 whitespace-normal text-sm">
            {t('deposits.refresh')}
          </Button>
        )}
      </div>
      {/* Polite: a refresh that changes the status is announced without moving focus. */}
      <div aria-live="polite">
        {message && <p className="mt-3 text-sm text-brand-text">{message}</p>}
        {view.severalExact && <p className="mt-3 text-sm text-brand-text">{view.severalExact}</p>}
        {view.rows.length > 0 && (
          <ul className="mt-3 flex flex-col gap-3">
            {view.rows.map((r) => (
              <li key={r.outpoint} className="flex flex-col gap-1 border-t border-brand-border-subtle pt-3 first:border-t-0 first:pt-0">
                <span className="text-sm font-medium text-brand-text">{r.title}</span>
                <span className="text-sm tabular-nums text-brand-text">{r.amount}</span>
                {r.notes.map((n) => <span key={n} className="text-sm text-brand-text-secondary">{n}</span>)}
                <span className="text-caption text-brand-text-muted">
                  {t('deposits.outpoint')}: <span className="font-mono [overflow-wrap:anywhere]">{r.outpoint}</span>
                </span>
              </li>
            ))}
          </ul>
        )}
      </div>
    </section>
  )
}

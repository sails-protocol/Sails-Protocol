/**
 * Layer A: the participant types their own payout destination, reviews address and network, and confirms the signature.
 * Never prefilled: what gets signed is what the person chose, not what the node proposes.
 */
import { useId, useState } from 'react'
import { Input } from '../ui/input'
import { Button } from '../ui/button'
import { ConfirmActionDialog } from '../ui/ConfirmActionDialog'
import { payoutAddressFits } from '../../lib/payoutRecord'
import { t } from '../../i18n'

interface Props {
  role: 'buyer' | 'seller'
  busy: boolean
  onRecord: (address: string) => void
}

export function PayoutRecordCard({ role, busy, onRecord }: Props) {
  const id = useId()
  const [value, setValue] = useState('')
  const [reviewing, setReviewing] = useState(false)
  const address = value.trim()
  const fits = !!address && payoutAddressFits(address)
  return (
    <form className="mt-3" onSubmit={(e) => { e.preventDefault(); if (fits) setReviewing(true) }}>
      <label htmlFor={id} className="text-xs font-medium text-brand-text-secondary">{t(`trade.payoutRecord.label.${role}`)}</label>
      <div className="mt-1 flex flex-col gap-2 sm:flex-row">
        <Input id={id} value={value} onChange={(e) => setValue(e.target.value)} autoComplete="off" spellCheck={false} aria-invalid={!!address && !fits} aria-describedby={`${id}-hint`} className="min-h-11 font-mono text-field" />
        <Button type="submit" variant="outline" loading={busy} disabled={!fits} className="min-h-11 shrink-0 text-sm">{t('trade.payoutRecord.review')}</Button>
      </div>
      <p id={`${id}-hint`} role="status" className="mt-1 text-xs text-brand-danger-fg">{address && !fits ? t('trade.payoutRecord.invalid') : ''}</p>
      <ConfirmActionDialog
        open={reviewing}
        onOpenChange={setReviewing}
        title={t('trade.payoutRecord.confirmTitle')}
        consequence={t('trade.payoutRecord.confirmConsequence')}
        summary={[{ label: t('trade.payoutRecord.address'), value: address }, { label: t('trade.payoutRecord.network'), value: 'regtest' }]}
        confirmLabel={t('trade.payoutRecord.sign')}
        onConfirm={() => { setReviewing(false); onRecord(address) }}
        busy={busy}
      />
    </form>
  )
}

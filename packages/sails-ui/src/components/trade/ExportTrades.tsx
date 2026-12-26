/** Period statement of the viewer's own trades, in progress included, as CSV (#746). TXIDs live in each trade's record. */
import { useId, useState } from 'react'
import { Download } from 'lucide-react'
import type { Trade } from '@satsails/p2p-trading-sdk'
import { sailsClient } from '../../lib/sailsClient'
import { allTrades, csv, download, inPeriod } from '../../lib/tradeRecord'
import { t } from '../../i18n'
import { Button } from '../ui/button'
import { Input } from '../ui/input'
import { Popover, PopoverContent, PopoverTrigger } from '../ui/popover'

export function ExportTrades({ viewerId }: { viewerId: string }) {
  const id = useId()
  const [open, setOpen] = useState(false)
  const [from, setFrom] = useState('')
  const [to, setTo] = useState('')
  const [busy, setBusy] = useState(false)
  const [message, setMessage] = useState('')

  const run = async () => {
    setBusy(true)
    setMessage('')
    try {
      const rows = (await allTrades((p) => sailsClient.openp2p.getTrades(p))).filter((tr) => inPeriod(tr, from, to))
      if (rows.length === 0) return setMessage(t('record.csvEmpty'))
      const head = ['record.id', 'record.date', 'record.side', 'record.crypto', 'record.network', 'record.price', 'record.total', 'record.fees', 'record.status', 'record.completedAt'] as const
      const body = rows.map((tr) => [
        tr.id, tr.createdAt, t(tr.buyerId === viewerId ? 'trades.role.buyer' : 'trades.role.seller'), `${tr.amount} ${tr.asset}`,
        tr.network ?? t('record.unavailable'), tr.priceUsd, tr.totalUsd, t('record.unavailable'), t(`labels.tradeStatus.${tr.status.toLowerCase() as Lowercase<Trade['status']>}`),
        tr.completedAt ?? t(tr.status === 'CANCELLED' ? 'record.none' : tr.status === 'COMPLETED' ? 'record.unavailable' : 'record.stillPending'),
      ])
      download('sails-trades.csv', csv([head.map((k) => (k === 'record.date' || k === 'record.completedAt' ? `${t(k)} (UTC)` : t(k))), ...body]), 'text/csv;charset=utf-8')
      setOpen(false)
    } catch {
      setMessage(t('record.csvFailed'))
    } finally {
      setBusy(false)
    }
  }

  // The dates belong to the file, not to the list: they open with the button, so they never read as a list filter.
  // They are the device's own date fields, in the device's own format.
  return (
    <div className="mt-4 flex justify-end">
      <Popover open={open} onOpenChange={(next) => { setOpen(next); setMessage('') }}>
        <PopoverTrigger asChild>
          <Button variant="outline" className="h-auto min-h-10 max-w-full whitespace-normal touch:min-h-11"><Download aria-hidden="true" />{t('record.csv')}</Button>
        </PopoverTrigger>
        <PopoverContent align="end" collisionPadding={16} aria-labelledby={`${id}-title`} aria-describedby={`${id}-hint`} className="max-h-[var(--radix-popover-content-available-height)] w-88 max-w-[calc(100vw-2rem)] overflow-y-auto p-3">
          <p id={`${id}-title`} className="hyphens-auto text-title-sm font-semibold text-brand-text">{t('record.csvTitle')}</p>
          <p id={`${id}-hint`} className="mt-1 hyphens-auto text-body-sm text-brand-text-secondary">{t('record.csvHint')}</p>
          <div className="mt-3 grid grid-cols-[repeat(auto-fit,minmax(min(100%,8.5rem),1fr))] gap-2">
            <label className="min-w-0 text-body-sm text-brand-text-secondary">{t('record.from')}<Input type="date" value={from} max={to || undefined} onChange={(e) => setFrom(e.target.value)} className="mt-1 min-w-0 px-[8px] [&::-webkit-calendar-picker-indicator]:-ms-3" /></label>
            <label className="min-w-0 text-body-sm text-brand-text-secondary">{t('record.to')}<Input type="date" value={to} min={from || undefined} onChange={(e) => setTo(e.target.value)} className="mt-1 min-w-0 px-[8px] [&::-webkit-calendar-picker-indicator]:-ms-3" /></label>
          </div>
          <Button onClick={run} loading={busy} className="mt-3 h-auto min-h-10 w-full whitespace-normal touch:min-h-11"><Download aria-hidden="true" />{t('record.csvDownload')}</Button>
          <p role="status" className="mt-2 text-body-sm text-brand-text-secondary empty:mt-0">{message}</p>
        </PopoverContent>
      </Popover>
    </div>
  )
}

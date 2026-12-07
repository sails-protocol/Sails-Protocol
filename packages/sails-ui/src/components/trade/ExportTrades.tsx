/** Period statement of the viewer's own trades, in progress included, as CSV (#746). TXIDs live in each trade's record. */
import { useState } from 'react'
import type { Trade } from '@satsails/p2p-trading-sdk'
import { sailsClient } from '../../lib/sailsClient'
import { csv, download, inPeriod } from '../../lib/tradeRecord'
import { t } from '../../i18n'
import { Button } from '../ui/button'
import { Input } from '../ui/input'

// Every page, not just the ones on screen: a statement that silently stops at 50 would be wrong.
async function allTrades(): Promise<Trade[]> {
  const all: Trade[] = []
  // shortcut: 200 pages (10,000 trades). A node that ignores `offset` must not loop forever; hitting it fails the export.
  for (let page = 0; page < 200; page++) {
    const page = await sailsClient.openp2p.getTrades({ limit: 50, offset: all.length })
    all.push(...page.trades)
    if (!page.hasMore || page.trades.length === 0) return all
  }
  throw new Error('too many pages')
}

export function ExportTrades({ viewerId }: { viewerId: string }) {
  const [from, setFrom] = useState('')
  const [to, setTo] = useState('')
  const [busy, setBusy] = useState(false)
  const [message, setMessage] = useState('')

  const run = async () => {
    setBusy(true)
    setMessage('')
    try {
      const rows = (await allTrades()).filter((tr) => inPeriod(tr, from, to))
      if (rows.length === 0) return setMessage(t('record.csvEmpty'))
      const head = ['record.id', 'record.date', 'record.side', 'record.crypto', 'record.network', 'record.price', 'record.total', 'record.fees', 'record.status', 'record.completedAt'] as const
      const body = rows.map((tr) => [
        tr.id, tr.createdAt, t(tr.buyerId === viewerId ? 'trades.role.buyer' : 'trades.role.seller'), `${tr.amount} ${tr.asset}`,
        tr.network ?? t('record.unavailable'), tr.priceUsd, tr.totalUsd, t('record.unavailable'), t(`labels.tradeStatus.${tr.status.toLowerCase() as Lowercase<Trade['status']>}`),
        tr.completedAt ?? t(tr.status === 'CANCELLED' ? 'record.none' : tr.status === 'COMPLETED' ? 'record.unavailable' : 'record.stillPending'),
      ])
      download('sails-trades.csv', csv([head.map((k) => t(k)), ...body]), 'text/csv;charset=utf-8')
    } catch {
      setMessage(t('record.csvFailed'))
    } finally {
      setBusy(false)
    }
  }

  return (
    <div className="mt-4 flex flex-wrap items-end gap-3">
      <label className="text-body-sm text-brand-text-secondary">{t('record.from')}<Input type="date" value={from} onChange={(e) => setFrom(e.target.value)} /></label>
      <label className="text-body-sm text-brand-text-secondary">{t('record.to')}<Input type="date" value={to} onChange={(e) => setTo(e.target.value)} /></label>
      <Button variant="outline" onClick={run} disabled={busy} className="touch:min-h-11">{t('record.csv')}</Button>
      <p role="status" className="text-body-sm text-brand-text-secondary">{message}</p>
    </div>
  )
}

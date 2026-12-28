/**
 * A trade's record (#885, #746): summary, then payment, escrow deposit and release or refund as separate steps, with
 * the dispute decision apart from its execution. Read-only. The receipt repeats exactly what the screen shows.
 */
import { ArrowLeft } from 'lucide-react'
import { AssetIcon } from '../components/ui/AssetIcon'
import { ASSET_SHORT_LABELS } from '../lib/labels'
import { tradeNetwork } from '../lib/assetCatalog'
import { useCallback, useEffect, useState } from 'react'
import { Link, useParams } from 'react-router'
import type { Escrow, Trade } from '@satsails/p2p-trading-sdk'
import { useAuth } from '../context/AuthContext'
import { sailsClient } from '../lib/sailsClient'
import { chainEvents, depositConfirmations, download, rulingKey, type ChainEvent } from '../lib/tradeRecord'
import { formatDateTime, formatUsdExact } from '../lib/format'
import { ESCROW_STATE_LABEL } from '../lib/tradeState'
import { getLocale, t } from '../i18n'
import { depositsReadShown, type EscrowDepositsRead } from '../lib/depositStatus'
import { protocolFeeRateLabel } from '../lib/faq'
import { Page, PageHeader } from '../components/layout/PageHeader'
import { Button } from '../components/ui/button'
import { Card } from '../components/ui/card'
import { CopyButton } from '../components/ui/CopyButton'
import { StateBlock } from '../components/ui/StateBlock'

interface Section { title: string; rows: [label: string, value: string][]; note?: string; event?: ChainEvent }

function sections(trade: Trade, escrow: Escrow | null, deposits: EscrowDepositsRead | null, viewerId: string): Section[] {
  const none = t('record.none')
  const unavailable = t('record.unavailable')
  const network = tradeNetwork(trade)
  const chain = chainEvents(escrow)
  const dispute = escrow?.disputes?.[0]
  const date = (iso: string | null) => (iso ? formatDateTime(iso) : none)
  const seen = depositConfirmations(deposits, escrow)
  const eventRows = (e: ChainEvent, confirmation: string = unavailable): Section['rows'] => [
    [t('record.when'), date(e.at)],
    // A type that records no on-chain id is "unavailable", never "not recorded".
    ['TXID', e.txid ?? (chain.known ? none : unavailable)],
    // A TXID alone is not a confirmation. Only the deposit has a count today; release and refund have no source yet.
    ...(e.txid ? [[t('record.confirmation'), confirmation] as [string, string]] : []),
  ]
  return [
    {
      title: t('record.summary'),
      rows: [
        [t('record.id'), trade.id],
        [t('record.date'), formatDateTime(trade.createdAt)],
        // The offer revision this trade accepted, as the server recorded it. Shown only when recorded; the page does not check it.
        ...(trade.acceptedEnvelopeId ? [[t('record.offerRevision'), trade.acceptedEnvelopeId] as [string, string]] : []),
        [t('record.side'), t(trade.buyerId === viewerId ? 'trades.role.buyer' : 'trades.role.seller')],
        [t('record.crypto'), `${trade.amount} ${network.matches ? ASSET_SHORT_LABELS[trade.asset] : trade.asset}`],
        [t('record.price'), formatUsdExact(trade.priceUsd)],
        [t('record.total'), formatUsdExact(trade.totalUsd)],
        [t('record.network'), network.label ?? unavailable],
        // Only a frozen rate above zero is a determined fee; anything else is unknown, never zero.
        [t('trade.record.protocolFee'), (escrow && protocolFeeRateLabel(escrow.snapshotProtocolFeeRate, getLocale())) || unavailable],
        [t('record.status'), escrow ? ESCROW_STATE_LABEL[escrow.status] : t(`labels.tradeStatus.${trade.status.toLowerCase() as Lowercase<Trade['status']>}`)],
      ],
    },
    { title: t('record.payment'), rows: [[t('record.total'), formatUsdExact(trade.totalUsd)]], note: t('record.paymentNote') },
    { title: t('record.deposit'), rows: eventRows(chain.deposit, seen ? t('record.confirmationCount', { count: String(seen.count), required: String(seen.required), time: formatDateTime(seen.checkedAt) }) : unavailable), event: chain.deposit },
    ...(dispute
      ? [
          // `ruling` is overwritten on every appeal: it is the decision only once the dispute is resolved.
          { title: t('record.decision'), rows: [[t('record.status'), t(rulingKey(dispute) ?? 'record.pending')]] as Section['rows'] },
          { title: t('record.execution'), rows: [[t('record.status'), chain.outcome.txid ? t('record.recorded') : chain.known ? t('record.notExecuted') : unavailable]] as Section['rows'] },
        ]
      : []),
    {
      title: t(chain.outcomeKind ? (`record.${chain.outcomeKind}` as const) : 'record.outcome'),
      rows: eventRows(chain.outcome),
      event: chain.outcome,
    },
  ]
}

export function TradeRecord() {
  const { id = '' } = useParams()
  const { user, loading: authLoading } = useAuth()
  const [data, setData] = useState<{ trade: Trade; escrow: Escrow | null; deposits: EscrowDepositsRead | null } | null>(null)
  const [failed, setFailed] = useState(false)

  // A failed escrow read fails the whole record: showing "not recorded" for it would be a false statement.
  const load = useCallback(() => {
    setFailed(false)
    setData(null)
    sailsClient.openp2p
      .getTrade(id)
      .then(async (trade) => {
        const escrow = trade.escrowId ? await sailsClient.settlement.get(trade.escrowId) : null
        // The deposit read only adds a count: if it fails, the record still stands and the count is "unavailable".
        const deposits = escrow && depositsReadShown(escrow) ? await sailsClient.settlement.getDeposits(escrow.id).catch(() => null) : null
        setData({ trade, escrow, deposits })
      })
      .catch(() => setFailed(true))
  }, [id])

  useEffect(() => { if (user) load() }, [user, load])

  const back = <Link to={`/trade/${id}`} className="inline-flex min-h-11 items-center gap-1.5 text-sm text-brand-text-secondary underline"><ArrowLeft aria-hidden="true" className="size-icon-sm" />{t('record.back')}</Link>

  if (!authLoading && !user) return <Page><StateBlock kind="signedOut" title={t('trades.connectTitle')} /></Page>
  if (failed) return <Page>{back}<StateBlock kind="error" title={t('record.loadFailed')} action={<Button variant="outline" onClick={load}>{t('trades.retry')}</Button>} /></Page>
  if (!data || !user) return <Page>{back}<StateBlock kind="loading" title={t('record.title')} /></Page>

  const all = sections(data.trade, data.escrow, data.deposits, user.id)
  const receipt = () =>
    download(
      `sails-${data.trade.id}.txt`,
      all.map((s) => [s.title, ...s.rows.map(([l, v]) => `${l}: ${v}`), ...(s.event?.url ? [s.event.url] : []), ...(s.note ? [s.note] : [])].join('\n')).join('\n\n'),
      'text/plain;charset=utf-8',
    )

  return (
    <Page>
      {back}
      <PageHeader title={t('record.title')} />
      <div className="grid grid-cols-1 gap-4">
        {all.map((s) => (
          <Card key={s.title} className="p-4">
            <h2 className="text-headline">{s.title}</h2>
            <dl className="mt-2 grid grid-cols-[min(8rem,40%)_minmax(0,1fr)] gap-x-4 gap-y-1 sm:grid-cols-[12rem_minmax(0,1fr)]">
              {s.rows.map(([label, value]) => (
                <div key={label} className="contents">
                  <dt className="text-body-sm text-brand-text-secondary">{label}</dt>
                  <dd className="text-body-sm [overflow-wrap:anywhere]">
                    {label === t('record.crypto') ? <span className="inline-flex max-w-full items-center gap-2"><AssetIcon asset={data.trade.asset} size="sm" network={tradeNetwork(data.trade).matches} /><span className="min-w-0">{value}</span></span> : value}
                  </dd>
                </div>
              ))}
            </dl>
            {s.event?.txid && (
              <div className="mt-2 flex flex-wrap items-center gap-3">
                <CopyButton value={s.event.txid} label={t('record.copyTxid')} ariaLabel={`${t('record.copyTxid')}: ${s.title}`} className="min-h-9 touch:min-h-11 px-3" />
                {s.event.url && <a href={s.event.url} target="_blank" rel="noopener noreferrer" className="inline-flex min-h-9 touch:min-h-11 items-center text-body-sm underline">{t('record.explorer')}</a>}
              </div>
            )}
            {s.note && <p className="mt-2 text-body-sm text-brand-text-secondary">{s.note}</p>}
          </Card>
        ))}
      </div>
      {data.trade.status === 'COMPLETED' && <Button onClick={receipt} className="mt-4 touch:min-h-11">{t('record.receipt')}</Button>}
    </Page>
  )
}

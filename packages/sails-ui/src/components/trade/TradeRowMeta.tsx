/** Second line of a trade row (#746): ID and network. The list payload has no fee: the page says so once (`TradeListFeeNote`), never as zero. */
import type { Trade } from '@satsails/p2p-trading-sdk'
import { tradeNetwork } from '../../lib/assetCatalog'
import { t } from '../../i18n'

export function TradeRowMeta({ trade }: { trade: Trade }) {
  return (
    <span className="text-xs text-brand-text-muted [overflow-wrap:anywhere] lg:col-span-full">
      <span className="font-mono">#{trade.id.slice(0, 8)}</span> · {t('record.network')}: {tradeNetwork(trade).label ?? t('record.unavailable')}
    </span>
  )
}

/** Said once under the list instead of on every row. */
export function TradeListFeeNote() {
  return <p className="mt-3 text-caption text-brand-text-muted">{t('record.listFee')}</p>
}

/** Second line of a trade row (#746): ID, network and fee. The list payload has no fee, so it is unknown, never zero. */
import type { Trade } from '@satsails/p2p-trading-sdk'
import { tradeNetwork } from '../../lib/assetCatalog'
import { t } from '../../i18n'

export function TradeRowMeta({ trade }: { trade: Trade }) {
  return (
    <span className="text-xs text-brand-text-muted [overflow-wrap:anywhere] lg:col-span-full">
      <span className="font-mono">#{trade.id.slice(0, 8)}</span> · {t('record.network')}: {tradeNetwork(trade).label ?? t('record.unavailable')} · {t('record.listFee')}
    </span>
  )
}

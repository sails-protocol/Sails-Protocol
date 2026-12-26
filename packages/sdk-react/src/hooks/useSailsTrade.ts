import { useQuery, type UseQueryResult } from '@tanstack/react-query'
import type { Trade } from '@satsails/p2p-trading-sdk'
import { useSailsClient } from './useSailsClient'

/**
 * Wraps the real `openp2p.getTrade(tradeId)` (GET /v1/openp2p/trades/:id,
 * which requires an authenticated session of the trade's buyer or seller —
 * src/modules/open-p2p/trade.routes.ts). `tradeId` may be undefined (e.g.
 * before a route param resolves) — the query simply stays disabled rather
 * than the caller needing their own guard.
 *
 * It is not read again when the escrow changes (useSailsEscrow() refreshes
 * only its own query), and `offer.paymentDetails` depends on the escrow's
 * status: call `refetch()` when that status changes.
 */
export function useSailsTrade(tradeId: string | undefined): UseQueryResult<Trade> {
  const client = useSailsClient()

  return useQuery({
    queryKey: ['sails', 'trade', tradeId],
    queryFn: () => client.trades.getTrade(tradeId as string),
    enabled: Boolean(tradeId),
  })
}

/**
 * The Market's filters and search as the person left them, so coming back from an offer does not start over. Kept in
 * memory only: a reload starts clean, and "Salvar filtros" (localStorage) stays the choice that lasts longer.
 */
import type { AssetType, FiatCurrency, MarketplaceFilters, TradeSide } from '../types'

export interface MarketView {
  asset: AssetType | 'Todos'
  currency: FiatCurrency | 'Todas'
  side: TradeSide | 'Todos'
  search: string
  filters: MarketplaceFilters
}

let last: MarketView | null = null

export const lastMarketView = (): MarketView | null => last
export function rememberMarketView(view: MarketView | null): void {
  last = view
}

/**
 * NAVIGATION-FILTER-1 §4.5 — extracted from `Marketplace.tsx`'s own
 * inline `activeFilterCount` (used for the toolbar "Filtros" button's
 * badge) so `FilterPanel.tsx`'s new in-drawer active-filter summary
 * counts the exact same thing, not a second, driftable definition.
 */
import type { MarketplaceFilters } from '../types'
import { PAYMENT_METHODS_FILTERABLE } from '../data/mock'

export function countActiveFilters(filters: MarketplaceFilters): number {
  return [
    filters.negotiableOnly,
    filters.previouslyTradedOnly,
    filters.amount !== '',
    filters.paymentMethods.length > 0,
    filters.country !== 'Todos',
  ].filter(Boolean).length
}

/** "Salvar filtros" from an earlier visit. A method the filter no longer offers is dropped, or it would hide offers unseen. */
export function parseSavedFilters(stored: string): MarketplaceFilters {
  const filters = JSON.parse(stored) as MarketplaceFilters
  return { ...filters, paymentMethods: filters.paymentMethods.filter((m) => (PAYMENT_METHODS_FILTERABLE as readonly string[]).includes(m)) }
}

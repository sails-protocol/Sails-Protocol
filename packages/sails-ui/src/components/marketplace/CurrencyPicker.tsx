/**
 * Fiat currency filter — BRL/USD/EUR/etc. The real backend only models
 * one local-fiat price (Offer.priceBrl, prisma/schema.prisma) — this is
 * a presentation-layer generalization, honestly flagged in types.ts's
 * own comment on FiatCurrency, not a claim the backend already supports
 * arbitrary fiat pricing.
 */
import { useMemo } from 'react'
import type { FiatCurrency } from '../../types'
import { FIAT_CURRENCIES, currencyLabel, isTradableCurrency } from '../../lib/currency'
import { Badge } from '../ui/badge'
import { t } from '../../i18n'
import { Combobox, type ComboboxOption } from '../ui/combobox'

interface Props {
  value: FiatCurrency | 'Todas'
  onChange: (currency: FiatCurrency | 'Todas') => void
  /** Publishing needs one currency: no "Todas as moedas" option. */
  hideAllOption?: boolean
}

// Combobox primitive (2026-11-20): same options and single choice; search by code or name is new.
export function CurrencyPicker({ value, onChange, hideAllOption }: Props) {
  const options = useMemo<ComboboxOption<FiatCurrency | 'Todas'>[]>(() => [
    ...(hideAllOption ? [] : [{ value: 'Todas' as const, label: t('market.currency.allOption') }]),
    // Search matches the pt-BR name too, so a name typed in either language finds the currency.
    // Only currencies the backend prices can be picked (CP093 D1, today USD); the rest stay visible as "Em breve".
    // Tradable first, then the rest in their usual order.
    ...[...FIAT_CURRENCIES].sort((a, b) => Number(isTradableCurrency(b.code)) - Number(isTradableCurrency(a.code))).map((c) => isTradableCurrency(c.code)
      ? { value: c.code, label: c.code, keywords: [currencyLabel(c.code), c.label], detail: currencyLabel(c.code) }
      : {
        value: c.code, label: c.code, keywords: [currencyLabel(c.code), c.label], disabled: true,
        detail: <span className="flex items-center gap-1.5">{currencyLabel(c.code)}<Badge variant="outline" className="border-transparent bg-brand-tonal font-medium text-brand-text-secondary">{t('common.soon')}</Badge></span>,
      }),
  ], [hideAllOption])
  const valueText = value === 'Todas' ? t('market.currency.allShort') : value

  return (
    <Combobox
      label={t('market.field.currency')}
      valueText={valueText}
      options={options}
      selected={[value]}
      onSelect={onChange}
      triggerClassName="min-w-[110px]"
      trigger={<span className="font-medium">{valueText}</span>}
      searchPlaceholder={t('market.currency.search')}
      emptyText={() => t('market.currency.empty')}
      contentClassName="w-72"
      footer={() => <p className="px-3 py-2 text-caption text-brand-text-secondary">{t('market.currency.usdOnlyNote')}</p>}
    />
  )
}

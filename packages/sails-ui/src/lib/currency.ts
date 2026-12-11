import { getLocale } from './locale'
import { currencyDisplay } from './format'
import type { FiatCurrency } from '../types'

// `locale` is the currency's home convention, kept as data. Display follows the interface language for
// every currency (lib/format.ts), so a row never mixes "," and "." decimals. `label` is the pt-BR name;
// other languages read the name from Intl (currencyLabel).
export const FIAT_CURRENCIES: { code: FiatCurrency; label: string; locale: string }[] = [
  { code: 'BRL', label: 'Real Brasileiro', locale: 'pt-BR' },
  { code: 'USD', label: 'Dólar Americano', locale: 'en-US' },
  { code: 'EUR', label: 'Euro', locale: 'de-DE' },
  { code: 'GBP', label: 'Libra Esterlina', locale: 'en-GB' },
  { code: 'ARS', label: 'Peso Argentino', locale: 'es-AR' },
  { code: 'MXN', label: 'Peso Mexicano', locale: 'es-MX' },
  { code: 'NGN', label: 'Naira Nigeriana', locale: 'en-NG' },
  { code: 'INR', label: 'Rupia Indiana', locale: 'en-IN' },
  // Added 2026-07-29 to match Airtm/El Dorado's own covered countries —
  // see types.ts's own comment on FiatCurrency for the per-country
  // sourcing.
  { code: 'VES', label: 'Bolívar Venezuelano', locale: 'es-VE' },
  { code: 'COP', label: 'Peso Colombiano', locale: 'es-CO' },
  { code: 'PEN', label: 'Sol Peruano', locale: 'es-PE' },
  { code: 'BOB', label: 'Boliviano', locale: 'es-BO' },
  { code: 'EGP', label: 'Libra Egípcia', locale: 'ar-EG' },
  { code: 'PYG', label: 'Guarani Paraguaio', locale: 'es-PY' },
]

// Quick amounts for the Market amount filter, which compares in USD (the only real price unit). Other currencies
// have none: they are not tradable yet (CP093 D1), so the UI shows no amounts in them.
export const AMOUNT_PRESETS: Partial<Record<FiatCurrency, number[]>> = {
  USD: [10, 50, 100, 150, 500],
}

/**
 * Currencies the UI lets people publish and filter by: only those the backend demonstrably prices (CTO 31 CP093 D1;
 * today USD, publicationPrice.ts / CTO 118). Every other listed currency is shown as "Em breve". A currency joins this
 * set only when the backend supports it (multi-fiat registry, MF-01/V3), never ahead of it.
 */
export const TRADABLE_CURRENCIES: ReadonlySet<FiatCurrency> = new Set<FiatCurrency>(['USD'])
export const isTradableCurrency = (c: FiatCurrency): boolean => TRADABLE_CURRENCIES.has(c)

export function formatByCurrency(value: number, currency: FiatCurrency): string {
  const meta = FIAT_CURRENCIES.find((c) => c.code === currency) ?? FIAT_CURRENCIES[0]
  return value.toLocaleString(getLocale(), { style: 'currency', currency: meta.code, currencyDisplay: currencyDisplay(meta.code) })
}

/** Unit price: never rounds away sub-cent digits (a 1.002 offer showed as "$1.00" while 100 units totalled $100.20). */
export function formatPrice(value: number, currency: FiatCurrency): string {
  const meta = FIAT_CURRENCIES.find((c) => c.code === currency) ?? FIAT_CURRENCIES[0]
  return value.toLocaleString(getLocale(), { style: 'currency', currency: meta.code, currencyDisplay: currencyDisplay(meta.code), maximumFractionDigits: 8 })
}

/** Currency name in the interface language: the pt-BR label as written here, Intl.DisplayNames elsewhere. */
export function currencyLabel(code: FiatCurrency): string {
  const meta = FIAT_CURRENCIES.find((c) => c.code === code)
  const locale = getLocale()
  if (locale === 'pt-BR' && meta) return meta.label
  try {
    return new Intl.DisplayNames(locale, { type: 'currency' }).of(code) ?? meta?.label ?? code
  } catch {
    return meta?.label ?? code
  }
}

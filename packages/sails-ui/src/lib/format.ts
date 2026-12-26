/**
 * One number/money/date policy (DESIGN_SYSTEM.md 7.1, provisório — ratificação pendente):
 * every number follows the interface language (lib/locale.ts), whatever the currency, so BRL, USD and
 * crypto amounts in the same row read the same way. USD stays the price unit in every language
 * (pt-BR "US$ 97.800,00", en "$97,800.00", es/fr as Intl writes them, de "97.800,00 USD").
 * Dates show the year only when it is not the current year.
 */
import { getLocale } from './locale'

const LOCALE = () => getLocale()

const numberFormats = new Map<string, Intl.NumberFormat>()
/** Same text as `value.toLocaleString(locale, options)`, which builds a formatter on every call: too slow for long lists. */
export function formatNumber(value: number, options: Intl.NumberFormatOptions): string {
  const key = LOCALE() + JSON.stringify(options)
  let format = numberFormats.get(key)
  if (!format) numberFormats.set(key, (format = new Intl.NumberFormat(LOCALE(), options)))
  return format.format(value)
}

/** German Intl writes a bare "$" for USD; the code says which dollar (Architect 2026-11-21, item 38). */
export function currencyDisplay(code: string): 'code' | 'symbol' {
  return code === 'USD' && getLocale() === 'de' ? 'code' : 'symbol'
}

export function formatBrl(value: number): string {
  return formatNumber(value, { style: 'currency', currency: 'BRL' })
}

/** US$ 1.234,56 */
export function formatUsd(value: number): string {
  return formatNumber(value, { style: 'currency', currency: 'USD', currencyDisplay: currencyDisplay('USD') })
}

/** Crypto amount: trailing zeros trimmed, at most `decimals` places (0,0015). */
export function formatAmount(value: number, decimals = 8): string {
  return formatNumber(value, { maximumFractionDigits: decimals })
}

const dateFormats = new Map<string, Intl.DateTimeFormat>()
/**
 * Same text as `date.toLocaleString(locale, options)`, which builds a formatter on every call: too slow for a long chat.
 * The local time is worked out from the date itself and written as UTC, so a kept formatter never holds an old time zone.
 * Not for options that print the zone name.
 */
function formatDate(date: Date, options: Intl.DateTimeFormatOptions): string {
  if (Number.isNaN(date.getTime())) return String(date) // "Invalid Date", as toLocaleString; format() would throw
  const key = LOCALE() + JSON.stringify(options)
  let format = dateFormats.get(key)
  if (!format) dateFormats.set(key, (format = new Intl.DateTimeFormat(LOCALE(), { ...options, timeZone: 'UTC' })))
  return format.format(date.getTime() - date.getTimezoneOffset() * 60_000)
}

/** 20/11 14:32 this year, 03/09/2025 14:32 otherwise. */
export function formatDateTime(iso: string, now: Date = new Date()): string {
  const d = new Date(iso)
  const year = d.getFullYear() === now.getFullYear() ? undefined : 'numeric'
  return formatDate(d, { day: '2-digit', month: '2-digit', year, hour: '2-digit', minute: '2-digit' })
}

export function formatTime(iso: string): string {
  return formatDate(new Date(iso), { hour: '2-digit', minute: '2-digit' })
}

/** Chat: only the time today, day and time otherwise, so an old message never reads as a recent one. */
export function formatMessageTime(iso: string, now: Date = new Date()): string {
  return new Date(iso).toDateString() === now.toDateString() ? formatTime(iso) : formatDateTime(iso, now)
}

/** Exact USD decimal string from the record (e.g. "1.002" -> US$ 1,002), never rounded to cents. Same style as formatPrice. */
export function formatUsdExact(decimal: string): string {
  const n = Number(decimal)
  if (!Number.isFinite(n)) return getLocale() === 'pt-BR' ? `US$ ${decimal}` : `${decimal} USD`
  return formatNumber(n, { style: 'currency', currency: 'USD', currencyDisplay: currencyDisplay('USD'), minimumFractionDigits: 2, maximumFractionDigits: 12 })
}

/** Month and year (pt-BR "nov. de 2026", en "Nov 2026") for "Membro desde"; empty for an unparseable date (never a guess). */
export function formatMonthYear(iso: string): string {
  const d = new Date(iso)
  return Number.isNaN(d.getTime()) ? '' : new Intl.DateTimeFormat(LOCALE(), { month: 'short', year: 'numeric' }).format(d)
}

/** Compact USD for chart axes (pt-BR "US$ 12 mil", en "$12K"). */
export function formatUsdCompact(value: number): string {
  return formatNumber(value, { style: 'currency', currency: 'USD', currencyDisplay: currencyDisplay('USD'), notation: 'compact', maximumFractionDigits: 1 })
}

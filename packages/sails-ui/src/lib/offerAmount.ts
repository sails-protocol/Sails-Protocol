/**
 * An offer's limits are never read in a guessed unit. BTC-family assets are typed in an explicit
 * unit (the asset's own unit or sats); the value sent to the node is always the asset's own decimal string, exact (no floating point).
 * A comma or a dot may be the decimal mark, never both (ambiguous: refused). No arbitrary cap: the person confirms value
 * and unit on the review screen instead.
 */
import type { AssetType } from '../types'

export type AmountUnit = 'ASSET' | 'SATS'

// BTC, LN_BTC, LIQUID_BTC, RSK_BTC: matched by name so no asset list lives outside the catalog (assetCatalog guard).
const BTC_FAMILY = { includes: (asset: string): boolean => /(^|_)BTC$/.test(asset) }

/** Units the person may pick for this asset; a single entry means the asset's own unit (no choice to make). */
export const unitsFor = (asset: AssetType | string): AmountUnit[] => (BTC_FAMILY.includes(asset) ? ['ASSET', 'SATS'] : ['ASSET'])

/** "1,5" and "1.5" -> "1.5"; refuses empty, signs, exponents, thousands marks and a mix of "," and ".". */
export function canonicalDecimal(input: string): string | null {
  const s = input.trim()
  if (s.includes(',') && s.includes('.')) return null
  const dot = s.replace(',', '.')
  return /^\d{1,16}(\.\d{1,8})?$/.test(dot) ? dot : null
}

const trimZeros = (frac: string) => frac.replace(/0+$/, '')

/** The asset-unit decimal string for what was typed, or null when it is not a valid positive amount in that unit. */
export function toAssetAmount(input: string, unit: AmountUnit): string | null {
  const dec = canonicalDecimal(input)
  if (dec === null || !/[1-9]/.test(dec)) return null
  if (unit === 'ASSET') return dec
  if (dec.includes('.')) return null // sats are whole numbers: "0.5 sats" is a mistake, not a value
  const sats = BigInt(dec)
  const whole = sats / 100000000n
  const frac = trimZeros((sats % 100000000n).toString().padStart(8, '0'))
  return frac ? `${whole}.${frac}` : `${whole}`
}

/** Both limits valid and max >= min, compared exactly (the node requires each positive and does not compare them, so min = max is accepted). Returns the strings to publish, or null. */
export function offerLimits(min: string, max: string, unit: AmountUnit): { min: string; max: string } | null {
  const a = toAssetAmount(min, unit)
  const b = toAssetAmount(max, unit)
  if (a === null || b === null) return null
  const scale = (x: string) => { const [w, f = ''] = x.split('.'); return BigInt(w + f.padEnd(8, '0')) }
  return scale(b) >= scale(a) ? { min: a, max: b } : null
}

/** True when both typed values are valid but the maximum is below the minimum (its own message, not a generic one). */
export function maxBelowMin(min: string, max: string, unit: AmountUnit): boolean {
  const a = toAssetAmount(min, unit)
  const b = toAssetAmount(max, unit)
  if (a === null || b === null) return false
  return offerLimits(min, max, unit) === null
}

/** What was typed, with its unit, in the viewer's number format: "50 sats", "0,001 BTC". Shown for BOTH values. */
export function amountText(typed: string, unitLabel: string, locale: string): string {
  const dec = canonicalDecimal(typed)
  if (dec === null) return ''
  const [w, fr = ''] = dec.split('.')
  const mark = (0.1).toLocaleString(locale).charAt(1)
  return `${BigInt(w).toLocaleString(locale)}${fr ? mark + fr : ''} ${unitLabel}`
}

/**
 * Display rule (wired into the offer cards, tables, my offers and the offer detail): a BTC-family amount below 0.0001 BTC (10 000 sats)
 * is shown in sats ("50 sats"), otherwise in the asset unit ("0,001 BTC"). Display only: the stored decimal string never changes.
 * Other assets, malformed values and zero are returned in their own unit untouched.
 */
export const SATS_DISPLAY_BELOW = 10000n

export function displayAmount(stored: string, asset: AssetType | string, ticker: string, locale: string): { text: string; unit: AmountUnit } {
  const dec = canonicalDecimal(stored)
  if (dec === null || !BTC_FAMILY.includes(asset)) return { text: dec === null ? stored : amountText(dec, ticker, locale), unit: 'ASSET' }
  const [w, f = ''] = dec.split('.')
  const sats = BigInt(w + f.padEnd(8, '0'))
  if (sats > 0n && sats < SATS_DISPLAY_BELOW) return { text: amountText(sats.toString(), 'sats', locale), unit: 'SATS' }
  return { text: amountText(dec, ticker, locale), unit: 'ASSET' }
}

/** Offers carry amounts as numbers; 5e-7 must not reach the decimal parser as "5e-7". */
const numToDecimal = (n: number): string => (Number.isFinite(n) ? n.toFixed(8).replace(/\.?0+$/, '') || '0' : String(n))

/** Offer limits for lists and detail: "50 – 100 sats" for small BTC, else the usual "0,001 – 0,002 BTC". `exact` is the BTC equivalent when shown in sats. */
export function limitsDisplay(min: number, max: number, asset: AssetType | string, ticker: string, locale: string): { text: string; exact: string | null } {
  const lo = numToDecimal(min)
  const hi = numToDecimal(max)
  const inSats = displayAmount(hi, asset, ticker, locale).unit === 'SATS'
  const nf = (n: string) => new Intl.NumberFormat(locale, { maximumFractionDigits: inSats ? 0 : 8 }).format(Number(inSats ? scaledSats(n) : n))
  return {
    text: `${nf(lo)} – ${nf(hi)} ${inSats ? 'sats' : ticker}`,
    exact: inSats ? `${amountText(lo, ticker, locale).replace(` ${ticker}`, '')} – ${amountText(hi, ticker, locale)}` : null,
  }
}

const scaledSats = (dec: string): string => { const [w, f = ''] = dec.split('.'); return BigInt(w + f.padEnd(8, '0')).toString() }

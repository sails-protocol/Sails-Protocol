import type { MessageKey } from '../i18n'
import type { AmountUnit } from './offerAmount'
import { formatAmount } from './format'

/**
 * Where the node's technical minimum plugs in: the UI holds NO minimum number of its own. When the node
 * exposes one, the screens read it and call this with the amount in sats; until then the state is 'unknown' and nothing
 * changes. Pure, so the "below the minimum" state is tested before any text exists for it (the warning text is still to be written).
 */
export type MinimumState = { kind: 'unknown' } | { kind: 'ok' } | { kind: 'below'; minSats: bigint }

export function minimumState(amountSats: bigint | null, nodeMinSats: bigint | null | undefined): MinimumState {
  if (nodeMinSats === null || nodeMinSats === undefined || nodeMinSats <= 0n || amountSats === null) return { kind: 'unknown' }
  return amountSats < nodeMinSats ? { kind: 'below', minSats: nodeMinSats } : { kind: 'ok' }
}

/** GET /v1/settlement/gen2/minimum-amount (contrato c). `minAmount` is a decimal BTC string; stale/no estimate => no number to compare with. */
export interface NodeMinimum { state: string; minAmount: string | null; validUntil?: string | null }

/** The node's minimum in sats, only while the node says it is valid; otherwise null (the screen then says nothing, never guesses). */
export function nodeMinimumSats(m: NodeMinimum | null | undefined, nowMs: number): bigint | null {
  if (!m || m.state !== 'ok' || !m.minAmount || !/^\d{1,16}(\.\d{1,8})?$/.test(m.minAmount)) return null
  if (m.validUntil && new Date(m.validUntil).getTime() <= nowMs) return null
  const [w, f = ''] = m.minAmount.split('.')
  return BigInt(w + f.padEnd(8, '0'))
}

/**
 * What the publish form may say about the node's minimum, from the node's own answer only (never computed here).
 * 'ok' with a value shows it only while the node still uses that reading (`validUntil` in the future); an expired or
 * undated reading, any other answer, or none, says it could not be checked now: never a guessed or stale figure.
 */
/**
 * The node's minimum (decimal BTC string) written in the unit of the amount field, in the interface's number format:
 * in sats "16.240 sats (0,0001624 BTC)", otherwise "0,0001624 BTC". Display only; the figure is the node's, never computed here.
 */
export function minimumText(minBtc: string, unit: AmountUnit): string {
  const [w, f = ''] = minBtc.split('.')
  const sats = BigInt(w + f.padEnd(8, '0').slice(0, 8))
  const btc = `${formatAmount(Number(minBtc), 8)} BTC`
  return unit === 'SATS' ? `${formatAmount(Number(sats), 0)} sats (${btc})` : btc
}

export function offerMinimumLine(res: { state?: string; minAmount?: string | null; validUntil?: string | null } | null | undefined, now: number = Date.now()): { key: MessageKey; vars?: { min: string } } {
  const until = res?.validUntil ? Date.parse(res.validUntil) : NaN
  if (res && res.state === 'ok' && typeof res.minAmount === 'string' && res.minAmount !== '' && Number.isFinite(until) && until > now) return { key: 'publish.minimumNow', vars: { min: res.minAmount } }
  return { key: 'publish.minimumUnavailable' }
}

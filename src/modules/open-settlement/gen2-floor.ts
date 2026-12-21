/**
 * Gen-2 amount floor: the smallest BTC escrow whose every spend path (cooperative, and each party with the operator
 * quorum) can still pay its miner fee within the pilot caps at the current fee estimate raised by a documented margin.
 *
 * The node computes it, never the client. It is checked where a Gen-2 agreement is entered: publishing a BTC offer,
 * creating the Gen-2 escrow, and issuing the deposit address. It is never checked on an escrow already funded: binding
 * a deposit, and every spend, keep only their own rules. The floor reduces the risk that the fee outgrows the 5% cap
 * later; it does not guarantee that a future fee fits.
 *
 * One fee reading serves every check and the public minimum: read again after the refresh window; if that read fails,
 * the last reading is used until the maximum age; after that it is refused as stale, never used.
 */
import { gen2MinimumAmountSats, Gen2FeeRefusal, GEN2_MAX_FEE_RATE_SAT_PER_VB, GEN2_MAX_FEE_PROPORTION_BPS } from './gen2-btc'
import { fetchFeeRateSatsPerVByte } from './multisig.provider'
import { gen2CreationOpen, GEN2_FEE_ESTIMATE_MAX_AGE_MS, GEN2_FEE_ESTIMATE_REFRESH_MS, GEN2_MINIMUM_FEE_MARGIN_BPS } from './gen2-gate'
import { AppError } from '../../common/errors'

export type Gen2FeeEstimateState = 'ok' | 'no-estimate' | 'stale-estimate'
type Reading = { rate: number; fetchedAt: number }

let last: Reading | null = null
// One read in flight: concurrent checks at the refresh boundary share it instead of each calling the explorer.
let inflight: Promise<number> | null = null

/** Test seam: forget the cached reading. */
export function resetGen2FeeEstimateCache(): void {
  last = null
  inflight = null
}

/**
 * The fee rate every floor check uses. A reading younger than the refresh window is reused; an older one is read
 * again. When that read fails, a reading no older than the maximum age still serves; beyond it, 'stale-estimate';
 * with no reading ever, 'no-estimate'.
 */
export async function gen2FeeEstimate(now: number = Date.now()): Promise<{ state: 'ok'; rate: number; fetchedAt: number } | { state: Exclude<Gen2FeeEstimateState, 'ok'>; fetchedAt: number | null }> {
  if (last && now - last.fetchedAt < GEN2_FEE_ESTIMATE_REFRESH_MS) return { state: 'ok', ...last }
  try {
    const read = inflight ?? (inflight = fetchFeeRateSatsPerVByte().finally(() => { inflight = null }))
    last = { rate: await read, fetchedAt: now }
    return { state: 'ok', ...last }
  } catch {
    if (last && now - last.fetchedAt <= GEN2_FEE_ESTIMATE_MAX_AGE_MS) return { state: 'ok', ...last }
    return last ? { state: 'stale-estimate', fetchedAt: last.fetchedAt } : { state: 'no-estimate', fetchedAt: null }
  }
}

const sats = (n: bigint): string => {
  const s = n.toString().padStart(9, '0')
  return `${s.slice(0, -8)}.${s.slice(-8)}`
}

/** The public minimum: never throws for the fee reading, it reports its state instead. */
export async function gen2MinimumAmount(now: number = Date.now()) {
  const marginBps = GEN2_MINIMUM_FEE_MARGIN_BPS
  const estimate = await gen2FeeEstimate(now)
  // fetchedAt: when this node last read the explorer successfully ("consulted at"). It bounds the age of the data on this
  // node; it does not prove when the explorer computed its estimate (the estimate carries no time of its own). Serving
  // from the cache, or a failed refresh, never renews it. validUntil: fetchedAt + the maximum age, the last moment the
  // node still uses the reading. The node checks again on every issuance: the client never recalculates.
  const at = estimate.fetchedAt
  const base = { asset: 'BTC' as const, serverTime: new Date(now).toISOString(), fetchedAt: at === null ? null : new Date(at).toISOString(), validUntil: at === null ? null : new Date(at + GEN2_FEE_ESTIMATE_MAX_AGE_MS).toISOString() }
  const caps = { maxFeeRateSatPerVb: GEN2_MAX_FEE_RATE_SAT_PER_VB, maxFeeProportionBps: GEN2_MAX_FEE_PROPORTION_BPS, marginBps }
  if (estimate.state !== 'ok') return { ...base, state: estimate.state, minAmount: null, chain: caps }
  try {
    const floor = gen2MinimumAmountSats(estimate.rate, marginBps)
    return {
      ...base, state: 'ok' as const, minAmount: sats(floor.minAmountSats),
      chain: { ...caps, feeRateSatPerVb: estimate.rate, minAmountSats: floor.minAmountSats.toString(), worstPath: floor.worstPath },
    }
  } catch (e) {
    if (e instanceof Gen2FeeRefusal && e.code === 'GEN2_FEE_RATE_ABOVE_CAP') return { ...base, state: 'fee-rate-above-cap' as const, minAmount: null, chain: { ...caps, feeRateSatPerVb: estimate.rate } }
    throw e
  }
}

const ESTIMATE_CODE = { 'no-estimate': 'GEN2_FEE_ESTIMATE_UNAVAILABLE', 'stale-estimate': 'GEN2_FEE_ESTIMATE_STALE' } as const

/**
 * Refuses an amount below the floor now. `belowCode` names the refusal for the caller (OFFER_BELOW_MINIMUM when
 * publishing, GEN2_FEE_TOO_HIGH_FOR_AMOUNT for an escrow). No usable reading refuses with 503 and its own code.
 */
export async function assertGen2AmountViable(amountSats: number, belowCode: 'OFFER_BELOW_MINIMUM' | 'GEN2_FEE_TOO_HIGH_FOR_AMOUNT', now: number = Date.now()): Promise<void> {
  const min = await gen2MinimumAmount(now)
  if (min.state === 'no-estimate' || min.state === 'stale-estimate') {
    throw new AppError(`No usable network fee estimate now (${min.state}): the minimum amount cannot be checked. Try again later.`, 503, ESTIMATE_CODE[min.state], [{ ...min }])
  }
  if (min.state === 'fee-rate-above-cap') {
    throw new AppError(`The network fee rate ${min.chain.feeRateSatPerVb} sat/vB is above the cap of ${GEN2_MAX_FEE_RATE_SAT_PER_VB} sat/vB: no amount can be accepted now.`, 409, 'GEN2_FEE_RATE_ABOVE_CAP', [{ ...min }])
  }
  if (BigInt(amountSats) < BigInt((min.chain as { minAmountSats: string }).minAmountSats)) {
    throw new AppError(`The amount is below the current minimum of ${min.minAmount} BTC: at the current network fee its escrow could not pay every spend within the fee limit.`, 409, belowCode, [{ ...min, amountSats: String(amountSats) }])
  }
}

/** The floor applies to on-chain BTC while the Gen-2 rail is open for new escrows. */
export function gen2FloorApplies(asset: string): boolean {
  return asset === 'BTC' && gen2CreationOpen()
}

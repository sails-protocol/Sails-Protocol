// The amounts an Offer may carry. Every writer of an Offer's or an envelope's minAmount/maxAmount calls in here.
import { Prisma } from '@prisma/client'
import { AppError } from '../../common/errors'
import { GEN2_RAIL, gen2CreationOpen } from '../open-settlement/gen2-gate'

/** An offer's range: minimum at most maximum (equal allowed), compared as exact decimals. */
export function assertOfferRange(minAmount: string | Prisma.Decimal, maxAmount: string | Prisma.Decimal): void {
  if (new Prisma.Decimal(String(minAmount)).gt(new Prisma.Decimal(String(maxAmount)))) {
    throw new AppError(`minAmount ${String(minAmount)} is above maxAmount ${String(maxAmount)}`, 400, 'OFFER_MIN_ABOVE_MAX', [{ minAmount: String(minAmount), maxAmount: String(maxAmount) }])
  }
}

/**
 * The amount floor of each BTC rail that has one, by rail. An offer does not name its rail, so publishing checks the
 * floor of each open rail listed here: today only the Gen-2 rail. A rail never borrows another rail's floor; when an
 * offer can name its rail, check only that rail's entry.
 */
const BTC_RAIL_FLOORS: ReadonlyArray<{ rail: typeof GEN2_RAIL; open: () => boolean; assertViable: (minSats: number) => Promise<void> }> = [
  {
    rail: GEN2_RAIL,
    open: gen2CreationOpen,
    // Loaded only here: the floor carries the Bitcoin code, which the rest of this module never needs.
    assertViable: (minSats) => require('../open-settlement/gen2-floor').assertGen2AmountViable(minSats, 'OFFER_BELOW_MINIMUM'), // eslint-disable-line @typescript-eslint/no-var-requires
  },
]

/**
 * Every writer of an Offer's amounts runs this: the range, and for on-chain BTC the floor of each open rail above, at
 * the current fee estimate, in exact sats. Other assets are not affected.
 */
export async function assertOfferAmounts(asset: string, minAmount: string, maxAmount: string): Promise<void> {
  assertOfferRange(minAmount, maxAmount)
  if (asset !== 'BTC') return
  const open = BTC_RAIL_FLOORS.filter((f) => f.open())
  if (open.length === 0) return
  const { btcDecimalToSats } = require('../open-settlement/btc-amount') // eslint-disable-line @typescript-eslint/no-var-requires
  for (const f of open) await f.assertViable(btcDecimalToSats(minAmount))
}

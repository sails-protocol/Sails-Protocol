/**
 * The last public list read from the node, kept in memory for a minute. A filter that only narrows it, or coming back
 * to the Market, shows these offers at once while the node is read again, instead of an empty loading list.
 */
import type { AssetType, Offer, TradeSide } from '../types'

type Asset = AssetType | 'Todos'
type Side = TradeSide | 'Todos'

export const HELD_OFFERS_MS = 60_000

let held: { asset: Asset; side: Side; offers: Offer[]; at: number } | null = null

const inside = (o: Offer, asset: Asset, side: Side) => (asset === 'Todos' || o.asset === asset) && (side === 'Todos' || o.side === side)

/** The held list when it is recent and was read for this asset and side, or for more than them; otherwise null. */
export function heldOffers(asset: Asset, side: Side, now = Date.now()): Offer[] | null {
  if (!held || now - held.at > HELD_OFFERS_MS) return null
  return (held.asset === 'Todos' || held.asset === asset) && (held.side === 'Todos' || held.side === side) ? held.offers : null
}

/**
 * Keeps a complete answer from the node and returns the list to show. A narrower answer replaces only its own part of
 * the held list; the rest keeps its age, so nothing is ever shown past the limit without a new read.
 */
export function holdOffers(asset: Asset, side: Side, offers: Offer[], now = Date.now()): Offer[] {
  const wider = heldOffers(asset, side, now)
  if (held && wider && (held.asset !== asset || held.side !== side)) held.offers = [...wider.filter((o) => !inside(o, asset, side)), ...offers]
  else held = { asset, side, offers, at: now }
  return held.offers
}

let own: { userId: string; ids: ReadonlySet<string> } | null = null

/** This person's own offer ids as last read, so an own offer never comes back with a trade action; null until read. */
export function heldOwnOffers(userId: string | undefined): ReadonlySet<string> | null {
  if (!userId) return new Set()
  return own?.userId === userId ? own.ids : null
}

export function holdOwnOffers(userId: string, ids: Iterable<string>): ReadonlySet<string> {
  own = { userId, ids: new Set(ids) }
  return own.ids
}

/** After publishing: the ids read before do not have the new offer, so nothing is known until they are read again. */
export function forgetHeldOwnOffers(): void {
  own = null
}

export function forgetHeldOffers(): void {
  held = null
}

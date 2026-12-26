import { isOwnOffer, offerAction } from '../src/components/marketplace/offerList'
import { HELD_OFFERS_MS, forgetHeldOffers, forgetHeldOwnOffers, heldOffers, heldOwnOffers, holdOffers, holdOwnOffers } from '../src/lib/heldOffers'
import type { Offer } from '../src/types'

const offer = (id: string, asset: string, side: string) => ({ id, asset, side }) as Offer
const all = [offer('a', 'BTC', 'SELL'), offer('b', 'BTC', 'BUY'), offer('c', 'USDT_ERC20', 'SELL')]
const ids = (list: Offer[] | null) => list?.map((o) => o.id).sort()

beforeEach(forgetHeldOffers)

it('gives nothing before the first read', () => {
  expect(heldOffers('Todos', 'Todos')).toBeNull()
})

it('a wide read answers a narrower filter, never the reverse', () => {
  holdOffers('Todos', 'Todos', all, 0)
  expect(heldOffers('BTC', 'SELL', 1)).toBe(heldOffers('Todos', 'Todos', 1))
  holdOffers('Todos', 'SELL', [all[0]], HELD_OFFERS_MS + 1)
  expect(heldOffers('Todos', 'Todos', HELD_OFFERS_MS + 2)).toBeNull()
  expect(heldOffers('BTC', 'SELL', HELD_OFFERS_MS + 2)).toHaveLength(1)
})

it('a narrower read replaces only its part: an offer that left is gone, a new one enters, the others stay', () => {
  holdOffers('Todos', 'Todos', all, 0)
  expect(ids(holdOffers('Todos', 'SELL', [all[2], offer('d', 'BTC', 'SELL')], 10))).toEqual(['b', 'c', 'd'])
})

it('expires, and a narrower read does not renew the offers it did not read', () => {
  holdOffers('Todos', 'Todos', all, 0)
  holdOffers('BTC', 'SELL', [all[0]], HELD_OFFERS_MS - 1)
  expect(heldOffers('Todos', 'Todos', HELD_OFFERS_MS)).not.toBeNull()
  expect(heldOffers('Todos', 'Todos', HELD_OFFERS_MS + 1)).toBeNull()
})

it('own offers are kept for the person who read them, never for another account or for nobody', () => {
  holdOwnOffers('ana', ['a', 'b'])
  expect([...heldOwnOffers('ana')!]).toEqual(['a', 'b'])
  expect(heldOwnOffers('beto')).toBeNull()
  expect(heldOwnOffers(undefined)?.size).toBe(0)
  holdOwnOffers('beto', ['c'])
  expect(heldOwnOffers('ana')).toBeNull()
})

it('an offer just published never comes back with a trade action, even when the own offers cannot be read again', () => {
  holdOwnOffers('ana', ['a'])
  forgetHeldOwnOffers()
  const fresh = { id: 'new', side: 'SELL', userId: 'unknown' } as Offer
  const known = heldOwnOffers('ana')
  expect(known).toBeNull()
  expect(offerAction(fresh, isOwnOffer(fresh, known, 'ana')).variant).toBe('secondary')
})

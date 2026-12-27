import { readFileSync } from 'fs'
import { join } from 'path'
import { compareOffers, isOwnOffer, offerAction, offerAcceptsUsdAmount, offerSideFor, sellerTrust } from '../src/components/marketplace/offerList'
import { DEFAULT_FILTERS } from '../src/types'
import type { Offer, User } from '../src/types'

function user(patch: Partial<User> = {}): User {
  return {
    id: 'unknown', publicKey: '', displayName: null, peerId: null, reputationScore: 0, totalTrades: 0,
    disputeCount: 0, totalVolumeBtc: 0, verified: false, createdAt: '', ...patch,
  }
}

function offer(id: string, patch: Partial<Offer> = {}, u: Partial<User> = {}): Offer {
  return {
    id, userId: 'unknown', user: user(u), asset: 'BTC', side: 'SELL', priceUsd: 100, fiatCurrency: 'USD', priceFiat: 100,
    minAmount: 0.001, maxAmount: 0.01, paymentMethod: 'PIX', status: 'ACTIVE', country: 'BR',
    tradedWithCurrentUser: false, blockedRelationship: false, createdAt: '', ...patch,
  }
}

const ids = (list: Offer[]) => list.map((o) => o.id)

describe('Market default sort', () => {
  it('defaults to reputation', () => {
    expect(DEFAULT_FILTERS.sortBy).toBe('reputation')
  })

  it('orders by reputation desc, then best price for the visitor', () => {
    const list = [
      offer('sell-low-rep', { priceUsd: 90 }, { reputationScore: 10 }),
      offer('sell-high', { priceUsd: 110 }, { reputationScore: 50 }),
      offer('sell-cheap', { priceUsd: 95 }, { reputationScore: 50 }),
      offer('buy-low', { side: 'BUY', priceUsd: 90 }, { reputationScore: 30 }),
      offer('buy-high', { side: 'BUY', priceUsd: 99 }, { reputationScore: 30 }),
    ]
    // Buying from SELL offers: cheapest first. Selling to BUY offers: highest bid first.
    expect(ids([...list].sort(compareOffers('reputation')))).toEqual(['sell-cheap', 'sell-high', 'buy-high', 'buy-low', 'sell-low-rep'])
  })

  it('keeps the price and trades sorts', () => {
    const list = [offer('a', { priceUsd: 3 }, { totalTrades: 1 }), offer('b', { priceUsd: 1 }, { totalTrades: 9 })]
    expect(ids([...list].sort(compareOffers('price')))).toEqual(['b', 'a'])
    expect(ids([...list].sort(compareOffers('trades')))).toEqual(['b', 'a'])
  })
})

describe('Market seller cell', () => {
  // The cell's visible trust text; the icon kinds are checked once below.
  const seller = (o: Offer) => { const t = sellerTrust(o); return { name: t.name, parts: t.items.map((i) => i.text) } }

  it('real list offer: no name, no counters -> reputation only, no placeholders', () => {
    const o = offer('x', { makerStats: { totalTrades: undefined, disputeCount: undefined } }, { reputationScore: 92 })
    expect(seller(o)).toEqual({ name: null, parts: ['Reputação 92'] })
  })

  it('shows name and trade count, and no dispute line even when the summary carries the old counter', () => {
    const o = offer('x', { makerStats: { totalTrades: 12, disputeCount: 1 } }, { displayName: 'Carol', reputationScore: 19 })
    expect(seller(o)).toEqual({ name: 'Carol', parts: ['Reputação 19', '12 trades'] })
  })

  it('shows trade count without inventing a dispute count', () => {
    const o = offer('x', { makerStats: { totalTrades: 1 } }, { reputationScore: 2 })
    expect(seller(o).parts).toEqual(['Reputação 2', '1 trade'])
  })

  it('name without counters keeps only the reputation line', () => {
    const o = offer('x', { makerStats: {} }, { displayName: 'Maré', reputationScore: 0 })
    expect(seller(o)).toEqual({ name: 'Maré', parts: ['Reputação 0'] })
  })

  it('offers built from a full User use its reputation and trade count, no dispute counter', () => {
    const o = offer('x', {}, { displayName: 'Ana', reputationScore: 40, totalTrades: 20, disputeCount: 0 })
    expect(seller(o).parts).toEqual(['Reputação 40', '20 trades'])
    expect(sellerTrust(o).items.map((i) => i.kind)).toEqual(['reputation', 'trades'])
  })
})

describe('Market amount filter (USD)', () => {
  // 0.001-0.01 BTC at $100,000 = $100-$1,000
  const btc = offer('btc', { priceUsd: 100000, minAmount: 0.001, maxAmount: 0.01 })

  it('compares the USD amount with limits converted at the offer price', () => {
    expect(offerAcceptsUsdAmount(btc, 100)).toBe(true)
    expect(offerAcceptsUsdAmount(btc, 500)).toBe(true)
    expect(offerAcceptsUsdAmount(btc, 1000)).toBe(true)
    expect(offerAcceptsUsdAmount(btc, 99)).toBe(false)
    expect(offerAcceptsUsdAmount(btc, 1001)).toBe(false)
  })

  it('does not compare a USD amount against raw asset units', () => {
    // 0.005 would pass a raw BTC-unit check; as $0.005 it is below the $100 minimum.
    expect(offerAcceptsUsdAmount(btc, 0.005)).toBe(false)
  })

  it('an empty or zero amount filters nothing', () => {
    expect(offerAcceptsUsdAmount(btc, 0)).toBe(true)
    expect(offerAcceptsUsdAmount(btc, Number(''))).toBe(true)
    expect(offerAcceptsUsdAmount(btc, NaN)).toBe(true)
  })
})

describe('isOwnOffer', () => {
  it('offers no trade while it is not known which offers are the viewer\'s', () => {
    expect(isOwnOffer(offer('a'), null, 'me')).toBeUndefined()
    expect(isOwnOffer(offer('a', { userId: 'me' }), null, 'me')).toBe(true)
    expect(isOwnOffer(offer('a', { userId: 'other' }), null, 'me')).toBe(false)
    const said = [undefined, true, false].map((own) => offerAction(offer('a', { side: 'SELL' }), own))
    expect(said.map((a) => a.text)).toEqual(['Ver oferta', 'Sua oferta', 'Comprar'])
    expect(said[0].variant).toBe('secondary')
  })
  it('matches by id from the viewer own offer list (the public list has no owner id)', () => {
    expect(isOwnOffer(offer('mine'), new Set(['mine']), 'me')).toBe(true)
    expect(isOwnOffer(offer('theirs'), new Set(['mine']), 'me')).toBe(false)
  })
  it('matches by owner id only when the offer carries a real one', () => {
    expect(isOwnOffer(offer('a', { userId: 'me' }), new Set(), 'me')).toBe(true)
    expect(isOwnOffer(offer('a'), new Set(), 'unknown')).toBe(false)
    expect(isOwnOffer(offer('a', { userId: 'me' }), new Set(), null)).toBe(false)
  })
})

describe('Market side filter', () => {
  it('shows offers whose button says what the visitor chose', () => {
    // The offer button (OfferTable, OfferCard) reads "Comprar" on a SELL offer and "Vender" on a BUY offer.
    expect(offerSideFor('BUY')).toBe('SELL')
    expect(offerSideFor('SELL')).toBe('BUY')
    expect(offerSideFor('Todos')).toBe('Todos')
  })

  it('is used both to ask the node and to filter the list', () => {
    const page = readFileSync(join(__dirname, '../src/pages/Marketplace.tsx'), 'utf8')
    expect(page).toMatch(/const offerSide = offerSideFor\(side\)[\s\S]*fetchOffers\(asset, offerSide\)/)
    expect(page).toContain('o.side !== offerSideFor(side)')
  })
})

describe('the list on the page', () => {
  const src = (p: string) => readFileSync(join(__dirname, '../src', p), 'utf8')
  it('builds one layout, the one on screen, and only when the offers change', () => {
    const results = src('components/marketplace/OfferResults.tsx')
    expect(results).toMatch(/export const OfferResults = memo\(/)
    expect(results).toContain('if (table) return <OfferTable')
    expect(results).toContain('const Row = memo(OfferCard)')
    expect(results).toContain('useDeferredValue(offers, offers.slice(0, FIRST_ROWS))')
    expect(src('pages/Marketplace.tsx')).not.toMatch(/<OfferTable|<OfferCard/)
  })

  it('is not restyled or laid out again when a dialog blocks the page, only while the scrim covers it', () => {
    const css = src('index.css')
    expect(css).toContain('@property --removed-body-scroll-bar-size { syntax: "*"; inherits: false; }')
    expect(css).toContain('body:has(> .bg-scrim) #marketplace-offer-grid { pointer-events: auto; }')
    expect(src('pages/Marketplace.tsx')).toMatch(/id="marketplace-offer-grid"[^>]*className="relative /)
    // The rule is safe only because this full-screen scrim takes every tap.
    for (const overlay of ['components/ui/dialog.tsx', 'components/ui/sheet.tsx']) {
      expect(src(overlay)).toContain('"fixed inset-0 z-50 bg-scrim ')
    }
  })

  it('ends the loading early only when there is a list to show', () => {
    expect(src('pages/Marketplace.tsx')).toMatch(/if \(kept\) setLoadingOffers\(false\)\s*else if \(!quiet\) setLoadingOffers\(true\)/)
  })
})

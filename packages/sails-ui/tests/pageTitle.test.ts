import { MARKETS_ROUTES, TRADES_ROUTES } from '../src/components/layout/navMatch'
import { FAQ_ROUTE } from '../src/lib/faq'
import { pageTitle } from '../src/lib/pageTitle'

describe('pageTitle', () => {
  it('names every page differently', () => {
    const paths = ['/', '/login', '/profile', '/settings', FAQ_ROUTE, ...Object.values(TRADES_ROUTES), ...Object.values(MARKETS_ROUTES), '/trade/c41d9e73-demo-a2', '/trade/c41d9e73-demo-a2/record']
    const titles = paths.map(pageTitle)
    expect(new Set(titles).size).toBe(paths.length)
    for (const title of titles) expect(title).toMatch(/Sails Market$/)
  })

  it('identifies a trade by the short id the page shows, and falls back to the app name', () => {
    expect(pageTitle('/trade/c41d9e73-demo-a2')).toBe('Trade #c41d9e73 · Sails Market')
    expect(pageTitle('/offer/abc')).toBe('Sails Market')
    expect(pageTitle('/trades/')).toBe(pageTitle('/trades'))
  })
})

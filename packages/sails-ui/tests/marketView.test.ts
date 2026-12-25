import { readFileSync } from 'fs'
import { join } from 'path'
import { DEFAULT_FILTERS } from '../src/types'
import { lastMarketView, rememberMarketView } from '../src/lib/marketView'

const src = (p: string) => readFileSync(join(__dirname, '../src', p), 'utf8')

afterEach(() => rememberMarketView(null))

it('starts with nothing remembered and gives back the last view', () => {
  expect(lastMarketView()).toBeNull()
  const view = { asset: 'BTC', currency: 'Todas', side: 'BUY', search: 'ana', filters: { ...DEFAULT_FILTERS, amount: '50' } } as const
  rememberMarketView({ ...view })
  expect(lastMarketView()).toEqual(view)
})

it('the Market opens from the remembered view and remembers every filter', () => {
  const market = src('pages/Marketplace.tsx')
  for (const field of ['asset', 'currency', 'side', 'search']) expect(market).toContain(`lastMarketView()?.${field} ??`)
  expect(market).toContain('rememberMarketView({ asset, currency, side, search, filters })')
})

it('"Seu caminho" says "not measured" only after the trades loaded', () => {
  const merchant = src('pages/markets/MerchantProgram.tsx')
  expect(merchant).toContain("unread ?? m('path.notMeasured')")
  expect(merchant).toContain("load.state === 'error' ? t('stats.kpi.releaseError')")
})

it('the demo opens in the language and theme chosen in the app, before it takes over the storage', () => {
  const demo = src('demo/demoBackend.ts')
  const seed = demo.indexOf('for (const key of [LOCALE_STORAGE_KEY, THEME_STORAGE_KEY])')
  expect(seed).toBeGreaterThan(0)
  expect(seed).toBeLessThan(demo.indexOf('proto.getItem = function'))
})

it('signing out forgets the view, so the next person on the tab starts clean', () => {
  expect(src('components/layout/Layout.tsx')).toMatch(/signedInAs\.current !== user\?\.id\) \{\s*rememberMarketView\(null\)/)
})

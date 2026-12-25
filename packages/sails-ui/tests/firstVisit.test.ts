import { readFileSync } from 'fs'
import { join } from 'path'
import { CATALOGS } from '../src/i18n/catalog'
import { dismissFirstVisit, FIRST_VISIT_KEY, firstVisitDismissed, stepsOf } from '../src/lib/firstVisit'

describe('first visit line in the Market', () => {
  it('the help answer gives four whole steps in every language', () => {
    for (const [locale, catalog] of Object.entries(CATALOGS)) {
      const steps = stepsOf(catalog['faq.howItWorks.a'] as string)
      expect([locale, steps.length]).toEqual([locale, 4])
      for (const step of steps) expect(step).toMatch(/^\p{Lu}.{15,}\.$/u)
    }
  })

  it('splits without lookbehind, which an older browser cannot even parse', () => {
    expect(readFileSync(join(__dirname, '../src/lib/firstVisit.ts'), 'utf8')).not.toMatch(/\(\?<[=!]/)
    expect(stepsOf('One. Two (a.b)… and more. Three.')).toEqual(['One.', 'Two (a.b)… and more.', 'Three.'])
    expect(stepsOf('No full stop')).toEqual(['No full stop'])
  })

  it('once dismissed it stays away, and blocked storage never breaks the page', () => {
    const real = Object.getOwnPropertyDescriptor(globalThis, 'localStorage')
    const store = new Map<string, string>()
    const use = (value: unknown) => Object.defineProperty(globalThis, 'localStorage', { value, configurable: true })
    try {
      use({ getItem: (k: string) => store.get(k) ?? null, setItem: (k: string, v: string) => { store.set(k, v) } })
      expect(firstVisitDismissed()).toBe(false)
      dismissFirstVisit()
      expect(store.has(FIRST_VISIT_KEY)).toBe(true)
      expect(firstVisitDismissed()).toBe(true)
      const blocked = () => { throw new Error('blocked') }
      use({ getItem: blocked, setItem: blocked })
      expect(() => dismissFirstVisit()).not.toThrow()
      expect(firstVisitDismissed()).toBe(false)
    } finally {
      if (real) Object.defineProperty(globalThis, 'localStorage', real)
      else delete (globalThis as { localStorage?: unknown }).localStorage
    }
  })
})

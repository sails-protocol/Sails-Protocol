import { readFileSync } from 'fs'
import { join } from 'path'

const src = (path: string) => readFileSync(join(__dirname, '../src', path), 'utf8')

describe('Perfil details folded on phones', () => {
  it('only phones fold: from md up the button is gone and the detail shows', () => {
    const fold = src('components/layout/PhoneFold.tsx')
    expect(fold).toContain('md:hidden')
    expect(fold).toContain("!open && 'max-md:hidden'")
    expect(fold).toContain('aria-expanded={open} aria-controls={id}')
  })

  it('the proposal notice and the levels never go behind the button (CTO 38)', () => {
    const section = src('pages/markets/MerchantProgram.tsx')
    const page = section.slice(section.indexOf('<section id="merchant"'))
    const fold = page.indexOf('<PhoneFold')
    for (const always of ['profile.merchant.tag', 'profile.merchant.honesty', 'profile.merchant.noTopTier', 'profile.merchant.noAdvantage', '<LevelTrack']) {
      expect(page.indexOf(always)).toBeGreaterThan(-1)
      expect(page.indexOf(always)).toBeLessThan(fold)
    }
  })

  it('a link straight to the program opens its detail', () => {
    const section = src('pages/markets/MerchantProgram.tsx')
    expect(section).toMatch(/hash !== '#merchant'\) return\s+setDetailOpen\(true\)/)
  })
})

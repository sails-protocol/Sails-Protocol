import { existsSync, readFileSync } from 'fs'
import { join } from 'path'

const ROOT = join(__dirname, '..')
const html = readFileSync(join(ROOT, 'index.html'), 'utf8')

describe('page head', () => {
  it('names the app in the tab and the link preview', () => {
    expect(html).toContain('<title>Sails Market</title>')
    expect(html).toContain('<meta property="og:title" content="Sails Market" />')
  })

  it('has the home screen icon it announces', () => {
    expect(html).toContain('<link rel="apple-touch-icon" href="/icons/icon-180.png" />')
    expect(existsSync(join(ROOT, 'public/icons/icon-180.png'))).toBe(true)
  })

  it('offers no installation while the identity key has no backup to move with it', () => {
    expect(html).not.toContain('rel="manifest"')
  })

  it('draws something inside #root before the app loads, for React to replace', () => {
    expect(html).toMatch(/<div id="root"><div class="boot">/)
    expect(html).toContain('prefers-reduced-motion: no-preference')
  })
})

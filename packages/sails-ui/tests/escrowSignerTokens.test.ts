import { readFileSync } from 'fs'
import { join } from 'path'

/** The signer page repeats the design tokens it uses (it imports nothing from the Market): same names, same values, both themes, and readable. */
const read = (f: string) => readFileSync(join(__dirname, '../src', f), 'utf8').replace(/\/\*[\s\S]*?\*\//g, '')
const index = read('index.css'), signer = read('escrow-signer/escrow-signer.css')
type Tokens = Record<string, string>
const tokens = (block: string): Tokens => Object.fromEntries([...block.matchAll(/(--[\w-]+)\s*:\s*([^;]+);/g)].map((m) => [m[1]!, m[2]!.trim()]))
/** Every block opened by this exact selector, the later ones over the earlier ones. */
const blocks = (css: string, selector: RegExp): Tokens => Object.assign({}, ...[...css.matchAll(selector)].map((m) => tokens(m[1]!)))
const market = { light: blocks(index, /(?:^|\n)\s*:root\s*\{([^}]*)\}/g), dark: {} as Tokens }
market.dark = { ...market.light, ...blocks(index, /(?:^|\n)\s*:root\.dark\s*\{([^}]*)\}/g) }
const page = { light: blocks(signer, /^:root\s*\{([^}]*)\}/gm), dark: {} as Tokens }
const darkOnly = blocks(signer, /prefers-color-scheme: dark\)\s*\{\s*:root\s*\{([^}]*)\}/g)
page.dark = { ...page.light, ...darkOnly }
const value = (t: Tokens, name: string): string => { const v = t[name] ?? ''; const ref = /^var\((--[\w-]+)\)$/.exec(v); return ref ? value(t, ref[1]!) : v }

type Rgb = [number, number, number]
const rgb = (t: Tokens, name: string) => value(t, name).split(' ').map(Number) as Rgb
const over = (top: Rgb, a: number, under: Rgb) => under.map((u, i) => u + (top[i]! - u) * a) as Rgb
const lum = (c: Rgb) => { const [r, g, b] = c.map((v) => { const s = v / 255; return s <= 0.03928 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4 }); return 0.2126 * r! + 0.7152 * g! + 0.0722 * b! }
const contrast = (a: Rgb, b: Rgb) => { const [x, y] = [lum(a), lum(b)].sort((p, q) => q - p); return (x! + 0.05) / (y! + 0.05) }

describe.each(['light', 'dark'] as const)('signer colors, %s theme', (theme) => {
  const t = page[theme]
  it('every token is the one of index.css', () => {
    const names = Object.keys(page.light)
    expect(names).toEqual(expect.arrayContaining(['--primary', '--primary-foreground', '--color-bg', '--color-text', '--state-hover-a', '--tonal-a']))
    for (const n of names) expect([n, value(t, n)]).toEqual([n, value(market[theme], n)])
    // A color of the page that the dark theme does not repeat must be the same in both themes of the Market.
    for (const n of names) if (!(n in darkOnly)) expect([n, value(market.light, n)]).toEqual([n, value(market.dark, n)])
  })
  it('button text reads at 4.5:1 or more at rest, hovered, pressed and disabled', () => {
    const [bg, text] = [rgb(t, '--color-bg'), rgb(t, '--color-text')]
    const [hover, pressed] = [Number(value(t, '--state-hover-a')), Number(value(t, '--state-pressed-a'))]
    for (const layer of [0, hover, pressed]) {
      expect(contrast(rgb(t, '--primary-foreground'), over([255, 255, 255], layer, rgb(t, '--primary')))).toBeGreaterThanOrEqual(4.5)
      expect(contrast(text, over(text, layer, over(text, Number(value(t, '--tonal-a')), bg)))).toBeGreaterThanOrEqual(4.5)
    }
    expect(contrast(rgb(t, '--color-text-secondary'), over(text, Number(value(t, '--disabled-container-a')), bg))).toBeGreaterThanOrEqual(4.5)
  })
})

it('no color outside the tokens, and the buttons use the pairs checked above', () => {
  const rules = signer.replace(/--[\w-]+\s*:[^;]+;/g, '')
  expect(rules).not.toMatch(/#[0-9a-f]{3,8}\b|\brgba?\(\s*\d|\bhsl|opacity/i)
  expect(signer).toContain('button.primary { --state-layer: 255 255 255; background-color: rgb(var(--primary)); color: rgb(var(--primary-foreground)); }')
  expect(signer).toContain('button.secondary { --state-layer: var(--color-text); background-color: rgb(var(--color-text) / var(--tonal-a)); color: rgb(var(--color-text)); }')
  expect(signer).toContain('button:disabled { background-color: rgb(var(--color-text) / var(--disabled-container-a)); color: rgb(var(--color-text-secondary));')
  expect(signer).not.toMatch(/@import|url\(/)
})

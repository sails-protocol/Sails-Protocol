import { readFileSync } from 'fs'
import { join } from 'path'
import { blend, contrastRatio, parseTriplet } from '../src/lib/contrast'

describe('contrast', () => {
  it('matches known WCAG values', () => {
    expect(contrastRatio([255, 255, 255], [0, 0, 0])).toBeCloseTo(21, 5)
    expect(contrastRatio([118, 118, 118], [255, 255, 255])).toBeCloseTo(4.54, 2)
    expect(contrastRatio([255, 255, 255], [118, 118, 118])).toBeCloseTo(4.54, 2)
  })
  it('blends a tint over a surface and parses triplets', () => {
    expect(blend([200, 0, 100], [0, 100, 0], 0.1)).toEqual([20, 90, 10])
    expect(parseTriplet(' 17 19 24 ')).toEqual([17, 19, 24])
    expect(parseTriplet('var(--x)')).toBeNull()
  })
})

describe('segmented side picker in dark: selected label on its translucent thumb', () => {
  const css = readFileSync(join(__dirname, '../src/index.css'), 'utf8')
  // The last declaration of a token is the dark one.
  const token = (name: string) => [...css.matchAll(new RegExp(`--${name}:\\s*([^;]+);`, 'g'))].pop()![1]
  const rgb = (name: string) => parseTriplet(token(name))!

  it.each(['color-bg', 'color-surface', 'color-elevated'])('>= 4.5:1 over %s', (surface) => {
    const track = blend(rgb('color-text'), rgb(surface), Number(token('segment-track-a')))
    const thumb = blend(rgb('raised-base'), track, Number(token('raised-a')))
    for (const side of ['segment-buy', 'segment-sell']) expect(contrastRatio(rgb(side), thumb)).toBeGreaterThanOrEqual(4.5)
  })
})

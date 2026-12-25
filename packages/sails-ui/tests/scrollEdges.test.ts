import { readFileSync } from 'fs'
import { join } from 'path'
import { EDGE_REM, hiddenSides, scrollToShow } from '../src/lib/scrollEdges'

const strip = (left: number) => ({ left, width: 300, content: 500 })

describe('strips that scroll sideways', () => {
  it('fades only the side that still hides something', () => {
    expect(hiddenSides(strip(0))).toEqual({ left: false, right: true })
    expect(hiddenSides(strip(100))).toEqual({ left: true, right: true })
    expect(hiddenSides(strip(200))).toEqual({ left: true, right: false })
    expect(hiddenSides({ left: 0, width: 300, content: 300 })).toEqual({ left: false, right: false })
  })

  it('does not call rounding hidden content', () => {
    expect(hiddenSides({ left: 0.5, width: 300, content: 303 })).toEqual({ left: false, right: false })
  })

  it('brings the current option out of the fades, and stays still when it already shows', () => {
    expect(scrollToShow(strip(0), { start: 60, width: 80 }, 48)).toBe(0)
    expect(scrollToShow(strip(0), { start: 240, width: 80 }, 48)).toBe(68)
    expect(scrollToShow(strip(200), { start: 100, width: 80 }, 48)).toBe(52)
  })

  it('never scrolls past either end', () => {
    expect(scrollToShow(strip(0), { start: 420, width: 80 }, 48)).toBe(200)
    expect(scrollToShow(strip(200), { start: 0, width: 80 }, 48)).toBe(0)
    expect(scrollToShow({ left: 0, width: 300, content: 300 }, { start: 220, width: 80 }, 48)).toBe(0)
  })

  it('shows the start of an option wider than the strip', () => {
    expect(scrollToShow(strip(0), { start: 100, width: 380 }, 48)).toBe(52)
  })

  it('uses the same width in the CSS fade and in the scroll', () => {
    const css = readFileSync(join(__dirname, '../src/index.css'), 'utf8')
    const utility = css.slice(css.indexOf('@utility scroll-edges'), css.indexOf('@utility animate-in'))
    expect(utility).toContain(`scroll-padding-inline: ${EDGE_REM}rem;`)
    for (const side of ['left', 'right']) expect(utility).toContain(`[data-more-${side}] { --edge-${side}: ${EDGE_REM}rem; }`)
  })
})

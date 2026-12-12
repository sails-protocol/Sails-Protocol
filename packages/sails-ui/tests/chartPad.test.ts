import { MIN_PLOT_W, nextPadRight } from '../src/components/charts/chartPad'

describe("LineAreaChart right margin for line-end names", () => {
  it("grows by the overflow while there is room", () => {
    expect(nextPadRight(64, 20, 640, 56)).toBe(86)
  })

  it("does not change when the names already fit", () => {
    expect(nextPadRight(64, 0, 640, 56)).toBe(64)
    expect(nextPadRight(64, 0.4, 640, 56)).toBe(64)
  })

  it("settles at the cap when a name never fits, so the chart cannot re-render forever", () => {
    // Narrowest chart (240) and a name far wider than the room: the effect keeps reporting the same overflow.
    let pad = 64
    for (let i = 0; i < 50; i++) pad = nextPadRight(pad, 500, 240, 56)
    expect(pad).toBe(240 - 56 - MIN_PLOT_W)
    expect(nextPadRight(pad, 500, 240, 56)).toBe(pad)
  })

  it("never shrinks a margin that is already wider than the cap", () => {
    expect(nextPadRight(200, 10, 240, 56)).toBe(200)
  })
})

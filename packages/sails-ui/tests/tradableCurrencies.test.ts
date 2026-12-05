import { AMOUNT_PRESETS, FIAT_CURRENCIES, TRADABLE_CURRENCIES, isTradableCurrency } from '../src/lib/currency'

describe("tradable currencies (CP093 D1: only what the backend prices)", () => {
  it("only USD is tradable today", () => {
    expect([...TRADABLE_CURRENCIES]).toEqual(['USD'])
    expect(isTradableCurrency('USD')).toBe(true)
    for (const c of FIAT_CURRENCIES.filter((f) => f.code !== 'USD')) expect(isTradableCurrency(c.code)).toBe(false)
  })

  it("quick amounts exist only for tradable currencies", () => {
    expect(Object.keys(AMOUNT_PRESETS).sort()).toEqual([...TRADABLE_CURRENCIES].sort())
  })
})

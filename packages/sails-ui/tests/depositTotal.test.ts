import { depositTotalParts, depositTotalValid } from '../src/lib/depositTotal'

describe('deposit total validity', () => {
  it('accepts a positive decimal up to 8 places', () => {
    expect(depositTotalValid('0.00100330')).toBe(true)
    expect(depositTotalValid('1')).toBe(true)
  })
  it('refuses zero, malformed, negative, too precise and non-string totals', () => {
    for (const bad of ['0', '0.00000000', '', 'abc', '-1', '1e-3', '0.123456789', null, undefined, 5]) expect(depositTotalValid(bad)).toBe(false)
  })
})

describe('deposit total for the screen', () => {
  it('uses the viewer number format and adds sats only below 10 000 sats', () => {
    expect(depositTotalParts('0.00005000', 'pt-BR')).toEqual({ amount: '0,00005', sats: '5.000' })
    expect(depositTotalParts('0.00005000', 'en')).toEqual({ amount: '0.00005', sats: '5,000' })
    expect(depositTotalParts('0.00100330', 'pt-BR')).toEqual({ amount: '0,0010033', sats: null })
    expect(depositTotalParts('1', 'pt-BR')).toEqual({ amount: '1', sats: null })
  })
})

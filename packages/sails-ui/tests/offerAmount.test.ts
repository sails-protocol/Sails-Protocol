import { amountText, displayAmount, limitsDisplay, canonicalDecimal, maxBelowMin, offerLimits, toAssetAmount, unitsFor } from '../src/lib/offerAmount'

describe('offer limits unit (no guessed unit)', () => {
  it('50-100 in sats is never 50-100 BTC', () => {
    expect(offerLimits('50', '100', 'SATS')).toEqual({ min: '0.0000005', max: '0.000001' })
    expect(offerLimits('50', '100', 'ASSET')).toEqual({ min: '50', max: '100' }) // BTC only when BTC was chosen
    expect(offerLimits('50', '100', 'SATS')!.max).not.toBe('100')
  })

  it('a comma decimal does not change the unit or the value', () => {
    expect(toAssetAmount('0,001', 'ASSET')).toBe('0.001')
    expect(offerLimits('0,001', '0,002', 'ASSET')).toEqual({ min: '0.001', max: '0.002' })
    expect(toAssetAmount('50,5', 'SATS')).toBe(null) // sats are whole numbers
    expect(toAssetAmount('100000', 'SATS')).toBe('0.001')
    expect(toAssetAmount('100000000', 'SATS')).toBe('1')
  })

  it('refuses ambiguous or malformed input rather than guessing', () => {
    for (const bad of ['', '0', '1,000.5', '1.000,5', '-1', '1e3', 'abc', '1,2,3', '0.000000001', ' ']) expect(toAssetAmount(bad, 'ASSET')).toBe(null)
    expect(canonicalDecimal('1,5')).toBe('1.5')
  })

  it('needs max greater than min, compared exactly', () => {
    expect(offerLimits('0.002', '0.001', 'ASSET')).toBe(null)
    expect(offerLimits('0.001', '0.001', 'ASSET')).toEqual({ min: '0.001', max: '0.001' }) // the node accepts min = max
    expect(offerLimits('0.00000001', '0.00000002', 'ASSET')).not.toBe(null)
    expect(offerLimits('100', '99', 'SATS')).toBe(null)
  })

  it('only BTC-family assets offer a unit choice', () => {
    expect(unitsFor('BTC')).toEqual(['ASSET', 'SATS'])
    expect(unitsFor('USDT_ERC20')).toEqual(['ASSET'])
  })

  it('the review shows the unit on BOTH values, as typed', () => {
    expect(amountText('50', 'sats', 'pt-BR')).toBe('50 sats')
    expect(amountText('100', 'sats', 'pt-BR')).toBe('100 sats')
    expect(amountText('0,001', 'BTC', 'pt-BR')).toBe('0,001 BTC')
    expect(amountText('0.002', 'BTC', 'en')).toBe('0.002 BTC')
    expect(amountText('abc', 'BTC', 'en')).toBe('')
  })

  it('a maximum below the minimum has its own case', () => {
    expect(maxBelowMin('0.002', '0.001', 'ASSET')).toBe(true)
    expect(maxBelowMin('1', '1', 'ASSET')).toBe(false)
    expect(maxBelowMin('abc', '1', 'ASSET')).toBe(false)
  })

  it('proposed display rule: small BTC amounts in sats, stored value untouched', () => {
    expect(displayAmount('0.0000005', 'BTC', 'BTC', 'pt-BR')).toEqual({ text: '50 sats', unit: 'SATS' })
    expect(displayAmount('0.000001', 'BTC', 'BTC', 'pt-BR').text).toBe('100 sats')
    expect(displayAmount('0.00009999', 'BTC', 'BTC', 'en').text).toBe('9,999 sats')
    expect(displayAmount('0.0001', 'BTC', 'BTC', 'pt-BR').text).toBe('0,0001 BTC')
    expect(displayAmount('0.001', 'LIQUID_BTC', 'L-BTC', 'pt-BR').text).toBe('0,001 L-BTC')
    expect(displayAmount('0.00005', 'USDT_ERC20', 'USDT', 'en').text).toBe('0.00005 USDT') // not BTC: never converted
    expect(displayAmount('weird', 'BTC', 'BTC', 'en').text).toBe('weird')
  })

  it('offer limits 5e-7..1e-6 BTC read "50 – 100 sats" with the exact BTC value, stored numbers untouched', () => {
    const r = limitsDisplay(0.0000005, 0.000001, 'BTC', 'BTC', 'pt-BR')
    expect(r.text).toBe('50 – 100 sats')
    expect(r.exact).toBe('0,0000005 – 0,000001 BTC')
    expect(limitsDisplay(0.001, 0.002, 'BTC', 'BTC', 'pt-BR')).toEqual({ text: '0,001 – 0,002 BTC', exact: null })
    expect(limitsDisplay(50, 100, 'USDT_ERC20', 'USDT', 'en').exact).toBeNull()
  })
})

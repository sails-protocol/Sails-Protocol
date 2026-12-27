import { minimumState, minimumText, offerMinimumLine } from '../src/lib/offerMinimum'

describe('minimumState (node minimum, not decided by the UI)', () => {
  it('is unknown while the node exposes no minimum or the amount is unreadable', () => {
    for (const min of [null, undefined, 0n]) expect(minimumState(5000n, min)).toEqual({ kind: 'unknown' })
    expect(minimumState(null, 1000n)).toEqual({ kind: 'unknown' })
  })
  it('one sat below is refused, the limit itself and above work', () => {
    expect(minimumState(999n, 1000n)).toEqual({ kind: 'below', minSats: 1000n })
    expect(minimumState(1000n, 1000n)).toEqual({ kind: 'ok' })
    expect(minimumState(5000n, 1000n)).toEqual({ kind: 'ok' })
  })
})

describe("what the publish form says about the minimum", () => {
  const NOW = Date.parse('2026-12-14T12:00:00.000Z')
  const ok = (validUntil: string | null) => ({ state: 'ok', minAmount: '0.00016240', validUntil })
  it("shows the node's own figure while the node still uses that reading", () => {
    expect(offerMinimumLine(ok('2026-12-14T12:05:00.000Z'), NOW)).toEqual({ key: 'publish.minimumNow', vars: { min: '0.00016240' } })
  })
  it("an expired or undated reading is not shown as the current minimum", () => {
    expect(offerMinimumLine(ok('2026-12-14T11:59:59.000Z'), NOW)).toEqual({ key: 'publish.minimumUnavailable' })
    expect(offerMinimumLine(ok('2026-12-14T12:00:00.000Z'), NOW)).toEqual({ key: 'publish.minimumUnavailable' })
    expect(offerMinimumLine(ok(null), NOW)).toEqual({ key: 'publish.minimumUnavailable' })
    expect(offerMinimumLine({ state: 'ok', minAmount: '0.00016240' }, NOW)).toEqual({ key: 'publish.minimumUnavailable' })
  })
  it("never shows a figure the node did not give", () => {
    const future = '2026-12-14T12:05:00.000Z'
    for (const res of [null, undefined, { state: 'no-estimate', minAmount: null, validUntil: future }, { state: 'stale-estimate', minAmount: null, validUntil: future }, { state: 'fee-rate-above-cap', minAmount: null, validUntil: future }, { state: 'ok', minAmount: null, validUntil: future }, { state: 'ok', minAmount: '', validUntil: future }]) {
      expect(offerMinimumLine(res, NOW)).toEqual({ key: 'publish.minimumUnavailable' })
    }
  })
})

describe("minimumText (the node's minimum in the unit of the field)", () => {
  it("writes sats first with the BTC value in brackets, or BTC alone", () => {
    expect(minimumText('0.00016240', 'SATS')).toMatch(/^16[.,\s\u00a0\u202f]?240 sats \(0[.,]0001624 BTC\)$/)
    expect(minimumText('0.00016240', 'ASSET')).toMatch(/^0[.,]0001624 BTC$/)
  })
})

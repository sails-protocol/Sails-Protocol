import { agreeChainReadings, type ExplorerReading, type NodeReading } from '../src/modules/chain-readings'

describe('agreeChainReadings', () => {
  const now = new Date('2026-01-01T12:00:00.000Z')
  const ago = (ms: number) => new Date(now.getTime() - ms)
  const hash = 'a'.repeat(64)
  const node: NodeReading = { network: 'regtest', synced: true, targetBlocks: 3, feeRateSatPerVb: 10, tipHeight: 100, hashAtExplorerTip: hash, readAt: now }
  const explorer: ExplorerReading = { feeRateSatPerVb: 12, tipHeight: 100, tipHash: hash, readAt: now }
  const check = (n: Partial<NodeReading> = {}, e: Partial<ExplorerReading> = {}) =>
    agreeChainReadings({ ...node, ...n }, { ...explorer, ...e }, 'regtest', now)

  it('uses the lower of two agreeing estimates, whichever side it is', () => {
    expect(check()).toEqual({ ok: true, referenceFeeRate: 10 })
    expect(check({ feeRateSatPerVb: 12 }, { feeRateSatPerVb: 10 })).toEqual({ ok: true, referenceFeeRate: 10 })
  })

  it('requires both limits: at most twice AND at most 3 sat/vB apart', () => {
    const pair = (a: number, b: number) => check({ feeRateSatPerVb: a }, { feeRateSatPerVb: b }).ok
    expect(pair(10, 13)).toBe(true)
    expect(pair(10, 13.01)).toBe(false) // under twice, over 3 apart
    expect(pair(3, 6)).toBe(true)
    expect(pair(2, 4.01)).toBe(false) // under 3 apart, over twice
    expect(pair(13.01, 10)).toBe(false)
  })

  it('keeps the 3 sat/vB limit at high rates too', () => {
    expect(check({ feeRateSatPerVb: 60 }, { feeRateSatPerVb: 63 })).toEqual({ ok: true, referenceFeeRate: 60 })
    expect(check({ feeRateSatPerVb: 60 }, { feeRateSatPerVb: 64 }).ok).toBe(false)
  })

  it.each([0, 1])('accepts an indexer %i block behind', (lag) => {
    expect(check({}, { tipHeight: 100 - lag }).ok).toBe(true)
  })

  it.each([2, -1])('refuses a lag of %i blocks', (lag) => {
    expect(check({}, { tipHeight: 100 - lag })).toEqual({ ok: false, reason: `indexer lag of ${lag} blocks` })
  })

  it('refuses another hash at an equal height, and a missing one', () => {
    expect(check({}, { tipHash: 'b'.repeat(64) }).ok).toBe(false)
    expect(check({ hashAtExplorerTip: '' }, { tipHash: '' }).ok).toBe(false)
  })

  it('accepts a 10 minute old reading and refuses older, future or undated ones, from either source', () => {
    for (const side of [(readAt: Date) => check({ readAt }), (readAt: Date) => check({}, { readAt })]) {
      expect(side(ago(600_000)).ok).toBe(true)
      expect(side(ago(600_001)).ok).toBe(false)
      expect(side(ago(-1)).ok).toBe(false)
      expect(side(new Date('x')).ok).toBe(false)
    }
  })

  it.each([0, -1, Number.NaN, Number.POSITIVE_INFINITY])('refuses an estimate of %s from either source', (v) => {
    expect(check({ feeRateSatPerVb: v }).ok).toBe(false)
    expect(check({}, { feeRateSatPerVb: v }).ok).toBe(false)
  })

  it('refuses two sources that both say zero', () => {
    expect(check({ feeRateSatPerVb: 0 }, { feeRateSatPerVb: 0 })).toEqual({ ok: false, reason: 'no usable fee estimate' })
  })

  it('refuses a node on another network, still syncing, or answering for another target', () => {
    expect(check({ network: 'mainnet' }).ok).toBe(false)
    expect(check({ synced: false }).ok).toBe(false)
    expect(check({ synced: undefined as unknown as boolean }).ok).toBe(false)
    for (const targetBlocks of [2, 4]) expect(check({ targetBlocks }).ok).toBe(false)
  })

  it('refuses a missing tip height', () => {
    expect(check({ tipHeight: Number.NaN }).ok).toBe(false)
    expect(check({}, { tipHeight: undefined as unknown as number }).ok).toBe(false)
  })
})

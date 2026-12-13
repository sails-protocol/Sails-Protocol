import { createEvaluationTime, isAtOrAfter } from '../src/time'

describe('EvaluationTime — explicit input only, no hidden clock', () => {
  it('is a plain millisecond count, never a JS Date instance', () => {
    const time = createEvaluationTime(1_730_000_000_000)
    expect(typeof time).toBe('number')
    expect(time).not.toBeInstanceOf(Date)
  })

  it("rejects non-finite values", () => {
    expect(() => createEvaluationTime(Number.NaN)).toThrow(/safe integer/)
    expect(() => createEvaluationTime(Number.POSITIVE_INFINITY)).toThrow(/safe integer/)
    expect(() => createEvaluationTime(Number.NEGATIVE_INFINITY)).toThrow(/safe integer/)
  })

  it("rejects a fractional millisecond count instead of rounding it", () => {
    expect(() => createEvaluationTime(1000.5)).toThrow(/safe integer/)
    expect(() => createEvaluationTime(0.1)).toThrow(/safe integer/)
  })

  it("rejects integers beyond Number.MAX_SAFE_INTEGER, where two instants can compare equal", () => {
    expect(() => createEvaluationTime(Number.MAX_SAFE_INTEGER + 1)).toThrow(/safe integer/)
    expect(() => createEvaluationTime(-Number.MAX_SAFE_INTEGER - 1)).toThrow(/safe integer/)
  })

  it("accepts every safe integer, negative (before 1970) and the bounds included", () => {
    expect(createEvaluationTime(-1)).toBe(-1)
    expect(createEvaluationTime(0)).toBe(0)
    expect(createEvaluationTime(Number.MAX_SAFE_INTEGER)).toBe(Number.MAX_SAFE_INTEGER)
    expect(createEvaluationTime(-Number.MAX_SAFE_INTEGER)).toBe(-Number.MAX_SAFE_INTEGER)
  })

  it('isAtOrAfter compares two explicit values with no implicit "now"', () => {
    const earlier = createEvaluationTime(1000)
    const later = createEvaluationTime(2000)
    expect(isAtOrAfter(later, earlier)).toBe(true)
    expect(isAtOrAfter(earlier, later)).toBe(false)
    expect(isAtOrAfter(earlier, earlier)).toBe(true)
  })
})

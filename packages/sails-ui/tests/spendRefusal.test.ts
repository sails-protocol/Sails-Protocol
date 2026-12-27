import { refusalKeys } from '../src/lib/spendRefusal'
import { paymentLine } from '../src/lib/gen2Steps'

describe('spend refusal texts', () => {
  it('fee too high: the approved line; "no transaction was sent" only when the node says so', () => {
    expect(refusalKeys({ kind: 'fee-too-high' })).toEqual(['escrow.gen2.fee.tooHigh'])
    expect(refusalKeys({ kind: 'fee-too-high', nothingSent: false })).toEqual(['escrow.gen2.fee.tooHigh'])
    expect(refusalKeys({ kind: 'fee-too-high', nothingSent: true })).toEqual(['escrow.gen2.fee.tooHigh', 'escrow.gen2.fee.noneSent'])
  })
  it('states without an approved text show nothing invented', () => {
    expect(refusalKeys({ kind: 'below-minimum', minSats: 1000n })).toEqual([])
    expect(refusalKeys({ kind: 'fee-estimate-unavailable' })).toEqual([])
  })
})

describe('payment line (Sails never confirms a fiat payment)', () => {
  it('marked only from the recorded mark, not marked before it, silent otherwise (never from COMPLETED)', () => {
    expect(paymentLine('PAYMENT_PENDING')).toBe('marked')
    expect(paymentLine('FUNDS_LOCKED')).toBe('notMarked')
    for (const s of ['COMPLETED', 'DISPUTED', 'REFUNDED', 'SPLIT', 'EXPIRED', 'CREATED', undefined]) expect(paymentLine(s)).toBeNull()
  })
})

import { refusalFromNode } from "../src/lib/spendRefusal"
import { nodeMinimumSats } from "../src/lib/offerMinimum"

describe("node fields -> refusal / minimum", () => {
  it("fee too high reads the prefixed code; nothingSent only as the literal true", () => {
    expect(refusalFromNode({ state: "GEN2_FEE_TOO_HIGH_FOR_AMOUNT", nothingSent: true }, null)).toEqual({ kind: "fee-too-high", nothingSent: true })
    expect(refusalFromNode({ state: "GEN2_FEE_TOO_HIGH_FOR_AMOUNT" }, null)).toEqual({ kind: "fee-too-high", nothingSent: false })
    expect(refusalFromNode(null, { code: "GEN2_FEE_TOO_HIGH_FOR_AMOUNT" })).toEqual({ kind: "fee-too-high", nothingSent: false })
    expect(refusalFromNode({ state: "FEE_TOO_HIGH_FOR_AMOUNT" }, null)).toBeNull() // the unprefixed name does not exist
  })
  it("estimate unavailable / stale, ok and absent", () => {
    expect(refusalFromNode({ state: "GEN2_FEE_ESTIMATE_UNAVAILABLE" }, null)).toEqual({ kind: "fee-estimate-unavailable" })
    expect(refusalFromNode({ state: "GEN2_FEE_ESTIMATE_STALE" }, null)).toEqual({ kind: "fee-estimate-unavailable" })
    expect(refusalFromNode({ state: "ok" }, null)).toBeNull()
    expect(refusalFromNode(undefined, undefined)).toBeNull()
  })
  it("minimum in sats only while ok and valid", () => {
    const now = Date.parse("2026-12-13T21:00:00.000Z")
    expect(nodeMinimumSats({ state: "ok", minAmount: "0.00016000", validUntil: "2026-12-13T21:02:00.000Z" }, now)).toBe(16000n)
    expect(nodeMinimumSats({ state: "ok", minAmount: "0.00016000", validUntil: "2026-12-13T20:59:00.000Z" }, now)).toBeNull()
    expect(nodeMinimumSats({ state: "stale-estimate", minAmount: "0.00016000" }, now)).toBeNull()
    expect(nodeMinimumSats({ state: "ok", minAmount: null }, now)).toBeNull()
    expect(nodeMinimumSats(null, now)).toBeNull()
  })
})

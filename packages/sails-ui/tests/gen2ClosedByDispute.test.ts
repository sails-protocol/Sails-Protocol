import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { t } from '../src/i18n'
import { deriveTradeState, receiveLabelKey, type TradeStateInput } from '../src/lib/tradeState'

const base: TradeStateInput = {
  tradeStatus: 'COMPLETED', escrowStatus: 'COMPLETED', signingRoundKind: null, isBuyer: false, isSeller: true,
  createdAt: '2026-12-19T11:28:00.000Z', escrowCreatedAt: '2026-12-19T11:29:00.000Z', lockedAt: '2026-12-19T11:31:00.000Z',
  completedAt: '2026-12-19T11:34:00.000Z', cancelledAt: null, escrowType: 'MULTISIG_TAPROOT',
}
const ids = (i: TradeStateInput) => deriveTradeState(i).steps.map((s) => s.id)

describe("a trade closed through a dispute: the payment step is not shown as done", () => {
  it("FUNDS_LOCKED -> DISPUTED -> COMPLETED with no payment marked has no 'paymentSent' step", () => {
    const steps = deriveTradeState({ ...base, dispute: { status: 'RESOLVED', arbiterId: 'a' } }).steps
    expect(steps.map((s) => s.id)).not.toContain('paymentSent')
    expect(steps.find((s) => s.id === 'completed')?.state).toBe('done')
  })
  it("a normal completion (no dispute) still shows the payment step as done", () => {
    const steps = deriveTradeState(base).steps
    expect(steps.find((s) => s.id === 'paymentSent')?.state).toBe('done')
  })
  it("B1: when the payment was recorded as marked before the dispute, the step stays done, with its time", () => {
    const at = '2026-12-19T11:32:00.000Z'
    const step = deriveTradeState({ ...base, dispute: { status: 'RESOLVED', arbiterId: 'a' }, paymentMarkedAt: at }).steps.find((x) => x.id === 'paymentSent')
    expect(step).toMatchObject({ state: 'done', at })
  })
  it("B1: without that record the step is omitted, never shown as done", () => {
    expect(ids({ ...base, dispute: { status: 'RESOLVED', arbiterId: 'a' }, paymentMarkedAt: null })).not.toContain('paymentSent')
  })
  it("a payment pending trade with a dispute record is not touched (only the closed one drops the step)", () => {
    expect(ids({ ...base, tradeStatus: 'ACTIVE', escrowStatus: 'PAYMENT_PENDING', completedAt: null, dispute: { status: 'OPENED', arbiterId: 'a' } })).toContain('paymentSent')
  })
})

describe("the amounts strip does not promise a payout once a dispute exists", () => {
  it("with a dispute the 'you receive' label is replaced by the neutral trade value", () => {
    expect(receiveLabelKey(true)).toBe('trade.amounts.tradeValue')
    expect(t(receiveLabelKey(true))).not.toBe(t('trade.amounts.youReceive'))
    expect(receiveLabelKey(false)).toBe('trade.amounts.youReceive')
  })
  it("the trade page uses it for the seller strip, and the buyer's asset line has its own label (5g)", () => {
    const src = readFileSync(join(__dirname, '../src/pages/Trade.tsx'), 'utf8')
    expect(src.match(/receiveLabelKey\(!!dispute\)/g)).toHaveLength(1)
    expect(src.match(/assetLabelKey\(!!dispute\)/g)).toHaveLength(1)
    expect(src).not.toMatch(/label: t\('trade\.amounts\.youReceive'\)/)
  })
})

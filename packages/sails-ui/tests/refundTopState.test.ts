import { deriveTradeState, type TradeStateInput } from '../src/lib/tradeState'
import { markPaymentOpen, payGate, refundAgreement, type Gen2Next } from '../src/lib/gen2Steps'
import { t } from '../src/i18n'
import { readFileSync } from 'fs'
import { join } from 'path'

// With the refund already recorded nobody is guided to pay or to mark a payment; an unknown node state shows no payment details and claims nothing.
const base = (isBuyer: boolean, patch: Partial<TradeStateInput> = {}): TradeStateInput => ({
  tradeStatus: 'ACTIVE', escrowStatus: 'FUNDS_LOCKED', signingRoundKind: null, isBuyer, isSeller: !isBuyer,
  createdAt: '2026-11-01T09:00:00.000Z', escrowCreatedAt: '2026-11-01T09:30:00.000Z', lockedAt: '2026-11-01T10:00:00.000Z',
  completedAt: null, cancelledAt: null, releaseInPanel: true, ...patch,
})
const NEXTS: Gen2Next[] = ['wait-for-confirmations', 'wait-for-spend', 'wait-for-payment', 'sign-spend', 'mark-payment', 'wait-for-other-destination', 'done']
const PAY_WORDS = /pagu|pay|Ainda não pague|marcar o pagamento|endereço de recebimento do vendedor/i

describe("refund recorded in locked funds: nobody is guided to pay or to mark a payment", () => {
  it("buyer: whatever the node's next step says, the pay gate is 'refund' and the mark is not offered", () => {
    for (const next of NEXTS) {
      expect(payGate('BUYER', 'FUNDS_LOCKED', next, 'none', false, true)).toBe('refund')
      expect(markPaymentOpen(next, 'BUYER', 'none', false, true)).toBe(false)
    }
    // Without the recorded refund the same next step keeps its own rule.
    expect(payGate('BUYER', 'FUNDS_LOCKED', 'mark-payment', 'none', false, false)).toBe('open')
    expect(markPaymentOpen('mark-payment', 'BUYER', 'none', false, false)).toBe(true)
  })
  it("buyer: headline is the refund request, payment details hidden", () => {
    const s = deriveTradeState(base(true, { payGate: payGate('BUYER', 'FUNDS_LOCKED', 'wait-for-confirmations', 'none', false, true), refundRecorded: true }))
    expect(s.action.title).toBe(t('escrow.action.refundRequested.title'))
    expect(s.instructions).toBe('hidden')
    expect(s.action.primary).toBeUndefined()
    expect(s.action.title).not.toMatch(PAY_WORDS)
  })
  it("seller: headline waits for nobody's payment, no payment words, no primary action", () => {
    const s = deriveTradeState(base(false, { refundRecorded: true }))
    expect(s.action.title).toBe(t('escrow.gen2.wait'))
    expect(s.action.description).toBe('')
    expect(`${s.action.title} ${s.action.description}`).not.toMatch(PAY_WORDS)
    expect(s.action.primary).toBeUndefined()
    // Control: without the recorded refund the seller still waits for the payment mark.
    expect(deriveTradeState(base(false)).action.title).toBe(t('escrow.action.waitMarkPaid.title'))
  })
  it("the signed refund with the node's block null is the same state for the buyer (the screen finding)", () => {
    const agreement = refundAgreement('FUNDS_LOCKED', 'BUYER', { next: 'wait-for-confirmations', signed: [{ kind: 'REFUND' }], pending: [] }, null)
    expect(payGate('BUYER', 'FUNDS_LOCKED', 'wait-for-confirmations', agreement)).toBe('refund')
  })
})

describe("unknown node state: no payment details, no claim of sending", () => {
  it("buyer: a defined but unknown next step fails closed with the neutral line", () => {
    for (const next of ['wait-for-confirmations', 'wait-for-spend', 'sign-spend', 'done', 'wait-for-payment'] as Gen2Next[]) {
      const gate = payGate('BUYER', 'FUNDS_LOCKED', next)
      expect(gate).toBe('wait')
      const s = deriveTradeState(base(true, { payGate: gate }))
      expect(s.instructions).toBe('hidden')
      expect(s.action.title).toBe(t('escrow.gen2.wait'))
      expect(s.action.title).not.toBe(t('escrow.action.waitDestination.title'))
      expect(s.action.description).toBe('')
      expect(s.action.primary).toBeUndefined()
    }
  })
  it("buyer: the node's answer still missing hides the details too", () => {
    expect(deriveTradeState(base(true, { payGate: 'loading' })).instructions).toBe('hidden')
    expect(deriveTradeState(base(true, { payGate: payGate('BUYER', 'FUNDS_LOCKED', undefined) })).instructions).toBe('hidden')
  })
  it("no neutral or refund text claims the transaction was sent", () => {
    for (const key of ['escrow.gen2.wait', 'escrow.action.refundRequested.title', 'escrow.gen2.spend.recordedBuyerRefund', 'escrow.gen2.spend.unavailableBuyerRefund'] as const) {
      expect(t(key)).not.toMatch(/foi enviada|Transação enviada|Devolução enviada/)
    }
  })
})

describe("wiring in the panel and the page", () => {
  const panel = readFileSync(join(__dirname, '../src/components/trade/Gen2EscrowPanel.tsx'), 'utf8')
  const page = readFileSync(join(__dirname, '../src/pages/Trade.tsx'), 'utf8')
  it("the stored refund spend feeds the gate, the mark and the page", () => {
    expect(panel).toContain("steps.status === 'FUNDS_LOCKED' && !!steps.spend")
    expect(panel).toContain('agreement, proceed, refundRecorded)')
    expect(panel).toContain('markPaymentOpen(next, role, agreement, proceed, refundRecorded)')
    expect(page).toContain('refundRecorded: gen2RefundRecorded')
  })
})

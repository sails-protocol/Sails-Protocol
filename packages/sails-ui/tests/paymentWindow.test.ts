import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { t } from '../src/i18n'
import { gen2View, markPaymentOpen, payGate, refundHeld, type Gen2Steps } from '../src/lib/gen2Steps'
import { isFinalRoundRefusal, roundFailureText } from '../src/lib/roundFailure'
import { deriveTradeState, type TradeStateInput } from '../src/lib/tradeState'

// The node's own answer (steps.allowed) decides whether the buyer is guided to pay: its next step stays 'mark-payment'
// after the payment window ends, so that a buyer who already paid can still say so.
const buyer = (payGateValue: TradeStateInput['payGate']): TradeStateInput => ({
  tradeStatus: 'ACTIVE', escrowStatus: 'FUNDS_LOCKED', signingRoundKind: null, isBuyer: true, isSeller: false,
  createdAt: '2026-11-01T09:00:00.000Z', escrowCreatedAt: '2026-11-01T09:30:00.000Z', lockedAt: '2026-11-01T10:00:00.000Z',
  completedAt: null, cancelledAt: null, releaseInPanel: true, payGate: payGateValue,
})

describe('the node says not to pay now (canPay false)', () => {
  it("hides the payment details and says not to pay, with the same next step", () => {
    const gate = payGate('BUYER', 'FUNDS_LOCKED', 'mark-payment', 'none', false, false, false)
    expect(gate).toBe('hold')
    const s = deriveTradeState(buyer(gate))
    expect(s.instructions).toBe('hidden')
    expect(s.action).toMatchObject({ tone: 'attention', title: t('escrow.action.payHold.title'), description: t('escrow.action.payHold.description'), canDispute: true })
    expect(s.action.primary).toBeUndefined()
  })
  it("a refund request does not bring the details back, whether or not the buyer had chosen to follow with the payment", () => {
    for (const chose of [false, true]) expect(payGate('BUYER', 'FUNDS_LOCKED', 'sign-spend', 'decide', chose, false, false)).toBe('hold')
    expect(payGate('BUYER', 'FUNDS_LOCKED', 'sign-spend', 'decide', false, false, true)).toBe('choose')
    expect(markPaymentOpen('sign-spend', 'BUYER', 'decide', true)).toBe(true) // a buyer who already paid still marks it
  })
  it("while the node allows it, or does not send the field, the details show as before", () => {
    for (const canPay of [true, undefined]) {
      const gate = payGate('BUYER', 'FUNDS_LOCKED', 'mark-payment', 'none', false, false, canPay)
      expect(gate).toBe('open')
      expect(deriveTradeState(buyer(gate)).instructions).toBe('active')
      expect(payGate('BUYER', 'FUNDS_LOCKED', 'sign-spend', 'decide', true, false, canPay)).toBe('open')
    }
  })
  it("says nothing new to the seller, after the mark, or where a more specific reason already holds the buyer", () => {
    expect(payGate('SELLER', 'FUNDS_LOCKED', 'wait-for-payment', 'none', false, false, false)).toBe('open')
    expect(payGate('BUYER', 'PAYMENT_PENDING', 'wait-for-spend', 'none', false, false, false)).toBe('open')
    expect(payGate('BUYER', 'FUNDS_LOCKED', 'authorize-destination', 'none', false, false, false)).toBe('mine')
    expect(payGate('BUYER', 'FUNDS_LOCKED', 'wait-for-other-destination', 'none', false, false, false)).toBe('other')
    expect(payGate('BUYER', 'FUNDS_LOCKED', 'mark-payment', 'buyer-signed', false, false, false)).toBe('refund')
    expect(payGate('BUYER', 'FUNDS_LOCKED', 'mark-payment', 'none', false, true, false)).toBe('refund')
  })
  it("the panel reads both answers from the node and the page passes the reason on", () => {
    const src = (f: string) => readFileSync(join(__dirname, '../src', f), 'utf8')
    expect(src('components/trade/Gen2EscrowPanel.tsx')).toContain('agreement, proceed, refundRecorded, steps?.allowed?.canPay, steps?.allowed?.canMark)')
    expect(src('components/trade/Gen2EscrowPanel.tsx')).toContain('markPaymentOpen(next, role, agreement, proceed, refundRecorded) && !markRefused && !payShut && (')
    // With a refund request open and no payment allowed, the panel offers the mark and not 'follow with the payment'.
    expect(src('components/trade/Gen2EscrowPanel.tsx')).toContain('const proceed = chosePayment || payHeld')
    expect(src('components/trade/Gen2EscrowPanel.tsx')).toContain('{!payHeld && !refundWaiting && <Button variant="outline" loading={checkingPay} onClick={() => void followWithPayment()}')
    expect(src('pages/Trade.tsx')).toContain("payOnHold={state.instructions === 'hidden' && ['hold', 'blocked', 'unproven', 'refundSigned', 'signedByMe'].includes(gen2PayGate)}")
    expect(src('components/trade/PaymentInstructions.tsx')).toContain("payOnHold ? 'trade.payment.hiddenOnHold'")
  })
})

describe("the seller's refund signature while the buyer can still pay", () => {
  const refused = Object.assign(new Error('The node said no, in English'), { code: 'GEN2_PAYMENT_WINDOW_OPEN', statusCode: 409 })
  it("says why and what comes next, not 'try again'; the answer is not one that can never be accepted", () => {
    expect(roundFailureText(refused)).toBe(t('escrow.error.paymentWindowOpen'))
    expect(roundFailureText(refused)).not.toBe(t('escrow.gen2.sendFailed'))
    expect(isFinalRoundRefusal(refused)).toBe(false)
  })
})

describe("the seller's refund by agreement, only when the node allows it", () => {
  const deadlines = { windowEndsAt: '2026-11-01T10:30:00.000Z', windowOpen: true }
  it("while the buyer can still pay it is held back, with the end of that window", () => {
    expect(refundHeld('offer', { canRequestRefund: false, canSignRefund: false }, deadlines)).toEqual({ until: deadlines.windowEndsAt })
    expect(refundHeld('continue', { canRequestRefund: false, canSignRefund: false }, deadlines)).toEqual({ until: deadlines.windowEndsAt })
  })
  it("another reason of the node holds it back without a date", () => {
    expect(refundHeld('offer', { canRequestRefund: false }, { ...deadlines, windowOpen: false })).toBe('now')
    expect(refundHeld('offer', { canRequestRefund: false }, null)).toBe('now')
  })
  it("allowed, or a node that does not send the field: offered as before; signing follows its own answer", () => {
    expect(refundHeld('offer', { canRequestRefund: true }, { ...deadlines, windowOpen: false })).toBeNull()
    expect(refundHeld('offer', undefined, undefined)).toBeNull()
    expect(refundHeld('continue', { canRequestRefund: false, canSignRefund: true }, deadlines)).toBeNull() // the buyer signed first
    expect(refundHeld('decide', { canRequestRefund: false, canSignRefund: false }, deadlines)).toBeNull() // never the buyer's own choice
  })
  it("the panel keeps both buttons in place, off, with the reason tied to them", () => {
    const panel = readFileSync(join(__dirname, '../src/components/trade/Gen2EscrowPanel.tsx'), 'utf8')
    expect(panel).toContain('refundHeld(shownAgreement, steps?.allowed, steps?.deadlines)')
    expect(panel.match(/disabled=\{!!held\} aria-describedby=\{held \?/g)).toHaveLength(2)
  })
})

describe('the deposit address once the deposit was seen', () => {
  const deposit = { address: 'bcrt1ptest', amount: '0.001', asset: 'BTC' }
  const steps = (patch: Partial<Gen2Steps>): Gen2Steps => ({ status: 'CREATED', policyReady: true, deposit, funded: null, spend: null, roles: [{ role: 'SELLER', next: 'wait-for-funding' }, { role: 'BUYER', next: 'wait-for-funding' }], ...patch })
  it("goes away with the amount as soon as the agreed value is seen, confirmed or not, and the seller reads not to send again", () => {
    for (const depositObserved of ['detected', 'confirmed'] as const) {
      expect(gen2View(steps({ depositObserved }), 'SELLER', null, 0)).toMatchObject({ depositTo: null, doNotResend: true })
      expect(gen2View(steps({ depositObserved }), 'BUYER', null, 0)).toMatchObject({ depositTo: null, doNotResend: false })
    }
  })
  it("stays while nothing was seen, and another value (dust, for example) does not take it away", () => {
    for (const patch of [{}, { depositObserved: null }, { depositMismatch: { expectedSats: '100000', seenSats: ['600'] } }]) {
      expect(gen2View(steps(patch), 'SELLER', null, 0)).toMatchObject({ depositTo: deposit, doNotResend: false })
    }
  })
  it("after the deposit is registered the notice is gone", () => {
    expect(gen2View(steps({ funded: { txid: 'a'.repeat(64), vout: 0 }, depositObserved: 'confirmed' }), 'SELLER', null, 0)).toMatchObject({ depositTo: null, doNotResend: false })
  })
  it("a failed read of the address hides the address and the amount and tells each party its own text, whatever else the answer carries", () => {
    for (const patch of [{}, { depositObserved: null }, { depositRefusal: { code: 'FUNDING_CLOSED', details: null }, deposit: null }] as Partial<Gen2Steps>[]) {
      const failed = steps({ ...patch, depositCheckUnavailable: true })
      expect(gen2View(failed, 'SELLER', null, 0)).toMatchObject({ depositTo: null, doNotResend: false, depositNotChecked: 'seller' })
      expect(gen2View(failed, 'BUYER', null, 0)).toMatchObject({ depositTo: null, doNotResend: false, depositNotChecked: 'buyer' })
      expect(gen2View(failed, 'ARBITER_1', null, 0)).toMatchObject({ depositTo: null, depositUnknown: true, depositNotChecked: 'other' })
    }
  })
  it("a read that worked, or a node without the field, keeps the screen as it was: the address when nothing was seen, the notice when it was", () => {
    for (const patch of [{ depositCheckUnavailable: false }, {}]) {
      expect(gen2View(steps(patch), 'SELLER', null, 0)).toMatchObject({ depositTo: deposit, depositNotChecked: null })
      expect(gen2View(steps({ ...patch, depositObserved: 'detected' }), 'SELLER', null, 0)).toMatchObject({ depositTo: null, doNotResend: true, depositNotChecked: null })
    }
    expect(gen2View(steps({ funded: { txid: 'a'.repeat(64), vout: 0 }, depositCheckUnavailable: true }), 'SELLER', null, 0)).toMatchObject({ depositNotChecked: null }) // bound: depositChain speaks
    expect(gen2View(steps({ depositObserved: 'detected', depositCheckUnavailable: true }), 'SELLER', null, 0)).toMatchObject({ depositTo: null, doNotResend: true, depositNotChecked: null }) // seen in this same answer: one notice, not two
  })
  it("the panel gives the failed read to the deposit line and shows each party its text", () => {
    const panel = readFileSync(join(__dirname, '../src/components/trade/Gen2EscrowPanel.tsx'), 'utf8')
    expect(panel).toContain('depositLine(view.deposit, steps.depositObserved, view.depositUnknown)')
    expect(panel).toContain('{view.depositNotChecked && <Alert tone="warning" live>{t(`escrow.gen2.deposit.notChecked.${view.depositNotChecked}`)}</Alert>}')
    expect(t('escrow.gen2.deposit.notChecked.seller')).toMatch(/Não envie agora.*não envie de novo/)
    expect(t('escrow.gen2.deposit.notChecked.buyer')).toMatch(/Não faça o pagamento agora/)
  })
  it("the panel shows the notice", () => {
    expect(readFileSync(join(__dirname, '../src/components/trade/Gen2EscrowPanel.tsx'), 'utf8')).toContain("view.doNotResend && <Alert tone=\"info\">{t('escrow.gen2.deposit.doNotResend')}")
  })
})

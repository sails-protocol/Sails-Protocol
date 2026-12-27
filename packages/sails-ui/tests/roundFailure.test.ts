import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { t } from '../src/i18n'
import { isFinalRoundRefusal, isKnownRoundRefusal, roundFailureText } from '../src/lib/roundFailure'

const refusal = (code: string) => Object.assign(new Error('The node said no, in English'), { code, statusCode: 409 })

describe("back from the signer: why the node refused the answer", () => {
  it("a refund signature refused after the payment was marked says the reason by its code, not the generic line", () => {
    const text = roundFailureText(refusal('GEN2_REFUND_SIGNATURE_NOT_RECORDED'))
    expect(text).toBe(t('escrow.error.refundNotRecorded'))
    expect(text).not.toBe(t('escrow.gen2.sendFailed'))
  })
  it("a buyer who already signed the refund gets the reason for that code", () => {
    expect(roundFailureText(refusal('GEN2_REFUND_SIGNED_BY_BUYER'))).toBe(t('escrow.error.refundSignedByBuyer'))
  })
  it("a missing payout address gets its own reason", () => {
    expect(roundFailureText(refusal('GEN2_PAYOUT_ADDRESSES_REQUIRED'))).toBe(t('escrow.error.payoutAddressesRequired'))
  })
  it("the generic line stays only for a refusal with no known code, and never prints the node's English text", () => {
    for (const e of [refusal('SOMETHING_NEW'), new Error('boom'), null, undefined]) {
      expect(roundFailureText(e)).toBe(t('escrow.gen2.sendFailed'))
    }
  })
  it("no reply, or a failure of the node itself, never says that nothing changed: the answer may be recorded", () => {
    const lost = [Object.assign(new Error('Network request failed'), { code: 'TRANSPORT_ERROR', statusCode: 0 }), Object.assign(new Error('x'), { code: 'INTERNAL_ERROR', statusCode: 500 })]
    for (const e of lost) {
      expect(roundFailureText(e)).toBe(t('escrow.gen2.sendUnconfirmed'))
      expect(isFinalRoundRefusal(e)).toBe(false) // the answer stays in the tab, to be sent again
    }
    expect(t('escrow.gen2.sendUnconfirmed')).not.toMatch(/nada foi alterado/i)
    expect(roundFailureText(Object.assign(new Error('x'), { code: 'GEN2_SPEND_RECORDED', statusCode: 500 }))).toBe(t('escrow.gen2.spend.recorded')) // a known code still decides
  })
  it("only the two refund refusals end the answer for good", () => {
    expect(isFinalRoundRefusal(refusal('GEN2_REFUND_SIGNATURE_NOT_RECORDED'))).toBe(true)
    expect(isFinalRoundRefusal(refusal('GEN2_REFUND_SIGNED_BY_BUYER'))).toBe(true)
    expect(isFinalRoundRefusal(refusal('GEN2_PAYOUT_ADDRESSES_REQUIRED'))).toBe(false)
    expect(isKnownRoundRefusal(refusal('GEN2_PAYOUT_ADDRESSES_REQUIRED'))).toBe(true)
    expect(isKnownRoundRefusal(refusal('SOMETHING_NEW'))).toBe(false)
  })
  it("the panel uses it, shows it as a live alert and moves the focus to it", () => {
    const src = readFileSync(join(__dirname, '../src/components/trade/Gen2EscrowPanel.tsx'), 'utf8')
    expect(src).toContain('roundFailureText(failure, ')
    expect(src).toContain('messageRef.current?.focus()')
    expect(src).not.toContain("setMessage(t('escrow.gen2.sendFailed'))")
    expect(src).toMatch(/<Alert tone=\{message === t\('escrow.gen2.checkUnavailable'\) \? 'warning' : 'danger'\} live>/)
  })
})

describe("the panel keeps itself current while visible", () => {
  it("polls every 10 s (see pollingRateLimit.test.ts), only when the tab is visible, and again on focus and visibility", () => {
    const src = readFileSync(join(__dirname, '../src/components/trade/Gen2EscrowPanel.tsx'), 'utf8')
    expect(src).toContain('export const REFRESH_MS = 10_000')
    expect(src).toContain('intervalMs: REFRESH_MS')
    const poll = readFileSync(join(__dirname, '../src/lib/polling.ts'), 'utf8')
    expect(poll).toContain('hidden: () => document.hidden')
    expect(poll).toContain("addEventListener('visibilitychange', fn)")
    expect(poll).toContain("addEventListener('focus', fn)")
  })
})

describe("the optional recovery notice never hides the receiving address", () => {
  it("the address field and its button stay while the notice is on", () => {
    const src = readFileSync(join(__dirname, '../src/components/trade/Gen2EscrowPanel.tsx'), 'utf8')
    expect(src).toContain("{kind === 'destination' && (")
    expect(src).toContain("(!promptOn || kind === 'destination')")
  })
})

describe("the external-signing panel stands beside a loaded dispute", () => {
  it("Trade.tsx builds the panel once and shows it with the action card and, when that card is skipped, beside the dispute panel", () => {
    const src = readFileSync(join(__dirname, '../src/pages/Trade.tsx'), 'utf8')
    expect(src.match(/<Gen2EscrowPanel /g)).toHaveLength(1)
    expect(src).toContain('{gen2Panel}')
    expect(src).toContain('{!actionCardShown && gen2Panel}')
  })
  it("a DISPUTED escrow whose node says request-spend opens the spend step, naming only its kind (the node picks the ruling's path)", () => {
    const { spendStepOpen, spendSelection } = require('../src/lib/gen2Steps')
    expect(spendStepOpen('DISPUTED', 'request-spend', 0)).toBe(true)
    expect(spendStepOpen('DISPUTED', 'wait-for-spend', 0)).toBe(false) // the loser: wait, no button
    expect(spendSelection({ kind: 'REFUND', path: 'SELLER_WITH_QUORUM' })).toStrictEqual({ kind: 'REFUND' })
  })
})

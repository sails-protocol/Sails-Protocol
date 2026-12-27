import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { t } from '../src/i18n'

const src = (f: string) => readFileSync(join(__dirname, '../src', f), 'utf8')

describe("payment instructions hidden while a refund request is open", () => {
  it("the buyer who has not signed is told they are deciding, not that they signed", () => {
    expect(t('trade.payment.hiddenUntilRefundChoose')).not.toBe(t('trade.payment.hiddenUntilRefundDecided'))
    expect(t('trade.payment.hiddenUntilRefundChoose')).not.toMatch(/assinou/)
    expect(t('trade.payment.hiddenUntilRefundDecided')).toMatch(/assinou/)
  })
  it("'you signed' is shown only when the node says the buyer signed; 'choose' (a plan open, nothing signed) gets the other line", () => {
    const page = src('pages/Trade.tsx')
    expect(page).toContain("waitingForRefund={state.instructions === 'hidden' && gen2PayGate === 'refund'}")
    expect(page).toContain("choosingRefund={state.instructions === 'hidden' && gen2PayGate === 'choose'}")
    expect(src('components/trade/PaymentInstructions.tsx')).toContain("choosingRefund ? 'trade.payment.hiddenUntilRefundChoose'")
  })
})

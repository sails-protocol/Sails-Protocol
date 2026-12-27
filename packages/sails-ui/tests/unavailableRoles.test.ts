import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { CATALOGS, NEEDS_NATIVE_REVIEW } from '../src/i18n/catalog'

const panel = readFileSync(join(__dirname, '../src/components/trade/Gen2EscrowPanel.tsx'), 'utf8')
const LOCALES = ['pt-BR', 'en', 'es', 'fr', 'de'] as const
const SELLER = 'escrow.gen2.spend.unavailable'
const BUYER = 'escrow.gen2.spend.unavailableBuyer'
const text = (l: (typeof LOCALES)[number], k: string) => (CATALOGS[l] as Record<string, string>)[k]
const ORDERS = /reenvi|resend|re-send|renvoy|erneut senden|noch einmal|nichts .* senden|outro pagamento|another payment|otro pago|autre paiement|erneut zahl|repita|repeat|repitas|répétez|wiederhole/i
const RESEND = /reenvi|resend|renvoy|erneut senden|noch einmal/i
const FIAT_CONFIRMED = /confirm\w* (o |the |el |le |das )?(pagamento|payment|pago|paiement|zahlung)|sails confirm|fiat/i

describe('network unavailable: no resend order, buyer-only payment warning', () => {
  it('no language tells anyone to resend or pay again, except the buyer text asking not to repeat the payment', () => {
    for (const l of LOCALES) {
      expect(text(l, SELLER)).not.toMatch(ORDERS)
      expect(text(l, BUYER)).not.toMatch(RESEND)
      expect(text(l, BUYER).startsWith(text(l, SELLER) + ' ')).toBe(true)
    }
  })

  it("buyer text is the state-2 buyer sentence, word for word, in every language", () => {
    for (const l of LOCALES) {
      const sentence = text(l, 'escrow.gen2.spend.recordedBuyer').slice(text(l, 'escrow.gen2.spend.recorded').length + 1)
      expect(text(l, BUYER).endsWith(sentence)).toBe(true)
    }
    expect(text('pt-BR', BUYER)).toContain('Não repita o pagamento enquanto o envio não estiver confirmado.')
  })

  it('the seller text never orders a payment and nothing says Sails confirmed fiat', () => {
    for (const l of LOCALES) {
      expect(text(l, SELLER)).not.toMatch(/pag|pay|pago|paie|zahl/i)
      for (const k of [SELLER, BUYER]) expect(text(l, k)).not.toMatch(FIAT_CONFIRMED)
    }
  })

  it('only the buyer role gets the buyer key, on both screens that show the state', () => {
    expect(panel).toContain("role === 'BUYER' ? 'escrow.gen2.spend.unavailableBuyer' : 'escrow.gen2.spend.unavailable'")
    expect(panel).toContain("view.release === 'unavailable' ? t(unavailableKey)")
    expect(panel).toContain("t(view.buyerRefund ? 'escrow.gen2.spend.unavailableBuyerRefund' : unavailableKey)")
    expect(panel).not.toMatch(/t\('escrow\.gen2\.spend\.unavailable'\)/)
  })

  it('en/es/fr/de stay on the native review list', () => {
    const review = NEEDS_NATIVE_REVIEW.money as string[]
    expect(review).toContain(SELLER)
    expect(review).toContain(BUYER)
  })
})

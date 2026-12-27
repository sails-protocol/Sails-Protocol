import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { t } from '../src/i18n'
import { setLocalePreference } from '../src/lib/locale'
import { errorMessage } from '../src/lib/errors'
import { gen2View, type Gen2Steps } from '../src/lib/gen2Steps'
import { isFinalRoundRefusal, isKnownRoundRefusal, roundFailureText } from '../src/lib/roundFailure'

// The three states of the spend and the two refusal codes. "Sent" only with the node's own sighting (spend.seen).
const refusal = (code: string) => Object.assign(new Error('The node said no, in English'), { code, statusCode: 409 })
const steps = (over: Partial<Gen2Steps> = {}): Gen2Steps => ({
  status: 'PAYMENT_PENDING', policyReady: true, funded: { txid: 'f', vout: 0 }, roles: [{ role: 'SELLER', next: 'wait-for-confirmations' }],
  spend: { txid: 'r' }, release: { state: 'broadcast', txid: 'r', confirmations: 2, required: 3 }, ...over,
})
const view = (s: Gen2Steps) => gen2View(s, 'SELLER', null, 0)
const panel = readFileSync(join(__dirname, '../src/components/trade/Gen2EscrowPanel.tsx'), 'utf8')
const LOCALES = ['pt-BR', 'en', 'es', 'fr', 'de'] as const
const KEYS = ['escrow.gen2.spend.recordedBuyerRefund', 'escrow.gen2.spend.unavailableBuyerRefund', 'escrow.gen2.spend.recorded', 'escrow.gen2.spend.unavailable', 'escrow.error.spendAlreadySent', 'escrow.gen2.spend.report'] as const

describe("the spend has three states, and only the node's sighting says 'sent'", () => {
  it("stored for sending, not seen (state 2): 'recorded', no progress, no 'sent', even with release.state = broadcast", () => {
    for (const spend of [{ txid: 'r', seen: false }, { txid: 'r' }]) {
      const v = view(steps({ spend }))
      expect([v.release, v.releaseProgress, v.releaseFinalizing]).toEqual(['recorded', null, false])
    }
  })
  it("seen on the network (state 3): 'sent', with the count", () => {
    const v = view(steps({ spend: { txid: 'r', seen: true } }))
    expect([v.release, v.releaseProgress]).toEqual(['sent', { confirmations: 2, required: 3 }])
  })
  it("the network could not be read: 'unavailable', never 'sent'", () => {
    const v = view(steps({ spend: { txid: 'r', seen: false, unavailable: true } }))
    expect([v.release, v.releaseProgress]).toEqual(['unavailable', null])
  })
  it("a spend that is not the release (refund, ruling) is worded as sent only when seen", () => {
    const refund = (spend: NonNullable<Gen2Steps['spend']>) => view(steps({ status: 'FUNDS_LOCKED', spend })).otherSpend
    expect([refund({ txid: 'r', seen: true }), refund({ txid: 'r' }), refund({ txid: 'r', unavailable: true })]).toEqual(['refund', 'recorded', 'unavailable'])
    expect(view(steps({ status: 'DISPUTED', spend: { txid: 'r', seen: true } })).otherSpend).toBe('other')
    expect(view(steps({ status: 'DISPUTED', spend: { txid: 'r', seen: false }, release: undefined })).otherSpend).toBe('recorded')
  })
  it("M1: the release counted to the end on the node's side but not seen is never 'sent', 'finalizing' or a count (with and without 'unavailable')", () => {
    const done = { state: 'confirmed' as const, txid: 'r', confirmations: 3, required: 3 }
    const a = view(steps({ spend: { txid: 'r', seen: false, unavailable: true }, release: done }))
    const b = view(steps({ spend: { txid: 'r', seen: false }, release: done }))
    expect([a.release, a.releaseProgress, a.releaseFinalizing]).toEqual(['unavailable', null, false])
    expect([b.release, b.releaseProgress, b.releaseFinalizing]).toEqual(['recorded', null, false])
  })
  it("M1: a refund (FUNDS_LOCKED) with a network count but no sighting shows no count and is not 'refund sent'", () => {
    const rel = { state: 'broadcast' as const, txid: 'r', confirmations: 2, required: 3 }
    const v = view(steps({ status: 'FUNDS_LOCKED', spend: { txid: 'r', seen: false }, release: rel }))
    expect([v.otherSpend, v.otherSpendProgress, v.release]).toEqual(['recorded', null, 'none'])
    const w = view(steps({ status: 'FUNDS_LOCKED', spend: { txid: 'r', seen: true }, release: rel }))
    expect([w.otherSpend, w.otherSpendProgress]).toEqual(['refund', { confirmations: 2, required: 3 }])
  })
  it("either party looking at a refund spend of locked funds does not read 'do not pay again' (nobody pays in a refund); the release keeps it", () => {
    const refund = steps({ status: 'FUNDS_LOCKED', spend: { txid: 'r', seen: false } })
    expect(gen2View(refund, 'BUYER', null, 0).buyerRefund).toBe(true)
    expect(gen2View(refund, 'SELLER', null, 0).buyerRefund).toBe(true) // nobody pays in a refund: the seller reads the neutral text too
    expect(gen2View(steps({ spend: { txid: 'r', seen: false } }), 'BUYER', null, 0).buyerRefund).toBe(false)
    expect(panel).toContain("t(view.buyerRefund ? 'escrow.gen2.spend.recordedBuyerRefund' : recordedKey)")
    expect(panel).toContain("t(view.buyerRefund ? 'escrow.gen2.spend.unavailableBuyerRefund' : unavailableKey)")
    for (const loc of LOCALES) {
      setLocalePreference(loc)
      // The unavailable text no longer carries an order; only the buyer's variant adds the "do not repeat the payment" sentence.
      const k = 'escrow.gen2.spend.unavailableBuyerRefund'
      expect(t('escrow.gen2.spend.unavailable')).toBe(t(k))
      expect(t('escrow.gen2.spend.unavailableBuyer').startsWith(t(k) + ' ')).toBe(true)
      expect(t('escrow.gen2.spend.recorded')).toBe(t('escrow.gen2.spend.recordedBuyerRefund'))
    }
    setLocalePreference('pt-BR')
  })
  it("the release closed by the node stays 'confirmed'", () => {
    const v = view(steps({ status: 'COMPLETED', spend: { txid: 'r', seen: true }, release: { state: 'confirmed', txid: 'r', confirmations: 3, required: 3 } }))
    expect(v.release).toBe('confirmed')
  })
  it("the panel tells the page the release is sent only from spend.seen, never from a stored spend or release.state", () => {
    const line = panel.split('\n').find((l) => l.includes('const sent = '))!
    expect(line).toContain("steps.spend?.seen === true")
    expect(line).not.toMatch(/broadcast|\.spend \|\||!!steps\.spend/)
  })
  it("the panel shows the uncertain texts, hides the txid until seen, and always shows the report channel", () => {
    expect(panel).toContain("view.release === 'recorded' ? t(recordedKey)")
    expect(panel).toContain("view.release === 'unavailable' ? t(unavailableKey)")
    expect(panel).toContain("(view.release === 'sent' || view.release === 'confirmed') && view.txids.release")
    expect(panel).toContain('<SpendReportChannel />')
  })
})

describe("the refused mark and the refused dispute say what the node knows", () => {
  it("mark refused because the full spend is stored, not seen: the state-2 text, never 'sent'", () => {
    expect(errorMessage(refusal('GEN2_SPEND_RECORDED'), 'x')).toBe(t('escrow.gen2.spend.recorded'))
    expect(roundFailureText(refusal('GEN2_SPEND_RECORDED'))).toBe(t('escrow.gen2.spend.recorded'))
    expect(errorMessage(refusal('GEN2_SPEND_RECORDED'), 'x', false)).not.toBe(t('escrow.error.spendAlreadySent'))
  })
  it("the same refusal with the last read showing spend.seen: the state-3 text", () => {
    expect(errorMessage(refusal('GEN2_SPEND_RECORDED'), 'x', true)).toBe(t('escrow.error.spendAlreadySent'))
    expect(roundFailureText(refusal('GEN2_SPEND_RECORDED'), true)).toBe(t('escrow.error.spendAlreadySent'))
  })
  it("a dispute refused because the spend was already sent: the state-3 text, by code, whatever the node's English says", () => {
    expect(errorMessage(refusal('GEN2_SPEND_ALREADY_SENT'), 'x')).toBe(t('escrow.error.spendAlreadySent'))
    expect(roundFailureText(refusal('GEN2_SPEND_ALREADY_SENT'))).toBe(t('escrow.error.spendAlreadySent'))
  })
  it("ALREADY_SENT ends the answer for good; RECORDED is known but does not", () => {
    expect([isFinalRoundRefusal(refusal('GEN2_SPEND_ALREADY_SENT')), isKnownRoundRefusal(refusal('GEN2_SPEND_ALREADY_SENT'))]).toEqual([true, true])
    expect([isFinalRoundRefusal(refusal('GEN2_SPEND_RECORDED')), isKnownRoundRefusal(refusal('GEN2_SPEND_RECORDED'))]).toEqual([false, true])
  })
  it("the page shows the report channel under those two refusals and feeds the sighting to its error text", () => {
    const page = readFileSync(join(__dirname, '../src/pages/Trade.tsx'), 'utf8')
    expect(page).toContain("errorMessage(err, t('trade.toast.actionFailed'), gen2SpendSeen)")
    expect(page).toContain('onSpendSeen={setGen2SpendSeen}')
    expect(page).toContain('<SpendReportChannel />')
  })
})

describe("the texts, in the five languages: no promise of reversal, no advice to pay or send again", () => {
  afterAll(() => setLocalePreference('pt-BR'))
  const texts = (loc: (typeof LOCALES)[number]) => { setLocalePreference(loc); return KEYS.map((k) => t(k)) }
  it.each(LOCALES)("%s: all four exist, differ from pt-BR outside pt-BR, and the French has no space before : ; ? !", (loc) => {
    const pt = texts('pt-BR')
    const own = texts(loc)
    own.forEach((text, i) => {
      expect(text).not.toBe(KEYS[i])
      if (loc !== 'pt-BR') expect(text).not.toBe(pt[i])
      if (loc === 'fr') expect(text).not.toMatch(/ [:;?!]/)
    })
  })
  it("pt-BR: the buyer texts say not to repeat the payment, the unavailable one never says resend, and never say 'enviada'; state 3 names the support channel and promises no reversal", () => {
    setLocalePreference('pt-BR')
    expect(t('escrow.gen2.spend.unavailableBuyer')).toContain('Não repita o pagamento enquanto o envio não estiver confirmado.')
    for (const k of ['escrow.gen2.spend.recorded', 'escrow.gen2.spend.recordedBuyer', 'escrow.gen2.spend.unavailable', 'escrow.gen2.spend.unavailableBuyer'] as const) {
      expect(t(k)).not.toMatch(/foi enviada|Transação enviada|Devolução enviada|Liberação enviada/)
    }
    expect(t('escrow.gen2.spend.unavailable')).toContain('não confirma nem descarta')
    const sent = t('escrow.error.spendAlreadySent')
    expect(sent).toContain('canal de suporte')
    expect(sent).toContain('não desfaz')
    expect(sent).not.toMatch(/revert|estorn|reembols|devolveremos/i)
  })
  it("state 2 claims no sending activity in any language: only 'prepared' and 'not confirmed yet'", () => {
    const TEXT: Record<string, string> = {
      'pt-BR': 'Transação preparada. Ainda não foi possível confirmar o envio.',
      en: 'Transaction prepared. Sending could not be confirmed yet.',
      es: 'Transacción preparada. Todavía no se pudo confirmar el envío.',
      fr: 'Transaction préparée. L’envoi n’a pas encore pu être confirmé.',
      de: 'Transaktion vorbereitet. Der Versand konnte noch nicht bestätigt werden.',
    }
    for (const loc of LOCALES) {
      setLocalePreference(loc)
      expect(t('escrow.gen2.spend.recordedBuyerRefund')).toBe(TEXT[loc])
      expect(t('escrow.gen2.spend.recorded')).toBe(TEXT[loc])
      expect(t('escrow.gen2.spend.recordedBuyer').startsWith(TEXT[loc] + ' ')).toBe(true)
      for (const k of ['escrow.gen2.spend.recorded', 'escrow.gen2.spend.recordedBuyer', 'escrow.gen2.spend.recordedBuyerRefund'] as const) {
        expect(t(k)).not.toMatch(/está sendo enviada|is being sent|se está enviando|en cours d’envoi|wird an das Netzwerk gesendet|reenvie|resend|reenvíes|renvoyez|nichts noch einmal|tente de novo|try again/i)
      }
      // The three states stay apart: recorded (prepared), unavailable (network unreadable), seen (the other keys).
      expect(t('escrow.gen2.spend.recorded')).not.toBe(t('escrow.gen2.spend.unavailable'))
      expect(t('escrow.gen2.spend.recordedBuyerRefund')).not.toBe(t('escrow.gen2.spend.unavailableBuyerRefund'))
    }
    setLocalePreference('pt-BR')
  })
  it("the buyer's recorded text adds only the buyer's sentence, the seller's and the refund's do not", () => {
    const BUYER: Record<string, string> = {
      'pt-BR': 'Não repita o pagamento enquanto o envio não estiver confirmado.',
      en: 'Do not repeat the payment until the sending is confirmed.',
      es: 'No repitas el pago hasta que se confirme el envío.',
      fr: 'Ne répétez pas le paiement tant que l’envoi n’est pas confirmé.',
      de: 'Wiederhole die Zahlung nicht, solange der Versand nicht bestätigt ist.',
    }
    for (const loc of LOCALES) {
      setLocalePreference(loc)
      expect(t('escrow.gen2.spend.recordedBuyer')).toBe(t('escrow.gen2.spend.recorded') + ' ' + BUYER[loc])
      expect(t('escrow.gen2.spend.recorded')).not.toContain(BUYER[loc])
      expect(t('escrow.gen2.spend.recordedBuyerRefund')).not.toContain(BUYER[loc])
      if (loc === 'fr') expect(t('escrow.gen2.spend.recordedBuyer')).not.toMatch(/ [:;?!]/)
    }
    setLocalePreference('pt-BR')
    // Wiring: only the BUYER role gets the buyer's key, in both lines (otherSpend and release); the refund-neutral key wins for a refund.
    expect(panel).toContain("const recordedKey = role === 'BUYER' ? 'escrow.gen2.spend.recordedBuyer' : 'escrow.gen2.spend.recorded'")
    // The refusal text (no role there) stays neutral.
    expect(readFileSync(join(__dirname, '../src/lib/errors.ts'), 'utf8')).toContain("if (code === 'GEN2_SPEND_RECORDED') return t('escrow.gen2.spend.recorded')")
  })
})

describe("one line of uncertainty, not two", () => {
  const nullCount = { state: 'broadcast' as const, txid: 'r', confirmations: null, required: 3 }
  it("a stored spend (not seen, network read) with a null count does not add 'could not check the network'", () => {
    const v = view(steps({ spend: { txid: 'r', seen: false, unavailable: false }, release: nullCount }))
    expect([v.release, v.chainCheckUnavailable]).toEqual(['recorded', false])
    expect(view(steps({ status: 'FUNDS_LOCKED', spend: { txid: 'r', seen: false }, release: nullCount })).chainCheckUnavailable).toBe(false)
  })
  it("an unreadable network says it once, through the 'unavailable' text only", () => {
    const v = view(steps({ spend: { txid: 'r', seen: false, unavailable: true }, release: nullCount }))
    expect([v.release, v.chainCheckUnavailable]).toEqual(['unavailable', false])
  })
  it("a spend the node saw, with no count, still says the count could not be read; so does the deposit count", () => {
    expect(view(steps({ spend: { txid: 'r', seen: true }, release: nullCount })).chainCheckUnavailable).toBe(true)
    expect(view(steps({ spend: null, release: undefined, depositChain: { confirmations: null, required: 3 } })).chainCheckUnavailable).toBe(true)
  })
})

describe("B4: buyerRefund is only the refund of a locked escrow", () => {
  it("false for the buyer when the escrow is DISPUTED or EXPIRED (the ruling or expiry spend: he may have paid)", () => {
    for (const status of ['DISPUTED', 'EXPIRED']) {
      expect(gen2View(steps({ status, spend: { txid: 'r', seen: false } }), 'BUYER', null, 0).buyerRefund).toBe(false)
    }
  })
})

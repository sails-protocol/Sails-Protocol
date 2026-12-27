import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { t } from '../src/i18n'
import trade from '../src/i18n/areas/trade'
import { setLocalePreference } from '../src/lib/locale'
import { PAYMENT_METHOD_CATEGORY } from '../src/lib/paymentMethodMeta'
import { isBankMethod, markPaidNoteKey, releaseCheckKeys } from '../src/lib/paymentCheck'
import { deriveCurrentAction } from '../src/lib/currentAction'

const src = (p: string) => readFileSync(join(__dirname, '..', p), 'utf8')
const LOCALES = ['pt-BR', 'en', 'es', 'fr', 'de'] as const
const BANK = ['PIX', 'TED', 'BANK_TRANSFER', 'BOLETO', 'BANCOLOMBIA', 'INTERAC', 'BIZUM']
const NOT_BANK = ['PAYPAL', 'MERCADO_PAGO', 'CASH', 'DEPIX', 'WISE', 'CREDIT_DEBIT_CARD', 'OTHER']
const NO_METHOD = [undefined, null, '', 'NOT_A_METHOD', 'toString', '__proto__', 'constructor']
const text = (keys: readonly string[]) => keys.map((k) => t(k as never)).join(' ')
// What a bank-only text says. A non-bank method must never read any of it.
const BANK_WORDS = /banco|extrato|bancári|conta no seu nome|SUA conta|SEU nome/i
// Sails never verifies the payment, the payer's identity or the account's owner.
const SAILS_VERIFIES = /Sails (verifica|confirma|garante|checa|valida)\b|Sails (checks|verifies|guarantees)\b/i

describe("section 2 texts: which method sees what", () => {
  beforeEach(() => setLocalePreference('pt-BR'))
  afterAll(() => setLocalePreference('pt-BR'))

  it("'bank' is the catalog's own category (PAYMENT_METHOD_CATEGORY === 'BANK'); anything unknown is not bank", () => {
    for (const m of Object.keys(PAYMENT_METHOD_CATEGORY)) expect(isBankMethod(m)).toBe(PAYMENT_METHOD_CATEGORY[m as keyof typeof PAYMENT_METHOD_CATEGORY] === 'BANK')
    for (const m of BANK) expect(isBankMethod(m)).toBe(true)
    for (const m of NOT_BANK) expect(isBankMethod(m)).toBe(false)
    for (const m of NO_METHOD) expect(isBankMethod(m as string | null | undefined)).toBe(false)
  })

  it("seller, before releasing: every method gets the general check; only bank methods get the bank lines", () => {
    for (const m of [...BANK, ...NOT_BANK, ...NO_METHOD] as Array<string | null | undefined>) {
      for (const panel of [false, true]) for (const canDispute of [false, true]) {
        const keys = releaseCheckKeys(m, { panel, canDispute })
        const body = text(keys)
        expect(keys[0]).toBe('trade.release.check.body')
        expect(body).toContain('Confira se você recebeu o valor combinado, pelo canal do próprio meio de pagamento.')
        expect(body).toContain('Imagem ou PDF de comprovante não substitui essa conferência')
        expect(body).toContain('o Sails não verifica o pagamento')
        expect(body).toContain('não libere e fale pelo canal da negociação')
        expect(keys.includes('trade.release.check.bank' as never)).toBe(isBankMethod(m))
        expect(keys.includes('trade.release.check.noUndo' as never)).toBe(panel)
        expect(keys.includes('trade.release.check.dispute' as never)).toBe(canDispute)
        if (isBankMethod(m)) expect(body).toContain('No banco, abra o aplicativo ou o extrato e confira se o valor combinado foi creditado na SUA conta.')
        else expect(body).not.toMatch(BANK_WORDS)
        expect(body).not.toMatch(SAILS_VERIFIES)
        if (panel) expect(body).toContain('o Sails não desfaz a liberação')
        if (canDispute) expect(body).toContain('você pode abrir uma disputa')
        else expect(body).not.toMatch(/disputa/)
      }
    }
  })

  it("buyer, next to 'marcar pagamento': 'só depois de pagar' for every method; 'conta no seu nome' only for bank methods", () => {
    for (const m of [...BANK, ...NOT_BANK, ...NO_METHOD] as Array<string | null | undefined>) {
      const line = t(markPaidNoteKey(m))
      expect(line).toContain('Marque só depois de pagar')
      if (isBankMethod(m)) expect(line).toBe('Marque só depois de pagar, e só se o pagamento saiu de uma conta no seu nome.')
      else { expect(line).toBe('Marque só depois de pagar.'); expect(line).not.toMatch(/conta|banco/i) }
    }
    expect(t('trade.confirm.markPaid.warnAccount')).toBe('Pague somente para os dados mostrados nesta tela.')
    expect(t('trade.confirm.release.warnAmount')).toBe('Libere somente se o valor combinado já foi recebido.')
  })

  it("the card descriptions no longer say 'conta' or 'transferência' (method-neutral)", () => {
    expect(t('escrow.action.release.description')).toBe('O comprador marcou o pagamento como enviado. Confira se recebeu o valor combinado antes de liberar. Em alguns escrows, a liberação só é concluída depois das assinaturas necessárias.')
    expect(t('escrow.action.markPaid.description')).toContain('Marque somente depois de pagar.')
    expect(t('escrow.action.markPaid.description')).not.toMatch(/transferência|conta/)
  })

  it("the old bank-only keys are gone, and nothing says the Sails verifies anything in any language", () => {
    const all = src('src/i18n/areas/trade.ts') + src('src/i18n/areas/escrow.ts')
    for (const k of ['trade.confirm.release.warnBank', 'trade.confirm.markPaid.warnBank', 'escrow.gen2.release.checkReceipt']) expect(all).not.toContain("'" + k + "'")
    for (const loc of LOCALES) {
      setLocalePreference(loc)
      for (const k of ['trade.release.check.body', 'trade.release.check.bank', 'trade.release.check.noUndo', 'trade.release.check.dispute', 'trade.markPaid.beforePay', 'trade.markPaid.beforePayBank', 'trade.payment.safety', 'trade.payment.ownAccount', 'trade.chat.keepHere'] as const) {
        const v = t(k)
        expect(v.length).toBeGreaterThan(10)
        expect(v).not.toMatch(SAILS_VERIFIES)
        expect(v).not.toMatch(/MED\b|Mecanismo Especial|arbitr|árbitro|Schiedsrichter|arbitre/i)
        if (loc === 'fr') expect(v).not.toMatch(/ [:;?!]/)
      }
    }
  })

  it("payment instructions: the own-account line is the bank methods' only, and the general safety line names no account", () => {
    expect(t('trade.payment.safety')).toBe('Pague somente para estes dados. Não aceite outros dados enviados por chat, e-mail ou telefone.')
    expect(t('trade.payment.ownAccount')).toContain('Pague só de uma conta no SEU nome, qualquer que seja o meio bancário.')
    expect(t('trade.payment.ownAccount')).toContain('o Sails não resolve isso por você')
    const pi = src('src/components/trade/PaymentInstructions.tsx')
    expect(pi).toContain("{t('trade.payment.safety')}{bankMethod ? ` ${t('trade.payment.ownAccount')}` : ''}")
    // Only the buyer's safety note carries it (the seller's note is a different block).
    expect(pi.indexOf("viewer === 'buyer' && details")).toBeLessThan(pi.indexOf("trade.payment.ownAccount"))
    expect(pi.indexOf("trade.payment.ownAccount")).toBeLessThan(pi.indexOf("viewer === 'seller' && details"))
    expect(src('src/pages/Trade.tsx')).toContain('bankMethod={isBankMethod(tradeMethod)}')
  })

  it("chat: the fixed line is exactly the approved one, shows while the trade is open and is gone when it closes", () => {
    expect(t('trade.chat.keepHere')).toBe('Converse só aqui, no chat do trade. Quem pede para continuar em outro aplicativo, como WhatsApp, Telegram ou e-mail, pode estar tentando um golpe. O Sails não vê conversas fora daqui.')
    const chat = src('src/components/chat/ChatWindow.tsx')
    expect(chat).toContain("{keepHere && <p className=")
    expect(chat.indexOf("{keepHere && <p")).toBeLessThan(chat.indexOf('<Input'))
    expect(src('src/pages/Trade.tsx')).toContain('keepHere={!finished}')
    expect(src('src/pages/Trade.tsx')).toContain("const finished = trade.status === 'COMPLETED' || trade.status === 'CANCELLED' || TERMINAL_ESCROW_STATUSES.has(escrowStatus)")
  })

  it("wiring: the panel shows the release check only to the seller on a spend, the mark-paid note only where the button is; dialogs are method-aware", () => {
    const panel = src('src/components/trade/Gen2EscrowPanel.tsx')
    expect(panel).toContain('{releaseCheckOpen(role, kind, agreement, due) && <div')
    expect(panel).toContain("releaseCheckKeys(paymentMethod, { panel: true, canDispute: !!canDispute })")
    const markIdx = panel.indexOf('markPaidNoteKey(paymentMethod)')
    expect(markIdx).toBeGreaterThan(panel.indexOf('markPaymentOpen(next, role, agreement, proceed, refundRecorded)'))
    expect(markIdx).toBeLessThan(panel.indexOf("t('escrow.action.markPaid.label')"))
    const page = src('src/pages/Trade.tsx')
    expect(page).toContain('paymentMethod={tradeMethod} canDispute={state.action.canDispute}')
    expect(page).toContain('...releaseCheckKeys(tradeMethod).map((k) => t(k)),')
    expect(page).toContain('t(markPaidNoteKey(tradeMethod)),')
  })

  it("the dispute line follows the page's own answer: offered to a party in every state but the closed ones, never to an observer", () => {
    const STATES = ['CREATED', 'FUNDS_LOCKED', 'PAYMENT_PENDING', 'DISPUTED', 'COMPLETED', 'REFUNDED', 'SPLIT', 'EXPIRED'] as const
    for (const status of STATES) {
      for (const [isBuyer, isSeller] of [[true, false], [false, true], [false, false]] as const) {
        const offered = deriveCurrentAction({ status, isBuyer, isSeller }).canDispute
        const closed = ['DISPUTED', 'COMPLETED', 'REFUNDED', 'SPLIT'].includes(status)
        // The seller of an expired escrow is offered the recovery instead of a second dispute link (currentAction.ts).
        expect(offered).toBe((isBuyer || isSeller) && !closed && !(status === 'EXPIRED' && isSeller))
        const body = text(releaseCheckKeys('PIX', { panel: true, canDispute: offered }))
        expect(/disputa/.test(body)).toBe(offered)
      }
    }
  })

  it("en/es/fr/de are drafts: every new or changed key is listed for native review, with the pending note in the code", () => {
    const review = trade.review.money as readonly string[]
    for (const k of ['trade.payment.safety', 'trade.payment.ownAccount', 'trade.release.check.body', 'trade.release.check.bank', 'trade.release.check.noUndo', 'trade.release.check.dispute', 'trade.markPaid.beforePay', 'trade.markPaid.beforePayBank', 'trade.chat.keepHere']) expect(review).toContain(k)
    expect(trade.review.confirmation as readonly string[]).toEqual(expect.arrayContaining(['trade.confirm.release.warnAmount', 'trade.confirm.markPaid.warnAccount']))
    expect(src('src/i18n/areas/trade.ts')).toContain('Native review PENDING (none done yet)')
  })
})

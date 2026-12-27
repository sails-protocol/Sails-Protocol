import { readFileSync } from 'fs'
import { join } from 'path'
import { canCancelTrade, cancelBlockedByEscrow } from '../src/lib/tradeState'
import { CATALOGS, NEEDS_NATIVE_REVIEW } from '../src/i18n/catalog'

const base = { tradeStatus: 'ACTIVE', hasEscrow: true, isBuyer: true, isSeller: false, escrowStatus: 'CREATED' } as const

const pageSrc = readFileSync(join(__dirname, '../src/pages/Trade.tsx'), 'utf8')

describe("cancelBlockedByEscrow: one neutral line where the cancel button is absent", () => {
  it("shown to a party of an open trade with an escrow, in every open or disputed escrow state", () => {
    for (const escrowStatus of ['CREATED', 'FUNDS_LOCKED', 'PAYMENT_PENDING', 'DISPUTED', 'EXPIRED'] as const) {
      expect(cancelBlockedByEscrow({ ...base, escrowStatus })).toBe(true)
      expect(cancelBlockedByEscrow({ ...base, isBuyer: false, isSeller: true, escrowStatus })).toBe(true)
    }
  })
  it("never when cancelling is offered, the trade/escrow ended, the viewer is not a party, the escrow is still loading, or the refund button is offered", () => {
    expect(cancelBlockedByEscrow({ ...base, hasEscrow: false, escrowStatus: null })).toBe(false)
    for (const escrowStatus of ['COMPLETED', 'REFUNDED', 'SPLIT'] as const) expect(cancelBlockedByEscrow({ ...base, escrowStatus })).toBe(false)
    expect(cancelBlockedByEscrow({ ...base, tradeStatus: 'CANCELLED' })).toBe(false)
    expect(cancelBlockedByEscrow({ ...base, isBuyer: false, isSeller: false })).toBe(false)
    expect(cancelBlockedByEscrow({ ...base, escrowStatus: null })).toBe(false)
    expect(cancelBlockedByEscrow({ ...base, escrowStatus: 'FUNDS_LOCKED', isBuyer: false, isSeller: true, refundOffered: true })).toBe(false)
  })
  it("exactly complements canCancelTrade for open trades of a party", () => {
    for (const hasEscrow of [true, false]) {
      const can = canCancelTrade({ tradeStatus: 'ACTIVE', hasEscrow, isBuyer: true, isSeller: false })
      expect(can).toBe(!cancelBlockedByEscrow({ ...base, hasEscrow, escrowStatus: hasEscrow ? 'FUNDS_LOCKED' : null }))
    }
  })
  it("the text exists in all five languages and claims nothing: no digits, no outcome, no deposit, no address, no escrow, no attempt", () => {
    for (const locale of ['pt-BR', 'en', 'es', 'fr', 'de'] as const) {
      const txt = String(CATALOGS[locale]['trade.cancelBlocked.note'])
      expect(txt.length).toBeGreaterThan(20)
      expect(txt).not.toMatch(/\d|liquida|settlement|règlement|Abwicklung|reembols|refund|remboursement|Rückerstattung|depósit|deposit|dépôt|Einzahlung|endereço|address|dirección|adresse|escrow|tentativa|attempt|intento|tentative|versuch|confirm/i)
    }
  })
  it("the page passes the escrow's real status (null until the escrow is loaded) and treats any pending round as 'refund offered'", () => {
    const call = pageSrc.slice(pageSrc.indexOf('cancelBlockedNote={cancelBlockedByEscrow('), pageSrc.indexOf("t('trade.cancelBlocked.note')"))
    expect(call).toContain('escrowStatus: escrow ? (escrow.status as EscrowStatus) : null')
    expect(call).toContain('sellerRefundOffered || pending.status')
  })
  it("also works for a PENDING trade", () => {
    expect(cancelBlockedByEscrow({ ...base, tradeStatus: 'PENDING' })).toBe(true)
  })
  it("the five texts are exactly the ones the CTO approved (pt-BR formal; de aligned with 'abbrechen')", () => {
    const k = 'trade.cancelBlocked.note'
    expect(CATALOGS['pt-BR'][k]).toBe('Nesta etapa da negociação, não é possível cancelar por aqui.')
    expect(CATALOGS['en'][k]).toBe('At this stage of the trade, it can’t be cancelled from here.')
    expect(CATALOGS['es'][k]).toBe('En esta etapa de la negociación, no se puede cancelar desde aquí.')
    expect(CATALOGS['fr'][k]).toBe('À ce stade de la transaction, l’annulation n’est pas possible ici.')
    expect(CATALOGS['de'][k]).toBe('In dieser Phase des Trades kann er hier nicht abgebrochen werden.')
  })
  it("the key stays on the native-review list (en/es/fr/de are AI reviewed, not native)", () => {
    expect(Object.values(NEEDS_NATIVE_REVIEW).some((keys) => keys.includes('trade.cancelBlocked.note'))).toBe(true)
  })
})

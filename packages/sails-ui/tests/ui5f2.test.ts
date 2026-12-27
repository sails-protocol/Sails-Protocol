import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { formatMessage } from '../src/i18n'
import { CATALOGS } from '../src/i18n/catalog'
import type { Locale } from '../src/lib/locale'
import { payLabelKey } from '../src/lib/tradeState'
import { disputeOpenedByKey } from '../src/lib/disputeReasonTitle'
import { unlockFocusTarget } from '../src/lib/unlockRequest'

const src = (p: string) => readFileSync(join(__dirname, '../src', p), 'utf8')

describe("after sending the dispute, focus lands on the Dispute region", () => {
  it("the region is focusable and focused once when asked, and the page asks right after the dispute is opened", () => {
    const p = src('components/trade/TradeDisputePanel.tsx')
    expect(p).toMatch(/<section ref=\{regionRef\} tabIndex=\{-1\} aria-label=\{t\('trade\.dispute\.label'\)\}/)
    expect(p).toContain('if (focusOnOpen) { regionRef.current?.focus(); onFocused?.() }')
    const page = src('pages/Trade.tsx')
    expect(page).toMatch(/setShowDisputeForm\(false\)\n\s+\/\/[^\n]*\n\s+setFocusDispute\(!!refreshed\.disputes\?\.length\)/)
    expect(page).toContain('onFocused={() => setFocusDispute(false)}')
  })
})

describe("no 'Você paga' for a payment nobody marked", () => {
  it("a dispute turns the buyer's figure into the trade value, like the receive side", () => {
    expect(payLabelKey(true)).toBe('trade.amounts.tradeValue')
    expect(payLabelKey(false)).toBe('trade.amounts.youPay')
    expect(src('pages/Trade.tsx')).toContain("label: t(payLabelKey(!!dispute))")
  })
})

describe("'opened by' names the role with its preposition, in the five languages", () => {
  const who = { userId: 'u', buyerId: 'b', sellerId: 's' }
  it("picks you, buyer, seller, other", () => {
    expect(disputeOpenedByKey('u', who)).toBe('trade.dispute.byYou')
    expect(disputeOpenedByKey('b', who)).toBe('trade.dispute.byBuyer')
    expect(disputeOpenedByKey('s', who)).toBe('trade.dispute.bySeller')
    expect(disputeOpenedByKey('x', who)).toBe('trade.dispute.byOther')
    expect(disputeOpenedByKey(null, who)).toBe('trade.dispute.byOther')
  })
  const EXPECTED: Record<Locale, string> = {
    'pt-BR': 'Disputa aberta pelo vendedor em D.',
    en: 'Dispute opened by the seller on D.',
    es: 'Disputa abierta por el vendedor el D.',
    fr: 'Litige ouvert par le vendeur le D.',
    de: 'Streitfall eröffnet vom Verkäufer am D.',
  }
  it('the panel prints the phrase, not the bare role', () => {
    expect(src('components/trade/TradeDisputePanel.tsx')).toContain("'{party}', openedByLabel(dispute.openedBy))")
  })
  it.each(Object.keys(EXPECTED) as Locale[])('%s: the sentence reads with the role and its preposition', (loc) => {
    const m = (k: string) => formatMessage(loc, CATALOGS[loc][k as keyof (typeof CATALOGS)[Locale]] as never)
    const sentence = formatMessage(loc, CATALOGS[loc]['trade.dispute.openedBy'] as never, { party: m('trade.dispute.bySeller'), date: 'D' })
    expect(sentence.startsWith(EXPECTED[loc].replace(/ D\..*/, ''))).toBe(true)
    expect(sentence).toContain(EXPECTED[loc].slice(0, -1))
    for (const k of ['byYou', 'byBuyer', 'bySeller', 'byOther']) expect(m('trade.dispute.' + k).length).toBeGreaterThan(3)
  })
})


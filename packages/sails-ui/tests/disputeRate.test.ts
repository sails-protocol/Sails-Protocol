import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { disputeMetric, disputeFieldsOf, formatAccountDisputeRate, loadDisputeFields, trustItems } from '../src/lib/reputation'
import { CATALOGS, NEEDS_NATIVE_REVIEW } from '../src/i18n/catalog'
import { setLocalePreference } from '../src/lib/locale'

const read = (p: string) => readFileSync(join(__dirname, '../src', p), 'utf8')
const LOCALES = ['pt-BR', 'en', 'es', 'fr', 'de'] as const

describe("the node's dispute metric", () => {
  beforeEach(() => setLocalePreference('pt-BR'))
  afterAll(() => setLocalePreference('pt-BR'))

  it('absent fields (older node) are neutral: no "0 disputas", no old percentage', () => {
    expect(disputeMetric({})).toEqual({ kind: 'unknown' })
    expect(disputeMetric(null)).toEqual({ kind: 'unknown' })
    expect(disputeMetric({ disputedTrades: 1 })).toEqual({ kind: 'unknown' })
    expect(disputeMetric({ disputedTrades: null, disputeBase: null, disputeRateByTrade: null })).toEqual({ kind: 'unknown' })
    const oldNode = { totalTrades: 3, disputeCount: 1, disputeRate: 0.33 } // what an older node sends
    expect(formatAccountDisputeRate(disputeFieldsOf(oldNode))).toBe('sem dado de disputas')
    expect(formatAccountDisputeRate(oldNode as never)).toBe('sem dado de disputas')
    const line = trustItems({ reputationScore: 5, totalTrades: 3, dispute: disputeMetric(disputeFieldsOf(oldNode)) }).map((i) => i.text).join(' | ')
    expect(line).toContain('sem dado de disputas')
    expect(line).not.toMatch(/0 disputas|33|1 disputa/)
  })

  it('base 0 is a real answer, not an absent field; "no history" follows disputeBase, never totalTrades', () => {
    expect(disputeMetric({ disputedTrades: 0, disputeBase: 0, disputeRateByTrade: 0 })).toEqual({ kind: 'no-history' })
    expect(formatAccountDisputeRate({ disputedTrades: 0, disputeBase: 0, disputeRateByTrade: 0 })).toBe('sem histórico de disputas')
    // many completed trades but base 0: still no history; few trades with a base: a rate
    expect(trustItems({ reputationScore: 1, totalTrades: 40, dispute: disputeMetric({ disputedTrades: 0, disputeBase: 0, disputeRateByTrade: 0 }) }).map((i) => i.text).join()).toContain('sem histórico')
    expect(disputeMetric({ disputedTrades: 0, disputeBase: 2, disputeRateByTrade: 0 })).toEqual({ kind: 'rate', disputed: 0, base: 2, pct: 0 })
  })

  it("the rate is the node's, and a reopened dispute shows one disputed trade", () => {
    expect(formatAccountDisputeRate({ disputedTrades: 1, disputeBase: 3, disputeRateByTrade: 1 / 3 })).toBe('33% (1 de 3)')
    expect(formatAccountDisputeRate({ disputedTrades: 199, disputeBase: 200, disputeRateByTrade: 199 / 200 })).toBe('>99% (199 de 200)') // never "100%" while one was not disputed
    const m = disputeMetric({ disputedTrades: 1, disputeBase: 1, disputeRateByTrade: 1 })
    expect(m).toEqual({ kind: 'rate', disputed: 1, base: 1, pct: 100 })
    expect(trustItems({ reputationScore: 1, dispute: m }).map((i) => i.text)).toContain('taxa de disputas 100% (1 de 1)')
    // a rate the node did not send is never made up from the counts
    expect(disputeMetric({ disputedTrades: 1, disputeBase: 3 })).toEqual({ kind: 'unknown' })
  })

  it('totalTrades 0 with 1 disputed of base 1 still shows 1 disputa and 100%, never 0 disputas or 0%', () => {
    const user = { reputationScore: 1, totalTrades: 0, disputedTrades: 1, disputeBase: 1, disputeRateByTrade: 1 }
    expect(formatAccountDisputeRate(user)).toBe('100% (1 de 1)')
    const texts = trustItems({ ...user, dispute: disputeMetric(user) }).map((i) => i.text)
    expect(texts).toContain('taxa de disputas 100% (1 de 1)')
    expect(texts.join()).not.toMatch(/0 disputas|\b0%|0 trades/)
  })

  it('1 disputed of base 3 shows "1 disputa", never "3 disputas"', () => {
    const user = { reputationScore: 1, totalTrades: 3, disputedTrades: 1, disputeBase: 3, disputeRateByTrade: 1 / 3 }
    const texts = trustItems({ ...user, dispute: disputeMetric(user) }).map((i) => i.text)
    expect(texts).toContain('taxa de disputas 33% (1 de 3)')
    expect(texts.join()).not.toMatch(/\b3 disputas|3 trades/)
  })

  it('without disputedTrades the metric is unknown, even with a base and a rate', () => {
    expect(disputeMetric({ disputeBase: 3, disputeRateByTrade: 0.33 })).toEqual({ kind: 'unknown' })
    expect(trustItems({ reputationScore: 1, dispute: disputeMetric({ disputeBase: 3, disputeRateByTrade: 0.33 }) }).map((i) => i.text).join()).not.toMatch(/undefined|NaN/)
  })

  it('an impossible answer is unknown: more disputed than the base, or a rate above 1', () => {
    expect(disputeMetric({ disputedTrades: 4, disputeBase: 3, disputeRateByTrade: 1 })).toEqual({ kind: 'unknown' })
    expect(disputeMetric({ disputedTrades: 1, disputeBase: 3, disputeRateByTrade: 1.5 })).toEqual({ kind: 'unknown' })
  })

  it('a rate that rounds to 0 with a disputed trade reads <1%, never 0% next to 1 disputa', () => {
    const f = { disputedTrades: 1, disputeBase: 300, disputeRateByTrade: 1 / 300 }
    expect(formatAccountDisputeRate(f)).toBe('<1% (1 de 300)')
    expect(formatAccountDisputeRate({ disputedTrades: 0, disputeBase: 2, disputeRateByTrade: 0 })).toBe('0% (0 de 2)')
  })

  it("Profile and Meus Trades take the fields from the node's reputation answer", async () => {
    const get = async (id: string) => ({ participantId: id, disputeRate: 9, totalTrades: 3, disputedTrades: 1, disputeBase: 3, disputeRateByTrade: 1 / 3 })
    expect(formatAccountDisputeRate(await loadDisputeFields(get, 'u1'))).toBe('33% (1 de 3)')
    // an older node (no fields) or a failed call is neutral, never the old disputeRate
    expect(formatAccountDisputeRate(await loadDisputeFields(async () => ({ disputeRate: 0.9, totalTrades: 3 }), 'u1'))).toBe('sem dado de disputas')
    expect(formatAccountDisputeRate(await loadDisputeFields(async () => { throw new Error('x') }, 'u1'))).toBe('sem dado de disputas')
  })

  it('the Market list no longer shows the old dispute counter', () => {
    expect(read('components/marketplace/offerList.ts')).not.toMatch(/disputeCount/)
  })

  it('Profile, History, offer detail, trade parties and Trade.tsx read the node metric', () => {
    expect(read('pages/Profile.tsx')).toContain('formatAccountDisputeRate(dispute)')
    expect(read('pages/TradeHistory.tsx')).toContain('formatAccountDisputeRate(dispute)')
    expect(read('lib/useAccountDispute.ts')).toContain('sailsClient.reputation.get(id)')
    expect(read('pages/OfferDetail.tsx')).toContain('dispute: disputeMetric(disputeFieldsOf(offer.seller))')
    expect(read('components/trade/TradeParties.tsx')).toContain('dispute: disputeMetric(user)')
    const tr = read('pages/Trade.tsx')
    expect(tr).toContain('...disputeFieldsOf(rep)')
    expect(tr).not.toMatch(/rep\.disputeRate \* rep\.totalTrades/)
  })

  it('the card shows the rate with its own base, and never a trade total of another base beside it', () => {
    // the node counted 5 disputed of 6; this account's own trade total is 3: only "83% (5 de 6)" appears
    const f = { disputedTrades: 5, disputeBase: 6, disputeRateByTrade: 5 / 6 }
    const texts = trustItems({ reputationScore: 5, totalTrades: 3, dispute: disputeMetric(f) }).map((i) => i.text)
    expect(texts).toEqual(['Reputação 5', 'taxa de disputas 83% (5 de 6)'])
    expect(formatAccountDisputeRate(f)).toBe('83% (5 de 6)')
    // without the new metric (older node) the trade total stays and there is no dispute item
    expect(trustItems({ reputationScore: 5, totalTrades: 3 }).map((i) => i.text)).toEqual(['Reputação 5', '3 trades'])
    // base 0: the neutral line, the trade total kept (no base is shown beside it)
    expect(trustItems({ reputationScore: 5, totalTrades: 3, dispute: disputeMetric({ disputedTrades: 0, disputeBase: 0, disputeRateByTrade: 0 }) }).map((i) => i.text)).toEqual(['Reputação 5', '3 trades', 'sem histórico de disputas'])
  })

  it('the spoken text and the base wording follow singular and plural in the 5 languages', () => {
    const one = { disputedTrades: 1, disputeBase: 1, disputeRateByTrade: 1 }
    const many = { disputedTrades: 5, disputeBase: 6, disputeRateByTrade: 5 / 6 }
    const expected: Record<(typeof LOCALES)[number], [string, string, string, string]> = {
      'pt-BR': ['taxa de disputas 100% (1 de 1)', 'taxa de disputas 100%: 1 disputa em 1 trade', 'taxa de disputas 83% (5 de 6)', 'taxa de disputas 83%: 5 disputas em 6 trades'],
      en: ['dispute rate 100% (1 of 1)', 'dispute rate 100%: 1 dispute in 1 trade', 'dispute rate 83% (5 of 6)', 'dispute rate 83%: 5 disputes in 6 trades'],
      es: ['tasa de disputas 100% (1 de 1)', 'tasa de disputas 100%: 1 disputa en 1 trade', 'tasa de disputas 83% (5 de 6)', 'tasa de disputas 83%: 5 disputas en 6 trades'],
      fr: ['taux de litiges 100\u00a0% (1 sur 1)', 'taux de litiges 100\u00a0%\u00a0: 1 litige sur 1 trade', 'taux de litiges 83\u00a0% (5 sur 6)', 'taux de litiges 83\u00a0%\u00a0: 5 litiges sur 6 trades'],
      de: ['Streitfallquote 100\u00a0% (1 von 1)', 'Streitfallquote 100\u00a0%: 1 Streitfall bei 1 Trade', 'Streitfallquote 83\u00a0% (5 von 6)', 'Streitfallquote 83\u00a0%: 5 Streitfälle bei 6 Trades'],
    }
    for (const l of LOCALES) {
      setLocalePreference(l)
      const a = trustItems({ reputationScore: 1, dispute: disputeMetric(one) })[1]
      const b = trustItems({ reputationScore: 1, dispute: disputeMetric(many) })[1]
      expect([a.text, a.srText, b.text, b.srText]).toEqual(expected[l])
    }
  })

  it('the definition and the neutral lines exist in 5 languages; en/es/fr/de are on the native review list', () => {
    for (const l of LOCALES) for (const k of ['reputation.disputeRateDefinition', 'reputation.disputeUnknown', 'reputation.disputeNoHistory'] as const) expect((CATALOGS[l][k] as string).length).toBeGreaterThan(10)
    for (const l of LOCALES) expect(CATALOGS[l]['reputation.disputeRateDefinition'] as string).not.toMatch(/contadores|counters|compteurs|Zähler|(?<![\p{L}])(nó|nodo|node|nœud)(?![\p{L}])/iu)
    const review = NEEDS_NATIVE_REVIEW.reputation as string[]
    for (const k of ['reputation.disputeRateDefinition', 'reputation.disputeUnknown', 'reputation.disputeNoHistory', 'reputation.disputeOfBase', 'reputation.disputeRateSr']) expect(review).toContain(k)
  })
})

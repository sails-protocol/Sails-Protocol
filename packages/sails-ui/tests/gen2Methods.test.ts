import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { commitmentAcceptsMethod, DESTINATION_FIELDS } from '../src/lib/commitment'
import { gen2CannotStart, gen2RefusesMethod } from '../src/lib/gen2Methods'
import { CATALOGS } from '../src/i18n/catalog'
import { NEEDS_NATIVE_REVIEW } from '../src/i18n/catalog'

const read = (p: string) => readFileSync(join(__dirname, '../src', p), 'utf8')
const ALL = ['PIX', 'TED', 'BANK_TRANSFER', 'CRYPTO_DIRECT', 'LIGHTNING_DIRECT', 'PAYPAL', 'WISE', 'OTHER', 'toString', '__proto__']

describe('Gen-2 payment methods follow the V3 commitment list', () => {
  it('the rule is the commitment list itself (no second list)', () => {
    for (const m of ALL) expect(commitmentAcceptsMethod(m)).toBe(Object.prototype.hasOwnProperty.call(DESTINATION_FIELDS, m))
    expect(['PIX', 'TED', 'BANK_TRANSFER', 'CRYPTO_DIRECT'].every(commitmentAcceptsMethod)).toBe(true)
    expect(['PAYPAL', 'OTHER', 'toString', '__proto__'].some(commitmentAcceptsMethod)).toBe(false)
  })

  it('an accepted method publishes; an incompatible one is stopped (Gen-2 only)', () => {
    expect(gen2RefusesMethod(true, 'PIX')).toBe(false)
    expect(gen2RefusesMethod(true, 'OTHER')).toBe(true)
    expect(gen2RefusesMethod(true, 'PAYPAL')).toBe(true)
    // other rails and the V3 itself are untouched
    expect(gen2RefusesMethod(false, 'OTHER')).toBe(false)
  })

  it('an old incompatible offer cannot start a negotiation; a compatible or non-Gen-2 one can', () => {
    expect(gen2CannotStart(true, ['OTHER'])).toBe(true)
    expect(gen2CannotStart(true, ['PIX'])).toBe(false)
    expect(gen2CannotStart(true, ['OTHER', 'PIX'])).toBe(false)
    expect(gen2CannotStart(false, ['OTHER'])).toBe(false)
  })

  it('the screens use the rule: publish blocks and says why, the start button is held, nothing is remapped', () => {
    const pub = read('pages/PublishOffer.tsx')
    expect(pub).toContain("gen2RefusesMethod(GEN2_RAIL !== undefined, method)")
    expect(pub).toMatch(/step2Valid = [^\n]*!methodRefused/)
    expect(pub).toContain("'publish.error.methodNotSupported'")
    const off = read('pages/OfferDetail.tsx')
    expect(off).toContain('gen2CannotStart(GEN2_RAIL !== undefined, offerPaymentMethods(offer))')
    expect(off).toMatch(/disabled=\{!hasAvailablePaymentMethod\(offer\) \|\| gen2Held/)
    expect(off).toContain('if (gen2Held) return')
    expect(off).toContain("'offer.ticket.methodNotSupported'")
  })

  it('the reasons exist in the 5 languages and en/es/fr/de are marked for native review', () => {
    for (const loc of ['pt-BR', 'en', 'es', 'fr', 'de'] as const)
      for (const k of ['publish.error.methodNotSupported', 'offer.ticket.methodNotSupported'] as const) expect((CATALOGS[loc][k] as string).length).toBeGreaterThan(20)
    const review = NEEDS_NATIVE_REVIEW.money as string[]
    expect(review).toContain('publish.error.methodNotSupported')
    expect(review).toContain('offer.ticket.methodNotSupported')
  })

  it('the agent approval is a start too: held with the same rule and the same notice', () => {
    const ag = read('components/agent/AgentIntentionPanel.tsx')
    expect(ag).toContain('gen2CannotStart(GEN2_RAIL !== undefined, proposal.paymentMethods)')
    expect(ag).toContain('if (!proposal || gen2Held) return')
    expect(ag).toMatch(/onClick=\{handleApprove\} loading=\{approving\} disabled=\{gen2Held\}/)
    expect(ag).toContain("'offer.ticket.methodNotSupported'")
    expect(read('pages/PublishOffer.tsx').match(/'publish\.error\.methodNotSupported'\)\}<\/p>/g)).toHaveLength(2) // real select and demo multi-select
  })

  it('no reason suggests the method will come later', () => {
    const later = /\b(ainda|yet|aún|encore|noch)\b/i
    for (const loc of ['pt-BR', 'en', 'es', 'fr', 'de'] as const)
      for (const k of ['publish.error.methodNotSupported', 'offer.ticket.methodNotSupported'] as const) expect(CATALOGS[loc][k] as string).not.toMatch(later)
  })
})

import { commitmentGate } from '../src/lib/commitmentGate'

describe('commitment gate: never "Criar escrow" without the agreement', () => {
  it('locked key while the agreement is pending asks to unlock', () => {
    expect(commitmentGate({ pending: true, hasKey: false, hasCounterpartyKey: true })).toBe('locked')
    expect(commitmentGate({ pending: true, hasKey: false, hasCounterpartyKey: false })).toBe('locked')
  })
  it('unlocked key shows the agreement step once the counterparty key is known', () => {
    expect(commitmentGate({ pending: true, hasKey: true, hasCounterpartyKey: true })).toBe('step')
    expect(commitmentGate({ pending: true, hasKey: true, hasCounterpartyKey: false })).toBe('none')
  })
  it('nothing pending leaves the trade as it was', () => {
    expect(commitmentGate({ pending: false, hasKey: false, hasCounterpartyKey: false })).toBe('none')
  })
})

describe("a capacity refusal on signing keeps the commitment context", () => {
  it("the refusal branch still shows the terms, with the way out, not only the refusal; no deadline to confirm, since it offers no confirm", () => {
    const src = require('node:fs').readFileSync(require('node:path').join(__dirname, '../src/components/trade/CommitmentStep.tsx'), 'utf8') as string
    const branch = src.slice(src.indexOf("signError === 'E25_OFFER_CAPACITY_EXCEEDED'"), src.indexOf('return frame(\n    <>\n      {pair'))
    expect(branch).toContain("t('commitment.offerFull')")
    expect(branch).not.toContain("t('commitment.canConfirmUntil'")
    expect(branch).not.toContain('Button')
    expect(branch).toContain('summary.map')
    expect(branch).toContain("t('offer.backToMarket')")
  })

  it("a blocked offer (409 E25_OFFER_CAPACITY_BLOCKED) takes the same branch with its own text and the way back; the amount refusal keeps its text", () => {
    const src = require('node:fs').readFileSync(require('node:path').join(__dirname, '../src/components/trade/CommitmentStep.tsx'), 'utf8') as string
    const branch = src.slice(src.indexOf("signError === 'E25_OFFER_CAPACITY_EXCEEDED'"), src.indexOf('return frame(\n    <>\n      {pair'))
    expect(src).toContain("if (signError === 'E25_OFFER_CAPACITY_EXCEEDED' || signError === 'E25_OFFER_CAPACITY_BLOCKED') {")
    expect(branch).toContain("blocked ? t('commitment.blockedChip') : t('commitment.capacityChip')")
    expect(branch).toContain("blocked ? t('commitment.offerBlocked') : t('commitment.offerFull')")
    expect(branch).toContain("t('offer.backToMarket')")
    expect(branch).not.toContain('Button')
  })

  it("the blocked-offer text exists in every language, differs from the amount refusal and promises no deadline", () => {
    const { CATALOGS } = require('../src/i18n/catalog') as typeof import('../src/i18n/catalog')
    for (const [, c] of Object.entries(CATALOGS)) {
      expect(c['commitment.offerBlocked']).toBeTruthy()
      expect(c['commitment.blockedChip']).toBeTruthy()
      expect(c['commitment.offerBlocked']).not.toBe(c['commitment.offerFull'])
      expect(String(c['commitment.offerBlocked'])).not.toMatch(/\d|\{/)
      expect(String(c['commitment.offerBlocked'])).not.toMatch(/tempor|vorüber/i)
    }
    expect(CATALOGS['pt-BR']['commitment.offerBlocked']).toBe('Esta oferta não está disponível agora.')
    expect(Object.keys(CATALOGS)).toHaveLength(5)
  })
})

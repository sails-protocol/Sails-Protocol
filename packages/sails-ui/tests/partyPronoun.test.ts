/**
 * "Dispute opened by {party}" / "Sent by {party}" take the party label after a preposition. For the viewer that label
 * must be the form that follows a preposition (es "ti", de "dir"), lower case mid-sentence (fr "vous"), never the
 * subject form used as a title ("Tú", "Du", "Vous").
 */
import { CATALOGS } from '../src/i18n/catalog'
import type { Message } from '../src/i18n/define'

const text = (loc: keyof typeof CATALOGS, key: string): string => {
  const m = (CATALOGS[loc] as Record<string, Message>)[key]
  return typeof m === 'string' ? m : Object.values(m ?? {})[0]
}

describe("party pronoun after a preposition", () => {
  const locales = ['pt-BR', 'en', 'es', 'fr', 'de'] as const

  it("every locale has the after-preposition form, in lower case", () => {
    for (const loc of locales) {
      const v = text(loc, 'trade.parties.youAfterPreposition')
      expect(v).toBeTruthy()
      expect(v).toBe(v.toLowerCase())
    }
  })

  it("es and de use the oblique form, not the subject form", () => {
    expect(text('es', 'trade.parties.youAfterPreposition')).toBe('ti')
    expect(text('de', 'trade.parties.youAfterPreposition')).toBe('dir')
  })

  it("the sentence slots a label after a preposition in every locale", () => {
    for (const loc of locales) {
      expect(text(loc, 'trade.dispute.openedBy')).toMatch(/\{party\}/)
      expect(text(loc, 'trade.dispute.evidenceBy')).toMatch(/\{party\}/)
    }
  })
})

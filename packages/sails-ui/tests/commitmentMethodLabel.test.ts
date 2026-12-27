import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { PAYMENT_METHOD_LABELS, paymentMethodLabel } from '../src/lib/labels'
import { setLocalePreference } from '../src/lib/locale'

const src = readFileSync(join(__dirname, '../src/components/trade/CommitmentStep.tsx'), 'utf8')
const LABELS: Record<string, string> = PAYMENT_METHOD_LABELS

describe("commitment dialog: 'Method' shows the catalog label, not the raw code", () => {
  beforeEach(() => setLocalePreference('pt-BR'))
  afterAll(() => setLocalePreference('pt-BR'))

  it("CRYPTO_DIRECT shows 'Cripto direto' in pt-BR and never the raw code in any locale", () => {
    setLocalePreference('pt-BR')
    expect(LABELS.CRYPTO_DIRECT).toBe('Cripto direto')
    for (const loc of ['pt-BR', 'en', 'es', 'fr', 'de'] as const) {
      setLocalePreference(loc)
      expect(LABELS.CRYPTO_DIRECT).not.toBe('CRYPTO_DIRECT')
      expect(LABELS.BANK_TRANSFER).not.toBe('BANK_TRANSFER')
    }
  })

  it('PIX and TED keep their names', () => {
    expect([LABELS.PIX, LABELS.TED]).toEqual(['PIX', 'TED'])
  })

  it('an unknown code or a prototype key falls back to the code, never a function', () => {
    for (const m of ['toString', 'constructor', '__proto__', 'hasOwnProperty', 'NOPE']) expect(paymentMethodLabel(m)).toBe(m)
    expect(paymentMethodLabel('CRYPTO_DIRECT')).toBe('Cripto direto')
  })

  it('the dialog row goes through paymentMethodLabel', () => {
    expect(src).toContain("import { paymentMethodLabel } from '../../lib/labels'")
    expect(src).toContain("label: t('commitment.dialog.method'), value: paymentMethodLabel(method) }")
  })
})

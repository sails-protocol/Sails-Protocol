import { formatAmount, formatDateTime, formatMessageTime, formatMonthYear, formatNumber, formatTime, formatUsdExact } from '../src/lib/format'

describe('formatMonthYear (Membro desde)', () => {
  it('shows month and year in pt-BR', () => {
    expect(formatMonthYear('2026-11-05T12:00:00Z')).toBe('nov. de 2026')
    expect(formatMonthYear('2025-03-15T12:00:00Z')).toBe('mar. de 2025')
  })
  it('shows nothing for an unparseable date', () => {
    expect(formatMonthYear('not-a-date')).toBe('')
  })
})
import { formatPrice } from '../src/lib/currency'
import { setLocalePreference } from '../src/lib/locale'

// Intl puts a no-break space between the symbol and the number.
const nb = (s: string) => s.replace(/ /g, ' ')

describe('formatUsdExact (trade USD amounts)', () => {
  it('uses the same pt-BR style as the Market price', () => {
    expect(formatUsdExact('97450')).toBe(nb('US$ 97.450,00'))
    expect(formatUsdExact('97450')).toBe(formatPrice(97450, 'USD'))
    expect(formatUsdExact('487.25')).toBe(formatPrice(487.25, 'USD'))
  })

  it('never rounds away sub-cent digits from the record', () => {
    expect(formatUsdExact('1.002')).toBe(nb('US$ 1,002'))
    expect(formatUsdExact('501.000')).toBe(nb('US$ 501,00'))
    expect(formatUsdExact('0.1')).toBe(nb('US$ 0,10'))
  })

  it('shows an unparseable record as given, still marked as USD', () => {
    expect(formatUsdExact('n/a')).toBe('US$ n/a')
  })
})

describe('one pt-BR number and date policy', () => {
  it('crypto amounts use the decimal comma and trim trailing zeros', () => {
    expect(formatAmount(0.0015)).toBe('0,0015')
    expect(formatAmount(5000)).toBe('5.000')
    expect(formatAmount(0.123456789)).toBe('0,12345679')
  })

  it('dates show the year only when it is not the current year', () => {
    const now = new Date(2026, 10, 20, 12, 0)
    expect(formatDateTime(new Date(2026, 10, 20, 14, 32).toISOString(), now)).toBe('20/11, 14:32')
    expect(formatDateTime(new Date(2025, 8, 3, 9, 5).toISOString(), now)).toBe('03/09/2025, 09:05')
  })
})

it('formatNumber writes exactly what toLocaleString writes, in every language', () => {
  const options: Intl.NumberFormatOptions[] = [
    { maximumFractionDigits: 8 },
    { style: 'currency', currency: 'USD', maximumFractionDigits: 8 },
    { style: 'currency', currency: 'BRL' },
    { style: 'currency', currency: 'USD', notation: 'compact', maximumFractionDigits: 1 },
  ]
  for (const locale of ['pt-BR', 'en', 'es', 'fr', 'de'] as const) {
    setLocalePreference(locale)
    for (const o of options) for (const n of [0, 0.0015, 1.002, 97104, 1234567.891, -3]) expect(formatNumber(n, o)).toBe(n.toLocaleString(locale, o))
  }
  setLocalePreference('pt-BR')
})

describe('formatMessageTime (chat)', () => {
  const now = new Date(2026, 11, 25, 9, 0)
  const at = (d: number, h: number) => new Date(2026, 11, d, h, 5).toISOString()
  it('shows only the time today and the day with it otherwise', () => {
    expect(formatMessageTime(at(25, 8), now)).toBe(formatTime(at(25, 8)))
    expect(formatMessageTime(at(24, 8), now)).toBe(formatDateTime(at(24, 8), now))
    expect(formatMessageTime(at(24, 8), now)).toContain('24/12')
  })
})

describe('date and time with a kept formatter', () => {
  const now = new Date(2026, 11, 25, 9, 0)
  const day = { day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit' } as const
  const dates = [new Date(2026, 11, 25, 8, 5), new Date(2026, 5, 1, 0, 0), new Date(2025, 8, 3, 23, 59)].map((d) => d.toISOString())

  it('writes the same text as toLocaleString in the five languages, also the second time', () => {
    for (const round of [1, 2]) for (const locale of ['pt-BR', 'en', 'es', 'fr', 'de'] as const) {
      setLocalePreference(locale)
      for (const iso of dates) {
        const year = iso.startsWith('2025') ? 'numeric' : undefined
        expect([round, formatDateTime(iso, now)]).toEqual([round, new Date(iso).toLocaleString(locale, { ...day, year })])
        expect(formatTime(iso)).toBe(new Date(iso).toLocaleTimeString(locale, { hour: '2-digit', minute: '2-digit' }))
      }
    }
    setLocalePreference('pt-BR')
  })

  it('builds one formatter for a whole chat', () => {
    const build = jest.spyOn(Intl, 'DateTimeFormat')
    setLocalePreference('es')
    formatTime(dates[0]!)
    build.mockClear()
    for (let i = 0; i < 50; i++) formatTime(new Date(2026, 11, 25, 8, i).toISOString())
    expect(build).not.toHaveBeenCalled()
    build.mockRestore()
    setLocalePreference('pt-BR')
  })

  it('follows a time zone change with the page open', () => {
    const offset = jest.spyOn(Date.prototype, 'getTimezoneOffset')
    offset.mockReturnValue(180)
    expect(formatTime('2026-12-25T08:05:00Z')).toBe('05:05')
    offset.mockReturnValue(-60)
    expect(formatTime('2026-12-25T08:05:00Z')).toBe('09:05')
    offset.mockRestore()
  })

  it('does not throw on an unparseable date', () => {
    expect(formatTime('not-a-date')).toBe('Invalid Date')
    expect(formatDateTime('not-a-date', now)).toBe('Invalid Date')
  })
})

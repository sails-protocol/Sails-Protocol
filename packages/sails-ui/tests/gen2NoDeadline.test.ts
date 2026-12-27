/**
 * On Gen-2 screens nothing speaks of an escrow deadline and nothing reacts to expiresAt, because reaching it
 * changes nothing and moves no funds today. The signing request's own validity is "validade do pedido de assinatura", never a deadline.
 */
import { CATALOGS } from '../src/i18n/catalog'
import type { Message } from '../src/i18n/define'
import { escrowDeadlinePassed } from '../src/lib/tradeState'

const texts = (m: Message) => (typeof m === 'string' ? [m] : Object.values(m))
const DEADLINE_WORDS = /prazo|plazo|délai|\bfrist\b|deadline/i

describe('Gen-2 shows no escrow deadline', () => {
  it('no escrow.gen2.* text in any language mentions a deadline', () => {
    const bad = Object.entries(CATALOGS).flatMap(([loc, cat]) => Object.entries(cat).filter(([k]) => k.startsWith('escrow.gen2.')).flatMap(([k, m]) => texts(m as Message).filter((s) => DEADLINE_WORDS.test(s)).map((s) => `${loc} ${k}: ${s}`)))
    expect(bad).toEqual([])
  })
  it('a passed expiresAt changes nothing for a Gen-2 escrow, and still does for the older types', () => {
    const past = { escrowStatus: 'FUNDS_LOCKED' as const, escrowExpiresAt: '2020-01-01T00:00:00Z', now: Date.now() }
    expect(escrowDeadlinePassed({ ...past, escrowType: 'MULTISIG_TAPROOT' })).toBe(false)
    expect(escrowDeadlinePassed({ ...past, escrowType: 'MULTISIG' })).toBe(true)
  })
})

import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { formatMessage } from '../src/i18n'
import { CATALOGS } from '../src/i18n/catalog'
import type { Locale } from '../src/lib/locale'
import { payLabelKey } from '../src/lib/tradeState'
import { disputeOpenedByKey } from '../src/lib/disputeReasonTitle'
import { unlockFocusTarget } from '../src/lib/unlockRequest'

const src = (p: string) => readFileSync(join(__dirname, '../src', p), 'utf8')

describe("locked payment card: the unlock button is reachable", () => {
  it("the card opens by itself while locked, so the button is not inside a closed details", () => {
    expect(src('components/trade/PaymentInstructions.tsx')).toContain("<details open={!details && !!onUnlock ? true : undefined}")
  })
})

describe("closing the unlock dialog after unlocking moves focus on", () => {
  it("prefers the unlocked payment card, then the page title, then main", () => {
    const f = (name: string) => ({ focus: () => undefined, name })
    expect(unlockFocusTarget((s) => (s === '#payment-instructions' ? f('pay') : s === 'main h1' ? f('h1') : f('main')))?.name).toBe('pay')
    expect(unlockFocusTarget((s) => (s === 'main h1' ? f('h1') : s === 'main' ? f('main') : null))?.name).toBe('h1')
    expect(unlockFocusTarget((s) => (s === 'main' ? f('main') : null))?.name).toBe('main')
    expect(unlockFocusTarget(() => null)).toBeNull()
  })
  it("the host moves focus only after an unlock; cancel keeps the opener's focus return", () => {
    const s = src('components/auth/UnlockHost.tsx')
    expect(s).toContain('onConnected={() => { unlockedRef.current = true; setOpen(false) }}')
    expect(s).toContain('onBack={() => setOpen(false)}')
    expect(s).toMatch(/if \(!unlockedRef\.current\) return/)
    expect(s).toContain('unlockFocusTarget')
  })
})

describe("a closed escrow does not offer the recovery file", () => {
  it("both the 'not confirmed' line and the generate button need an open escrow", () => {
    const g = src('components/trade/Gen2EscrowPanel.tsx')
    expect(g).toContain('const ended = isTerminalStatus(steps.status)')
    expect(g).toMatch(/view\.recovery === 'notConfirmed' && !promptOn && !final && !ended/)
    expect(g).toMatch(/rui === 'regenerate' && !\(final && view\.recovery !== 'generated'\) && !ended/)
  })
})


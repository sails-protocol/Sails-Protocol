import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { t } from '../src/i18n'
import { decisionAgainstMe, spendActionKey } from '../src/lib/gen2Steps'
import { disputeReasonTitle } from '../src/lib/disputeReasonTitle'

describe("the signing button names what is signed", () => {
  it("a refund decision does not say 'liberação'", () => {
    const key = spendActionKey({ kind: 'REFUND' })
    expect(key).toBe('escrow.gen2.action.spendRefund')
    expect(t(key)).not.toMatch(/libera/i)
  })
  it("a release keeps its text, and no fee yet keeps it too", () => {
    expect(spendActionKey({ kind: 'RELEASE' })).toBe('escrow.gen2.action.spend')
    expect(spendActionKey(null)).toBe('escrow.gen2.action.spend')
    expect(t('escrow.gen2.action.spend')).toMatch(/libera/i)
  })
  it("the panel uses it for the spend button", () => {
    const src = readFileSync(join(__dirname, '../src/components/trade/Gen2EscrowPanel.tsx'), 'utf8')
    expect(src).toContain("kind === 'spend' ? spendActionKey(due)")
  })
})

describe("back from the signer, focus lands on the panel, not on the body", () => {
  const src = readFileSync(join(__dirname, '../src/components/trade/Gen2EscrowPanel.tsx'), 'utf8')
  it("the answer handler no longer focuses a section that is not mounted yet", () => {
    const handler = src.slice(src.indexOf('answered = answered || failed'), src.indexOf('if (failed) {'))
    expect(handler).not.toContain('sectionRef.current?.focus()')
    expect(handler).toContain('setFocusSection(true)')
  })
  it("the section is focused by an effect that waits for the panel to be shown (steps read, not returning)", () => {
    expect(src).toMatch(/useEffect\(\(\) => \{ if \(focusSection && steps && !returning[^}]*sectionRef\.current\?\.focus\(\)/)
  })
  it("a refusal message keeps the focus it asked for", () => {
    expect(src).toMatch(/setFocusMessage\(true\); setFocusSection\(false\)/)
  })
})

describe("the unlock dialog says unlock, not log in", () => {
  it("the button of the unlock host is 'Desbloquear', never 'Assinar e entrar'", () => {
    const host = readFileSync(join(__dirname, '../src/components/auth/UnlockHost.tsx'), 'utf8')
    expect(host).toMatch(/<LocalKeyStep unlocking /)
    expect(t('auth.local.unlock')).toBe('Desbloquear')
    expect(t('auth.local.unlock')).not.toBe(t('auth.local.connect'))
    const login = readFileSync(join(__dirname, '../src/pages/Login.tsx'), 'utf8')
    expect(login).toContain("t(unlocking ? 'auth.local.unlock' : isReturning ? 'auth.local.connect' : 'auth.local.connectNew')")
  })
})

describe("the Gen-2 escrow type is not called unavailable while it runs", () => {
  it("the label names the test network and does not say unavailable", () => {
    const label = t('labels.escrowType.multisigTaproot')
    expect(label).toBe('Bitcoin Taproot com 3 árbitros (rede de teste)')
    expect(label).not.toMatch(/dispon/i)
  })
})

describe("dispute: who wrote the reason and the recovery card stays out of a dispute", () => {
  it("the reason section names its author, with a plain fallback", () => {
    const src = readFileSync(join(__dirname, '../src/components/trade/TradeDisputePanel.tsx'), 'utf8')
    expect(t('trade.dispute.reasonBy', { party: 'Comprador' })).toBe('Motivo · Comprador')
  })
  it("the recovery 'not confirmed' line and the regenerate button are not shown while the escrow is disputed", () => {
    const src = readFileSync(join(__dirname, '../src/components/trade/Gen2EscrowPanel.tsx'), 'utf8')
    expect(src).toContain("!promptOn && !final && !ended && steps.status !== 'DISPUTED'")
    expect(src).toContain("!(final && view.recovery !== 'generated') && !ended && steps.status !== 'DISPUTED'")
  })
})

describe("after a decision the address step is only for the favored party and the key wait has a notice", () => {
  const fee = (kind: string, path = 'SELLER_WITH_QUORUM') => ({ kind, path })
  it("a refund decision is against the buyer, a release decision against the seller", () => {
    expect(decisionAgainstMe(fee('REFUND'), 'BUYER')).toBe(true)
    expect(decisionAgainstMe(fee('REFUND'), 'SELLER')).toBe(false)
    expect(decisionAgainstMe(fee('RELEASE'), 'SELLER')).toBe(true)
    expect(decisionAgainstMe(fee('RELEASE'), 'BUYER')).toBe(false)
  })
  it("the cooperative release and no plan are never 'against' anyone", () => {
    expect(decisionAgainstMe(fee('RELEASE', 'BILATERAL'), 'SELLER')).toBe(false)
    expect(decisionAgainstMe(fee('REFUND', 'BILATERAL'), 'BUYER')).toBe(false)
    expect(decisionAgainstMe(null, 'BUYER')).toBe(false)
  })
  it("the panel hides the step for the other party and says why, and says what it waits for on keys", () => {
    const src = readFileSync(join(__dirname, '../src/components/trade/Gen2EscrowPanel.tsx'), 'utf8')
    expect(src).toContain("(mine?.next === 'authorize-destination' || (mine?.next === 'sign-spend' && !spendMine)) && decisionAgainstMe(due, role, decisionRuling)")
    expect(src).toContain("t('escrow.gen2.decisionOther')")
    expect(src).toContain("next === 'wait-for-other-keys'")
    expect(t('escrow.gen2.waitKeys')).toBe('Sua chave está registrada. O escrow ainda espera as outras chaves. Esta tela se atualiza sozinha.')
    expect(t('escrow.gen2.decisionOther')).not.toMatch(/prazo|US\$|BTC/)
  })
})

describe("extra conditions on the panel labels", () => {
  const panel = readFileSync(join(__dirname, '../src/components/trade/Gen2EscrowPanel.tsx'), 'utf8')
  it("M1: the step kind is dropped for the party the decision went against (the wiring itself)", () => {
    expect(panel).toContain("const kind = mine && !lostDecision ? (spendMine ? 'spend' : mine.next === 'sign-spend' ? undefined : KIND_OF_NEXT[mine.next])")
    expect(panel).toContain("const lostDecision = (mine?.next === 'authorize-destination' || (mine?.next === 'sign-spend' && !spendMine)) && decisionAgainstMe(due, role, decisionRuling)")
    expect(panel).toContain("{lostDecision && <p role=\"status\"")
  })
  it("B2: from the recorded ruling the loser already has no address step, before any spend plan exists", () => {
    expect(decisionAgainstMe(null, 'BUYER', 'REFUND')).toBe(true)
    expect(decisionAgainstMe(null, 'SELLER', 'RELEASE')).toBe(true)
    expect(decisionAgainstMe(null, 'SELLER', 'REFUND')).toBe(false)
    expect(decisionAgainstMe(null, 'BUYER', 'SPLIT')).toBe(false)
    expect(decisionAgainstMe(null, 'BUYER', null)).toBe(false)
    expect(decisionAgainstMe({ kind: 'RELEASE', path: 'BILATERAL' }, 'SELLER', 'RELEASE')).toBe(false)
  })
  it("B2: the trade page hands the panel the ruling only once the arbiter decided", () => {
    const page = readFileSync(join(__dirname, '../src/pages/Trade.tsx'), 'utf8')
    expect(page).toContain("decisionRuling={dispute && (dispute.status === 'ARBITRATED' || dispute.status === 'RESOLVED') ? dispute.ruling : null}")
  })
  it("B4: the reason title names the opener, and falls back to the plain title without one", () => {
    const who = (id: string) => (id === 'seller-1' ? 'Vendedor' : 'Comprador')
    expect(disputeReasonTitle('seller-1', who)).toBe('Motivo · Vendedor')
    expect(disputeReasonTitle('buyer-1', who)).toBe('Motivo · Comprador')
    expect(disputeReasonTitle('', who)).toBe('Motivo')
    expect(disputeReasonTitle(undefined, who)).toBe('Motivo')
    const dp = readFileSync(join(__dirname, '../src/components/trade/TradeDisputePanel.tsx'), 'utf8')
    expect(dp).toContain('<Section title={disputeReasonTitle(dispute.openedBy, partyLabel)}>')
  })
})

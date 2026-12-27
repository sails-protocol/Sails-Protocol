import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { t } from '../src/i18n'
import { CATALOGS } from '../src/i18n/catalog'
import { decisionAgainstMe, dueSpend, markPaymentOpen, markRefusal, refundDecision, payGate, releaseCheckOpen, spendActionKey, spendSelection, spendTurn, type Gen2Next } from '../src/lib/gen2Steps'
import { deriveTradeState, type TradeStateInput } from '../src/lib/tradeState'

const src = (f: string) => readFileSync(join(__dirname, '../src', f), 'utf8')
const panel = src('components/trade/Gen2EscrowPanel.tsx')

// What the node sends: spendFee only while the due spend has no plan, spendSigning from then on.
const fee = (kind: string, path: string) => ({ spendFee: { kind, path }, spendSigning: null })
const plan = (kind: string, path: string) => ({ spendFee: null, spendSigning: { kind, path } })
const RELEASE = ['RELEASE', 'BUYER_WITH_QUORUM'] as const, REFUND = ['REFUND', 'SELLER_WITH_QUORUM'] as const

const buyer = (payGate: TradeStateInput['payGate']): TradeStateInput => ({
  tradeStatus: 'ACTIVE', escrowStatus: 'FUNDS_LOCKED', signingRoundKind: null, isBuyer: true, isSeller: false,
  createdAt: '2026-11-01T09:00:00.000Z', escrowCreatedAt: '2026-11-01T09:30:00.000Z', lockedAt: '2026-11-01T10:00:00.000Z',
  completedAt: null, cancelledAt: null, releaseInPanel: true, payGate,
})

describe('a decided spend keeps its own path once its plan exists', () => {
  // The plan exists when the person opened the signer and left without signing, or when an operator asked for the spend first.
  it.each([[RELEASE, 'BUYER', 'SELLER', 'spend'], [REFUND, 'SELLER', 'BUYER', 'spendRefund']] as const)('%s: the same request, button and loser before and after the plan', ([kind, path], winner, loser, button) => {
    for (const steps of [fee(kind, path), plan(kind, path)]) {
      const due = dueSpend(steps)
      expect(spendSelection(due)).toStrictEqual({ kind }) // never cooperative: that path needs the loser's signature
      expect(spendActionKey(due)).toBe(`escrow.gen2.action.${button}`)
      expect(decisionAgainstMe(due, loser)).toBe(true)
      expect(decisionAgainstMe(due, winner)).toBe(false)
    }
  })
  it('only the favored party signs: with a plan, who it still waits for; before it, who the node asks to start', () => {
    for (const [[kind, path], winner, loser] of [[RELEASE, 'BUYER', 'SELLER'], [REFUND, 'SELLER', 'BUYER']] as const) {
      const made = { spendFee: null, spendSigning: { kind, path, awaitingParties: [winner] } }
      expect(spendTurn('DISPUTED', winner, 'sign-spend', 0, made)).toBe(true) // back from the signer without signing, or an operator asked first
      expect(spendTurn('DISPUTED', winner, 'sign-spend', 0, { ...made, spendSigning: { ...made.spendSigning, awaitingParties: [] } })).toBe(false)
      for (const next of ['sign-spend', 'request-spend', 'wait-for-spend'] as Gen2Next[]) {
        expect(spendTurn('DISPUTED', loser, next, 0, made)).toBe(false)
        expect(spendTurn('DISPUTED', loser, next, 0, fee(kind, path))).toBe(false)
      }
      expect(spendTurn('DISPUTED', winner, 'request-spend', 0, fee(kind, path))).toBe(true)
    }
  })
  it('a decision that changed: the plan of the earlier one gives nobody a signature', () => {
    // The seller had won and a plan was recorded; the ruling is now a release. The node still lists the old plan to the seller (next sign-spend).
    for (const now of [fee(...RELEASE), { spendFee: null, spendSigning: { kind: 'RELEASE', path: 'BUYER_WITH_QUORUM', awaitingParties: ['BUYER'] } }]) {
      expect(spendTurn('DISPUTED', 'SELLER', 'sign-spend', 0, now)).toBe(false)
      expect(decisionAgainstMe(dueSpend(now), 'SELLER')).toBe(true) // the panel says the decision went to the other party
      expect(spendSelection(dueSpend(now))).toStrictEqual({ kind: 'RELEASE' })
    }
    expect(spendTurn('DISPUTED', 'BUYER', 'request-spend', 0, fee(...RELEASE))).toBe(true)
  })
  it('no plan and no fee reading: nothing is asked for; a node that sends neither field keeps the previous rule', () => {
    const none = { spendFee: null, spendSigning: null }
    for (const status of ['DISPUTED', 'PAYMENT_PENDING']) for (const next of ['sign-spend', 'request-spend'] as Gen2Next[]) expect(spendTurn(status, 'SELLER', next, 0, none)).toBe(false)
    expect(spendTurn('PAYMENT_PENDING', 'SELLER', 'request-spend', 0, {})).toBe(true)
    expect(spendTurn('PAYMENT_PENDING', 'BUYER', 'sign-spend', 0, {})).toBe(true)
    expect(spendTurn('DISPUTED', 'SELLER', 'sign-spend', 0, {})).toBe(false)
    expect(spendTurn('FUNDS_LOCKED', 'BUYER', 'sign-spend', 0, none)).toBe(true) // the refund by agreement
  })
  it('the release by agreement is asked by name, before and after its plan, and with a node that sends neither field', () => {
    for (const steps of [fee('RELEASE', 'BILATERAL'), plan('RELEASE', 'BILATERAL'), {}, { spendFee: null, spendSigning: null }]) {
      expect(spendSelection(dueSpend(steps))).toEqual({ kind: 'RELEASE', cooperative: true })
      expect(decisionAgainstMe(dueSpend(steps), 'SELLER')).toBe(false)
    }
  })
  it('the panel reads the due spend in the request, the button and the lost decision, never spendFee alone', () => {
    expect(panel).toContain('const due = dueSpend(steps)')
    expect(panel).toContain(': spendSelection(due) }')
    expect(panel).toContain("kind === 'spend' ? spendActionKey(due)")
    expect(panel).toContain('decisionAgainstMe(due, role, decisionRuling)')
    expect(panel).toContain('spendTurn(steps.status, role, myRole.next as Gen2Next, signedSpendCount(myRole.signed), steps)')
    expect(panel).toContain("spendMine ? 'spend' : mine.next === 'sign-spend' ? undefined : KIND_OF_NEXT[mine.next]")
    expect(panel).not.toMatch(/(mine|myRole|roles|r)\??\.pending\b/) // it may hold the plan of an earlier decision
    expect(panel.match(/spendFee/g)).toHaveLength(1) // the refusal of the network fee, which only spendFee carries
  })
})

describe('the seller is told to check the payment before every release by agreement', () => {
  const due = { path: 'BILATERAL' }
  it('also when the payment mark closed a refund the seller had signed', () => {
    for (const agreement of ['none', 'dead'] as const) for (const d of [due, null]) expect(releaseCheckOpen('SELLER', 'spend', agreement, d)).toBe(true)
  })
  it('not for the buyer, another step, a refund or a decided spend', () => {
    expect(releaseCheckOpen('BUYER', 'spend', 'none', due)).toBe(false)
    expect(releaseCheckOpen('SELLER', 'destination', 'none', due)).toBe(false)
    expect(releaseCheckOpen('SELLER', undefined, 'dead', due)).toBe(false)
    expect(releaseCheckOpen('SELLER', 'spend', 'continue', due)).toBe(false)
    expect(releaseCheckOpen('SELLER', 'spend', 'none', { path: 'SELLER_WITH_QUORUM' })).toBe(false)
  })
  it('the panel shows the check with nothing else in the condition', () => {
    expect(panel).toContain('{releaseCheckOpen(role, kind, agreement, due) && <div className="flex flex-col gap-1">{releaseCheckKeys(paymentMethod, { panel: true, canDispute: !!canDispute }).map(')
  })
})

describe('a node that refuses the payment mark (canMark false)', () => {
  it("nothing on the screen tells the buyer to mark it: the next step says not to pay, with no order and no button", () => {
    for (const [next, agreement] of [['mark-payment', 'none'], ['sign-spend', 'decide']] as const) for (const canPay of [false, undefined]) {
      const gate = payGate('BUYER', 'FUNDS_LOCKED', next, agreement, false, false, canPay, false)
      expect(gate).toBe('blocked')
      const s = deriveTradeState(buyer(gate))
      expect(s.instructions).toBe('hidden')
      expect(s.action).toMatchObject({ title: t('escrow.action.payHold.title'), canDispute: true })
      expect(s.action.primary).toBeUndefined()
      expect(JSON.stringify(s.action)).not.toMatch(/marcar|marque/i)
    }
    expect(panel).toContain('markPaymentOpen(next, role, agreement, proceed, refundRecorded) && !markRefused && !payShut && (')
    expect(panel).toContain('const payHeld = steps?.allowed?.canPay === false || markRefused')
    expect(panel).toContain("(myRole?.next === 'mark-payment' && markRefused)") // nor is it shown as the buyer's turn
  })
  it('the reason shows only where the answer of the node leaves one, and only with the dispute open', () => {
    const signed = (...signedBy: string[]) => ({ kind: 'REFUND' as const, path: 'BILATERAL' as const, txid: 'r', signedBy, awaitingParties: ['BUYER'] })
    const no = { canMark: false, canDispute: true }
    expect(markRefusal('mark-payment', no, null)).toBe('unproven')
    expect(markRefusal('sign-spend', no, signed('SELLER'))).toBe('refundSigned')
    // Asked but not signed, a cancelled trade, a missing destination, a stored spend: none of them is an unproven deposit.
    for (const next of ['sign-spend', 'wait-for-spend', 'authorize-destination', 'wait-for-other-destination', 'wait-for-confirmations', undefined]) for (const r of [null, undefined, signed()]) expect(markRefusal(next, no, r)).toBeNull()
    for (const canMark of [true, undefined]) for (const r of [null, signed('SELLER')]) expect(markRefusal('mark-payment', { canMark, canDispute: true }, r)).toBeNull()
    for (const canDispute of [false, undefined]) for (const r of [null, signed('SELLER')]) expect(markRefusal('mark-payment', { canMark: false, canDispute }, r)).toBeNull()
  })
  it('the buyer who already signed is never told not to sign: the existing text says so, with the dispute', () => {
    const signed = (...signedBy: string[]) => ({ kind: 'REFUND' as const, path: 'BILATERAL' as const, txid: 'r', signedBy, awaitingParties: [] })
    for (const by of [['BUYER'], ['SELLER', 'BUYER']]) expect(markRefusal('wait-for-spend', { canMark: false, canDispute: true }, signed(...by))).toBe('signedByMe')
    expect(deriveTradeState(buyer('signedByMe')).action).toMatchObject({ title: t('escrow.action.payHold.title'), description: t('escrow.error.refundSignedByBuyer'), canDispute: true })
    expect(panel).toContain("{shownAgreement === 'buyer-signed' && refusal === 'signedByMe' && <p className=\"text-sm text-brand-text\">{t('escrow.error.refundSignedByBuyer')}</p>}")
  })
  it('no mark, and an answer that does not say whether the dispute is open: closed, no signature and no text until the next reading', () => {
    expect(refundDecision({ canMark: false })).toBe('closed')
    expect(markRefusal('mark-payment', { canMark: false }, { kind: 'REFUND', path: 'BILATERAL', txid: 'r', signedBy: ['SELLER'], awaitingParties: ['BUYER'] })).toBeNull()
  })
  it('an older node that sends no `allowed` at all: the usual warning and the signature stay', () => {
    expect(refundDecision(undefined)).toBe('pay')
    expect(markRefusal('mark-payment', undefined, { kind: 'REFUND', path: 'BILATERAL', txid: 'r', signedBy: ['SELLER'], awaitingParties: ['BUYER'] })).toBeNull()
  })
  it('next to the refund request: do not sign when no mark is taken, whoever signed; the usual warning when it is; no signature when the dispute is closed too', () => {
    // The seller's signature is not an input: a request nobody signed yet gets the same warning.
    expect(refundDecision.length).toBe(1)
    expect(refundDecision({ canMark: false, canDispute: true })).toBe('dont-sign')
    for (const canDispute of [true, false]) expect(refundDecision({ canMark: true, canDispute })).toBe('pay')
    expect(refundDecision({ canMark: false, canDispute: false })).toBe('closed')
    const box = panel.slice(panel.indexOf("{shownAgreement === 'decide' && ("), panel.indexOf("{shownAgreement === 'seller-signed'"))
    const at = (x: string) => { expect([x, box.split(x).length]).toEqual([x, 2]); return box.indexOf(x) }
    // The warning comes before the button, and the button is offered only inside the block that 'closed' takes away.
    expect(at("{decision !== 'closed' && (")).toBeLessThan(at("t(decision === 'dont-sign' ? 'escrow.action.refundStarted.alreadyPaid' : payHeld ? 'escrow.refund.decide.warningPaid' : 'escrow.refund.decide.warning')"))
    expect(at("'escrow.action.refundStarted.alreadyPaid'")).toBeLessThan(at("open('spend')"))
    expect(at("open('spend')")).toBeLessThan(at('            </>'))
    // "Follow with the payment" and its text are gone with the mark refused.
    expect(box).toContain("{!payHeld && !refundWaiting && <p className=\"text-sm text-brand-text-secondary\">{t('escrow.refund.decide.pay')}</p>}")
    expect(box).toMatch(/\{!payHeld && !refundWaiting && <Button [^\n]*followWithPayment\(\)/)
  })
  it('each reason has its own text under the same title, in the five languages, and none tells anyone to mark the payment', () => {
    const says = (g: TradeStateInput['payGate']) => deriveTradeState(buyer(g)).action
    expect(says('unproven')).toMatchObject({ title: t('escrow.action.payHold.title'), description: t('escrow.action.payHold.depositUnconfirmed'), canDispute: true })
    expect(says('refundSigned')).toMatchObject({ title: t('escrow.action.payHold.title'), description: t('escrow.action.refundStarted.alreadyPaid'), canDispute: true })
    for (const g of ['unproven', 'refundSigned'] as const) expect(deriveTradeState(buyer(g)).instructions).toBe('hidden')
    for (const k of ['escrow.action.payHold.depositUnconfirmed', 'escrow.action.refundStarted.alreadyPaid'] as const) {
      const texts = (['pt-BR', 'en', 'es', 'fr', 'de'] as const).map((l) => String(CATALOGS[l][k]))
      expect(new Set(texts).size).toBe(5)
      for (const x of texts) expect(x).not.toMatch(/marque o pagamento|mark the payment|marca el pago|marquez le paiement|markiere/i)
    }
    expect(panel).toContain("const gate = step === 'blocked' && refusal ? refusal : step")
  })
  it('canMark true or absent: as before', () => {
    for (const canMark of [true, undefined]) {
      expect(payGate('BUYER', 'FUNDS_LOCKED', 'mark-payment', 'none', false, false, false, canMark)).toBe('hold')
      expect(payGate('BUYER', 'FUNDS_LOCKED', 'mark-payment', 'none', false, false, true, canMark)).toBe('open')
    }
    expect(payGate('BUYER', 'FUNDS_LOCKED', 'authorize-destination', 'none', false, false, false, false)).toBe('mine') // an earlier step stays the reason
    expect(markPaymentOpen('mark-payment', 'BUYER')).toBe(true)
  })
})

describe('a deposit of another amount and a refund that has to wait', () => {
  it('next to the address the seller reads not to send again nor top up the difference', () => {
    const block = panel.slice(panel.indexOf('{view.depositTo && '), panel.indexOf('{view.doNotResend'))
    expect(block).toContain("{steps.depositMismatch && <Alert tone=\"warning\">{t('escrow.gen2.deposit.mismatchDoNotSend')}</Alert>}")
    expect(block.indexOf('mismatchDoNotSend')).toBeLessThan(block.indexOf('view.depositTo.address}</code>'))
  })
  it('asking has its hour; signing a request already made says the buyer may sign first', () => {
    expect(panel).toContain("t(shownAgreement === 'continue' ? 'escrow.refund.heldSignUntil' : 'escrow.refund.heldUntil', { date: formatDateTime(held.until) })")
    for (const l of ['pt-BR', 'en', 'es', 'fr', 'de'] as const) for (const k of ['escrow.refund.heldUntil', 'escrow.refund.heldSignUntil'] as const) expect(CATALOGS[l][k]).toContain('{date}')
  })
})

describe('the payment details wait for the node', () => {
  const page = src('pages/Trade.tsx')
  it("the page starts closed and stays so until the panel's first answer", () => {
    expect(deriveTradeState(buyer('loading')).instructions).not.toBe('active')
    expect(deriveTradeState(buyer('open')).instructions).toBe('active')
    expect(page).toMatch(/useState<[^>]*'loading'>\('loading'\)/)
    expect(page).toContain("useEffect(() => { setGen2PayGate('loading')")
    expect(panel).toContain('if (steps && !returning) onPayGate?.(gate)')
  })
  it("'follow with the payment' opens them only from a new read of the node that still has the request", () => {
    const body = panel.slice(panel.indexOf('const followWithPayment = async'), panel.indexOf('const skip = '))
    const read = body.indexOf('const fresh = await read()') // the panel's one read of the node (readWarning.test.ts)
    const check = body.indexOf('if (refundAgreement(fresh.status, role, fresh.roles'), open = body.indexOf('setProceed(true)')
    expect(read).toBeGreaterThan(0)
    expect(check).toBeGreaterThan(read)
    expect(open).toBeGreaterThan(check)
    expect(body).toContain("refundSigning) === 'decide') {")
    expect(panel.match(/setProceed\(true\)/g)).toHaveLength(1)
  })
})

describe('the chat never takes a message it could not hand over', () => {
  it('a closed connection returns false before anything is sent, and the box keeps the text', () => {
    const send = src('pages/Trade.tsx').split('const handleSend = (content: string): boolean => {')[1].trimStart()
    expect(send.startsWith("if (chatState !== 'open' || !channelRef.current) return false")).toBe(true)
    expect(src('components/chat/ChatWindow.tsx')).toContain("if (onSend(text)) { setInput(''); track(text, ++keyRef.current) }")
  })
})

it('the texts of a lost reply and of a refusal are different in the five languages', () => {
  for (const l of ['pt-BR', 'en', 'es', 'fr', 'de'] as const) expect(CATALOGS[l]['escrow.gen2.sendUnconfirmed']).not.toBe(CATALOGS[l]['escrow.gen2.sendFailed'])
  expect(t('escrow.gen2.sendUnconfirmed').length).toBeGreaterThan(20)
})

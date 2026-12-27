import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { findEquivalentOpener, returnTarget } from '../src/components/ui/openerFocus'

const src = (p: string) => readFileSync(join(__dirname, '../src', p), 'utf8')

// The repo runs Jest in node without a DOM, so the page is a few fake elements that answer what the code asks of them.
type Fake = HTMLElement & { id: string }
const el = (id: string, text: string, opts: { connected?: boolean; inDialog?: boolean; label?: string } = {}): Fake => ({
  id, textContent: text, isConnected: opts.connected ?? true,
  closest: (sel: string) => (opts.inDialog && sel === '[role=dialog]' ? ({} as Element) : null),
  getAttribute: (n: string) => (n === 'aria-label' ? opts.label ?? null : null),
}) as unknown as Fake
const page = (controls: Fake[], main?: Fake) => ({
  querySelectorAll: () => controls,
  querySelector: (s: string) => (s === 'main' ? main ?? null : null),
}) as unknown as ParentNode

describe("cancelling a dialog returns focus to its opener, even when the page replaced the opener's node", () => {
  const sig = { text: 'Desbloquear neste dispositivo', label: '' }
  const main = el('main', 'page')

  it("the recorded node is still on the page: it gets the focus", () => {
    const o = el('u0', sig.text)
    expect(returnTarget([o], sig, page([o], main))?.id).toBe('u0')
  })
  it("the node was replaced while the dialog was open: the equivalent control gets the focus", () => {
    const gone = el('u0', sig.text, { connected: false })
    const now = el('u1', sig.text)
    expect(returnTarget([gone], sig, page([el('x', 'Outro'), now], main))?.id).toBe('u1')
  })
  it("a control inside the dialog is never taken for the opener", () => {
    const inside = el('in', sig.text, { inDialog: true })
    expect(findEquivalentOpener(sig, page([inside]))).toBeNull()
  })
  it("two identical controls (two 'Desbloquear neste dispositivo'): none is chosen, the main area gets the focus (M1)", () => {
    const gone = el('u0', sig.text, { connected: false })
    const a = el('a', sig.text), b = el('b', sig.text)
    expect(findEquivalentOpener(sig, page([a, b]))).toBeNull()
    expect(returnTarget([gone], sig, page([a, b], main))?.id).toBe('main')
  })
  it("the accessible name is part of the match (B3)", () => {
    const named = { text: 'Abrir', label: 'Abrir chat' }
    const plain = el('p', 'Abrir')
    const right = el('r', 'Abrir', { label: 'Abrir chat' })
    expect(findEquivalentOpener(named, page([plain, right]))?.id).toBe('r')
    expect(findEquivalentOpener({ text: 'Abrir', label: '' }, page([plain, right]))?.id).toBe('p')
  })
  it("the control is gone for good: the main area gets the focus, never the body", () => {
    const gone = el('u0', sig.text, { connected: false })
    expect(returnTarget([gone], sig, page([el('x', 'Outro')], main))?.id).toBe('main')
  })
  it("no opener was recorded: nothing is forced", () => {
    expect(returnTarget([null], null, page([], main))).toBeNull()
  })
  it("the dialog hook uses it on close", () => {
    const s = src('components/ui/openerFocus.ts')
    expect(s).toContain('const o = returnTarget(opener.current, sig)')
    expect(s).toContain('signature.current = o ? signatureOf(o) : null')
  })
  it("UnlockHost does not override the return on cancel", () => {
    expect(src('components/auth/UnlockHost.tsx')).toMatch(/if \(!unlockedRef\.current\) return/)
  })
})

import { assetLabelKey, payLabelKey } from '../src/lib/tradeState'
import { focusIsIdle } from '../src/lib/focusIdle'
import { refundAgreement } from '../src/lib/gen2Steps'
import { formatMessage } from '../src/i18n'
import { CATALOGS } from '../src/i18n/catalog'
import type { Locale } from '../src/lib/locale'

const LOCALES: Locale[] = ['pt-BR', 'en', 'es', 'fr', 'de']
const msg = (loc: Locale, key: string) => formatMessage(loc, CATALOGS[loc][key as keyof (typeof CATALOGS)[Locale]] as never)

describe("after a dispute the buyer's two top figures have different names", () => {
  it("'Valor do trade' (USD) and the asset line are not the same label, in the five languages", () => {
    expect(assetLabelKey(true)).toBe('trade.amounts.quantity')
    expect(assetLabelKey(false)).toBe('trade.amounts.youReceive')
    for (const loc of LOCALES) expect(msg(loc, payLabelKey(true))).not.toBe(msg(loc, assetLabelKey(true)))
    expect(src('pages/Trade.tsx')).toContain("label: t(assetLabelKey(!!dispute))")
  })
})

describe("the key wait never states who is missing as a fact (5g-3)", () => {
  // The node answers only the caller's own role, so the screen cannot tell "the other party" from "the operators".
  it("the wait text says only what the node knows about the asker (own key registered, the escrow waits for the other keys), in the five languages", () => {
    const re: Record<string, RegExp> = { 'pt-BR': /espera as outras chaves/, en: /waiting for the other keys/, es: /espera las otras claves/, fr: /attend encore les autres clés/, de: /wartet noch auf die anderen Schlüssel/ }
    for (const loc of LOCALES) {
      expect(msg(loc, 'escrow.gen2.waitKeys')).toMatch(re[loc])
      // nothing about who is missing: neither the other party nor the operators
      expect(msg(loc, 'escrow.gen2.waitKeys')).not.toMatch(/outra parte|operadora|other party|operators|otra parte|operadores|autre partie|opérateurs|andere Partei|Betreiber/i)
    }
  })
  it("the panel shows that one text for the step, with no lookup of the other party's role", () => {
    const p = src('components/trade/Gen2EscrowPanel.tsx')
    expect(p).toContain("t('escrow.gen2.waitKeys')")
    expect(p).not.toContain('waitKeysKey')
    expect(src('lib/gen2Steps.ts')).not.toContain('waitKeysKey')
  })
})

describe("a re-read of the same trade does not unmount the page (5g-2)", () => {
  it("the loading screen and the escrow reset only apply the first time a trade is shown", () => {
    const p = src('pages/Trade.tsx')
    expect(p).toContain('const refresh = shownIdRef.current === shownKey')
    expect(p).toContain("const shownKey = `${id}:${user?.id ?? ''}`")
    expect(p).toContain('if (!refresh) setLoading(true)')
    expect(p).toContain('if (!refresh) { setEscrow(null); lastEscrowStatusRef.current = undefined }')
    expect(p).toMatch(/setTrade\(t\)\n\s+shownIdRef\.current = shownKey/)
  })
})

describe("after signing the terms or creating the escrow, focus goes to the next step, not the body", () => {
  it("focusIsIdle: nothing focused, the body, or the step's own region are idle; a text field elsewhere (the chat) is not (M2)", () => {
    const body = { contains: () => false } as unknown as Element
    const region = { contains: (n: unknown) => n === inside } as unknown as Element
    const inside = {} as Element, chat = {} as Element
    expect(focusIsIdle(null, body, [region])).toBe(true)
    expect(focusIsIdle(body, body, [region])).toBe(true)
    expect(focusIsIdle(inside, body, [region])).toBe(true)
    expect(focusIsIdle(chat, body, [region])).toBe(false)
    expect(focusIsIdle(chat, body, [null])).toBe(false)
  })
  it("the commitment step moves focus only on success, after the modal closed, and hands the page the same idle check", () => {
    const c = src('components/trade/CommitmentStep.tsx')
    expect(c).toMatch(/<section ref=\{regionRef\} tabIndex=\{-1\} aria-label=\{t\('commitment\.title'\)\}/)
    expect(c).toContain('if (!failed) { signedRef.current = true; setFocusRegion(true) }')
    expect(c).toContain('if (!focusRegion || confirming) return')
    expect(c).toContain('if (idle()) regionRef.current?.focus()')
    expect(c).toContain('const next = signedRef.current && idle(); signedRef.current = false; onReady(next)')
    expect(c).not.toContain('onSigned')
  })
  it("the page focuses the action card only when the step says the person has not moved on", () => {
    const p = src('pages/Trade.tsx')
    expect(p).toContain('onReady={(focusNext) => { setCommittedTradeId(trade.id); if (focusNext) setFocusStep(true) }}')
    expect(p).toContain("(stepRef.current ?? document.getElementById('main-content'))?.focus()")
    expect(p).not.toContain('signedHereRef')
  })
  it("the action card is the focus target, and the page passes its ref (B4)", () => {
    expect(src('components/trade/CurrentActionCard.tsx')).toMatch(/<section\n\s+ref=\{cardRef\}\n\s+tabIndex=\{-1\}/)
    expect(src('pages/Trade.tsx')).toMatch(/<CurrentActionCard\n\s+cardRef=\{stepRef\}/)
  })
  it("creating the escrow asks for the same focus", () => {
    expect(src('pages/Trade.tsx')).toMatch(/toast\.success\(t\('trade\.toast\.escrowCreated'\)\)\n\s+setFocusStep\(true\)/)
  })
})

describe("smaller focus and label fixes", () => {
  it("B1: 'opened by someone else' reads 'by one of the parties', in the five languages", () => {
    expect(msg('pt-BR', 'trade.dispute.byOther')).toBe('por uma das partes')
    expect(msg('en', 'trade.dispute.byOther')).toBe('by one of the parties')
    expect(msg('es', 'trade.dispute.byOther')).toBe('por una de las partes')
    expect(msg('fr', 'trade.dispute.byOther')).toBe('par l’une des parties')
    expect(msg('de', 'trade.dispute.byOther')).toBe('von einer der Parteien')
  })
  it("B2: the dispute focus mark is set only when the read-back carries the dispute", () => {
    expect(src('pages/Trade.tsx')).toContain('setFocusDispute(!!refreshed.disputes?.length)')
  })
})

import { chooseOpener, forgetPressed, lastPressedControl } from '../src/components/ui/openerFocus'

describe("an old click never opens a dialog the keyboard opened (5h M1)", () => {
  it("any key press forgets the last pressed control; candidates then fall to the control focused before the field", () => {
    const enviar = el('enviar', 'Enviar'), desbloquear = el('desbloquear', 'Desbloquear neste dispositivo'), field = el('input', '')
    const content = { contains: (n: unknown) => n === field } as unknown as Element
    // click "Enviar" (pointerdown records it), Tab to "Desbloquear", Enter: keydown comes before the dialog opens
    forgetPressed(); expect(lastPressedControl()).toBeNull()
    const wrong = chooseOpener(content, [field, enviar, desbloquear])
    expect(wrong?.id).toBe('enviar') // what an un-forgotten lastPressed would pick: the bug
    const right = chooseOpener(content, [field, lastPressedControl(), desbloquear])
    expect(right?.id).toBe('desbloquear')
  })
  it("the module listens to keydown and clears it; a control of an outer dialog stays a valid opener (nested dialogs)", () => {
    const o = src('components/ui/openerFocus.ts')
    expect(o).toContain("document.addEventListener('keydown', forgetPressed, true)")
    expect(o).not.toMatch(/closest\('\[role=dialog\]'\)[^\n]*chooseOpener/)
    const outer = el('outer', 'Filtros avançados', { inDialog: true })
    const content = { contains: () => false } as unknown as Element
    expect(chooseOpener(content, [outer])?.id).toBe('outer')
  })
})

describe("a field inside the opening dialog is never taken for its opener (5g-1)", () => {
  // The dialog's content holds `inside` (the password field with autoFocus, already focused when Radix looks).
  const inside = el('input', '')
  const button = el('btn', 'Desbloquear neste dispositivo')
  const content = { contains: (n: unknown) => n === inside } as unknown as Element
  it("the focused control is inside the content: the control pressed (or focused) before it is the opener", () => {
    expect(chooseOpener(content, [inside, button, null])?.id).toBe('btn')
    expect(chooseOpener(content, [inside, null, button])?.id).toBe('btn')
  })
  it("keyboard open (nothing pressed): the control focused before the field is the opener", () => {
    expect(chooseOpener(content, [inside, null, inside, button])?.id).toBe('btn')
  })
  it("a normal open: the focused control is the opener", () => {
    expect(chooseOpener(content, [button, null])?.id).toBe('btn')
  })
  it("only candidates inside the content or gone: no opener (the close falls back, it never records the field)", () => {
    expect(chooseOpener(content, [inside, el('x', 'a', { connected: false })])).toBeNull()
  })
  it("with the field out of the candidates, closing goes to the button, or its equivalent when replaced, never the body", () => {
    const sig = { text: 'Desbloquear neste dispositivo', label: '' }
    const o = chooseOpener(content, [inside, button])
    expect(returnTarget([o], sig, page([button], el('main', 'm')))?.id).toBe('btn')
    const replaced = el('btn2', sig.text)
    const gone = el('btn', sig.text, { connected: false })
    expect(returnTarget([gone], sig, page([replaced], el('main', 'm')))?.id).toBe('btn2')
    expect(returnTarget([gone], sig, page([], el('main', 'm')))?.id).toBe('main')
  })
  it("the hook asks currentOpener about the content it is opening", () => {
    expect(src('components/ui/openerFocus.ts')).toContain('currentOpener(e.target instanceof Element ? e.target : null)')
  })
})

import { roundFailureText } from '../src/lib/roundFailure'

describe("after the payment mark the seller is told why the refund by agreement is gone (5g-4)", () => {
  const SENTENCE: Record<string, RegExp> = {
    'pt-BR': /devolução por acordo não está mais disponível/, en: /refund by agreement is no longer available/, es: /devolución por acuerdo ya no está disponible/,
    fr: /restitution d’un commun accord n’est plus disponible/, de: /einvernehmliche Rückgabe nicht mehr verfügbar/,
  }
  const DISPUTE: Record<string, RegExp> = { 'pt-BR': /abra uma disputa/, en: /open a dispute/, es: /abre una disputa/, fr: /ouvrez un litige/, de: /eröffne einen Streitfall/ }
  it("the line says the refund is over and points to the dispute, in the five languages", () => {
    for (const loc of LOCALES) {
      expect(msg(loc, 'escrow.refund.unavailable')).toMatch(SENTENCE[loc])
      expect(msg(loc, 'escrow.refund.unavailable')).toMatch(DISPUTE[loc])
    }
  })
  it("the panel shows it only to the seller, with the escrow awaiting payment and no refund agreement; there is no refund button then", () => {
    const p = src('components/trade/Gen2EscrowPanel.tsx')
    expect(p).toContain("role === 'SELLER' && steps.status === 'PAYMENT_PENDING' && agreement === 'none' && <p role=\"status\"")
    expect(p).toContain("t('escrow.refund.unavailable')")
    // the refund request is offered only for 'offer', which refundAgreement never returns in PAYMENT_PENDING
    expect(refundAgreement('PAYMENT_PENDING', 'SELLER', { next: 'request-spend', signed: [], pending: [] })).toBe('none')
  })
  it("a 409 GEN2_REFUND_SIGNATURE_NOT_RECORDED (a race) says the same sentence, read by its code", () => {
    const err = Object.assign(new Error('The node said no, in English'), { code: 'GEN2_REFUND_SIGNATURE_NOT_RECORDED', statusCode: 409 })
    expect(roundFailureText(err)).toMatch(SENTENCE['pt-BR'])
    for (const loc of LOCALES) expect(msg(loc, 'escrow.error.refundNotRecorded')).toMatch(SENTENCE[loc])
  })
})

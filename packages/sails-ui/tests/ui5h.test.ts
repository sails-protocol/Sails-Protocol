/**
 * 5h-1: the REAL Radix Dialog and the real useOpenerFocus, in a jsdom built by hand (the repo runs Jest in node and
 * installing jest-environment-jsdom is not allowed). The 5g tests called the handlers directly and passed while the
 * screen failed: with a field that holds the focus at mount (autoFocus) Radix never calls onOpenAutoFocus.
 */
import { readFileSync } from 'node:fs'
import { join } from 'node:path'

// eslint-disable-next-line @typescript-eslint/no-require-imports
const { JSDOM } = require('jsdom')

type Mod = { React: typeof import('react'); createRoot: typeof import('react-dom/client').createRoot; Dialog: typeof import('@radix-ui/react-dialog'); act: (fn: () => unknown) => Promise<void>; useOpenerFocus: typeof import('../src/components/ui/openerFocus').useOpenerFocus }
let m: Mod
let win: Window & typeof globalThis
let root: ReturnType<Mod['createRoot']>

const wait = (ms = 60) => m.act(async () => { await new Promise((r) => setTimeout(r, ms)) })
const q = <T extends Element>(sel: string) => win.document.querySelector(sel) as T
const active = () => (win.document.activeElement as HTMLElement | null)?.getAttribute('data-id') ?? win.document.activeElement?.tagName
const press = (el: Element, key: string) => el.dispatchEvent(new win.KeyboardEvent('keydown', { key, bubbles: true, cancelable: true }))

beforeAll(() => {
  const dom = new JSDOM('<!doctype html><html><body><div id="app"></div></body></html>', { url: 'http://localhost/', pretendToBeVisual: true })
  win = dom.window
  const g = globalThis as unknown as Record<string, unknown>
  for (const k of ['window', 'document', 'navigator', 'HTMLElement', 'Element', 'Node', 'Event', 'KeyboardEvent', 'MouseEvent', 'FocusEvent', 'CustomEvent', 'MutationObserver', 'getComputedStyle', 'requestAnimationFrame', 'cancelAnimationFrame', 'DocumentFragment', 'ShadowRoot', 'SVGElement', 'HTMLInputElement', 'HTMLIFrameElement']) {
    try { g[k] = (win as unknown as Record<string, unknown>)[k === 'window' ? 'window' : k] } catch { /* read-only global of node */ }
  }
  g.window = win
  if (!(win as unknown as { CSS?: unknown }).CSS) g.CSS = { escape: (s: string) => s }
  g.IS_REACT_ACT_ENVIRONMENT = true
  // Loaded only now: the document listeners of openerFocus register at import, on the document that exists then.
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const React = require('react'); const rd = require('react-dom/client'); const act = require('react').act
  m = { React, createRoot: rd.createRoot, Dialog: require('@radix-ui/react-dialog'), act, useOpenerFocus: require('../src/components/ui/openerFocus').useOpenerFocus }
  root = m.createRoot(win.document.getElementById('app')!)
})
afterAll(() => { win?.close() })

type Variant = { focusFieldOnOpen: boolean; autoFocus: boolean; decoyFirst?: boolean }
function App({ v }: { v: Variant }) {
  const { React: R, Dialog: D, useOpenerFocus } = m
  const [open, setOpen] = R.useState(false)
  const focus = useOpenerFocus({
    onOpenAutoFocus: v.focusFieldOnOpen ? (e) => { e.preventDefault(); (e.target as HTMLElement).querySelector<HTMLElement>('input[type="password"]')?.focus() } : undefined,
  })
  const h = R.createElement
  return h(R.Fragment, null,
    h('button', { 'data-id': 'send' }, 'Enviar'),
    h('button', { 'data-id': 'unlock', onClick: () => setOpen(true) }, 'Desbloquear neste dispositivo'),
    h(D.Root, { open, onOpenChange: setOpen },
      h(D.Portal, null,
        h(D.Content, { ...focus, 'aria-describedby': undefined },
          h(D.Title, null, 'Desbloquear'),
          v.decoyFirst ? h('input', { 'data-id': 'decoy', type: 'text' }) : null,
          h('input', { 'data-id': 'field', type: 'password', autoFocus: v.autoFocus }),
          h(D.Close, { 'data-id': 'close' } as never, 'Fechar')))))
}
async function mount(v: Variant) {
  await m.act(async () => { root.render(m.React.createElement(App, { v })) })
}
const open = async () => { await m.act(async () => { q<HTMLElement>('[data-id=unlock]').focus(); q<HTMLElement>('[data-id=unlock]').click() }); await wait() }
afterEach(async () => { await m.act(async () => { root.render(null) }) })

describe('real Radix Dialog + useOpenerFocus', () => {
  const variants: [string, Variant][] = [
    ['the field is focused by onOpenAutoFocus (UnlockHost)', { focusFieldOnOpen: true, autoFocus: false }],
    ['the field has autoFocus and no handler focuses it (any other dialog)', { focusFieldOnOpen: false, autoFocus: true }],
  ]
  for (const [name, v] of variants) {
    it(`${name}: the field gets the focus on open`, async () => {
      await mount(v); await open()
      expect(active()).toBe('field')
    })
    it(`${name}: Esc returns the focus to the button that opened it`, async () => {
      await mount(v); await open()
      await m.act(async () => { press(q('[data-id=field]'), 'Escape') }); await wait()
      expect(q('[data-id=field]')).toBeNull()
      expect(active()).toBe('unlock')
    })
    it(`${name}: Fechar returns the focus to the button that opened it`, async () => {
      await mount(v); await open()
      await m.act(async () => { q<HTMLElement>('[data-id=close]').click() }); await wait()
      expect(active()).toBe('unlock')
    })
    it(`${name}: opened by the keyboard after an old click on another button, it returns to the control that opened it`, async () => {
      await mount(v)
      // click "Enviar" with the pointer, then Tab to the other button and press Enter (the keydown forgets the old click)
      await m.act(async () => { q<HTMLElement>('[data-id=send]').dispatchEvent(new win.Event('pointerdown', { bubbles: true })); q<HTMLElement>('[data-id=send]').focus() })
      await m.act(async () => { q<HTMLElement>('[data-id=unlock]').focus(); press(q('[data-id=unlock]'), 'Enter'); q<HTMLElement>('[data-id=unlock]').click() }); await wait()
      expect(active()).toBe('field')
      await m.act(async () => { press(q('[data-id=field]'), 'Escape') }); await wait()
      expect(active()).toBe('unlock')
    })
  }
})

describe('the password field is found by its type, not by being the first input (5i B2)', () => {
  it('a text input before it does not get the focus on open', async () => {
    await mount({ focusFieldOnOpen: true, autoFocus: false, decoyFirst: true }); await open()
    expect(active()).toBe('field')
    await m.act(async () => { press(q('[data-id=field]'), 'Escape') }); await wait()
    expect(active()).toBe('unlock')
  })
})

describe('forgetPressed after a real click (5i B3)', () => {
  it('a pointerdown records the control, any later key forgets it', async () => {
    const { lastPressedControl } = require('../src/components/ui/openerFocus')
    await mount({ focusFieldOnOpen: true, autoFocus: false })
    const send = q<HTMLElement>('[data-id=send]')
    await m.act(async () => { send.dispatchEvent(new win.Event('pointerdown', { bubbles: true })) })
    expect(lastPressedControl()).toBe(send)
    await m.act(async () => { press(send, 'Tab') })
    expect(lastPressedControl()).toBeNull()
  })
})

describe('the unlock dialog does not take the focus with autoFocus', () => {
  const src = (p: string) => readFileSync(join(__dirname, '../src', p), 'utf8')
  it('UnlockHost turns the field autoFocus off and focuses it in onOpenAutoFocus', () => {
    const host = src('components/auth/UnlockHost.tsx')
    expect(host).toMatch(/<LocalKeyStep unlocking autoFocusField=\{false\}/)
    expect(host).toMatch(/onOpenAutoFocus=\{\(e\) => \{ e\.preventDefault\(\).*input\[type="password"\]/)
    expect(src('pages/Login.tsx')).toMatch(/autoFocus=\{autoFocusField\}/)
  })
})

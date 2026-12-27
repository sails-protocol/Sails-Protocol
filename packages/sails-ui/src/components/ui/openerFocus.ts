/**
 * Layer A: focus return for Dialog and Sheet. Radix returns focus only to a `<DialogTrigger>`; a dialog opened
 * from state (`open` + `onOpenChange`) sent focus to BODY, and WebKit never focuses a tapped button, so even the
 * focused-element fallback landed on MAIN. The content records its opener when it opens (the focused control,
 * else the control last pressed) and focuses it again on close. A command inside a menu resolves to the menu's
 * trigger, since the menu is gone by then.
 */
import * as React from 'react'

const OPENER = 'button, a[href], input, select, textarea, summary, [role=button], [role=menuitem], [role=tab], [role=switch], [tabindex]:not([tabindex="-1"])'

let lastPressed: HTMLElement | null = null
// The controls focused most recently, newest first: when the content's own field (autoFocus) took focus before the dialog could look, the opener is the one focused before it.
let recentFocus: HTMLElement[] = []
// Open dialog content -> its opener.
const openers = new WeakMap<Element, HTMLElement | null>()

function resolve(el: HTMLElement | null): HTMLElement | null {
  const menu = el?.closest<HTMLElement>('[role=menu]')
  if (menu?.id) return document.querySelector<HTMLElement>(`[aria-controls="${CSS.escape(menu.id)}"]`) ?? el
  return el
}

/** The control last pressed with the pointer, or null once any key was pressed after it: a dialog opened by the keyboard is opened by the focused control, never by an old click (click "Enviar", Tab to another button, Enter). */
export const lastPressedControl = () => lastPressed
export const forgetPressed = () => { lastPressed = null }

if (typeof document !== 'undefined') {
  document.addEventListener('pointerdown', (e) => {
    const t = e.target instanceof Element ? e.target.closest<HTMLElement>(OPENER) : null
    lastPressed = resolve(t)
  }, true)
  document.addEventListener('keydown', forgetPressed, true)
  document.addEventListener('focusin', (e) => {
    const t = e.target instanceof HTMLElement && e.target.matches(OPENER) ? e.target : null
    if (t) recentFocus = [t, ...recentFocus.filter((x) => x !== t)].slice(0, 6)
  }, true)
}

/** What identifies a control across a re-render that replaces its node: its visible text and accessible name. */
export interface OpenerSignature { text: string; label: string }
const signatureOf = (el: HTMLElement): OpenerSignature => ({ text: (el.textContent ?? '').trim(), label: el.getAttribute('aria-label') ?? '' })

/** The opener's node was replaced while the dialog was open (the page re-rendered under it): the equivalent control now on screen, outside any dialog. Only a single match counts: with two identical controls (two "Desbloquear neste dispositivo") the right one cannot be told, so none is chosen. */
export function findEquivalentOpener(sig: OpenerSignature, root: ParentNode = document): HTMLElement | null {
  if (!sig.text && !sig.label) return null
  const matches = Array.from(root.querySelectorAll<HTMLElement>(OPENER)).filter((el) => {
    if (el.closest('[role=dialog]')) return false
    const s = signatureOf(el)
    return s.text === sig.text && s.label === sig.label
  })
  return matches.length === 1 ? matches[0] : null
}

/** Where focus goes back to when a dialog closes: the recorded opener while it is on the page, else its equivalent, else the main area (never the body). Null when no opener was recorded. */
export function returnTarget(recorded: (HTMLElement | null)[], sig: OpenerSignature | null, root: ParentNode = document): HTMLElement | null {
  const live = recorded.find((el) => el?.isConnected)
  if (live) return live
  if (!sig) return null
  return findEquivalentOpener(sig, root) ?? root.querySelector<HTMLElement>('main')
}

/** The first candidate that is on the page and outside the content being opened: a field inside it (autoFocus, focused at commit, before Radix looks) is never the opener. */
export function chooseOpener(content: Element | null, candidates: (HTMLElement | null)[]): HTMLElement | null {
  return candidates.find((c) => !!c && c.isConnected && !(content && content.contains(c))) ?? null
}

function currentOpener(content: Element | null): HTMLElement | null {
  const a = document.activeElement
  const active = a instanceof HTMLElement && a !== document.body && a.matches(OPENER) ? resolve(a) : null
  return chooseOpener(content, [active, lastPressed, ...recentFocus.map(resolve)])
}

/** Handlers for a Radix Dialog/Sheet Content: compose with the caller's own, which still win when they preventDefault. */
export function useOpenerFocus(props: { onOpenAutoFocus?: (e: Event) => void; onCloseAutoFocus?: (e: Event) => void }) {
  // [opener, the opener of the dialog it sat in]: a dialog opened from another one that closes on the way
  // ("Filtros avançados" in the mobile filter sheet) gives focus back to where the first one was opened.
  const opener = React.useRef<(HTMLElement | null)[]>([])
  const signature = React.useRef<OpenerSignature | null>(null)
  return {
    // Fires on mount, before focus moves into the content: the opener is still the focused (or last pressed) control.
    onOpenAutoFocus: (e: Event) => {
      const o = currentOpener(e.target instanceof Element ? e.target : null)
      const parent = o?.closest('[role=dialog]')
      opener.current = [o, (parent && openers.get(parent)) ?? null]
      signature.current = o ? signatureOf(o) : null
      if (e.target instanceof Element) openers.set(e.target, o)
      props.onOpenAutoFocus?.(e)
    },
    onCloseAutoFocus: (e: Event) => {
      props.onCloseAutoFocus?.(e)
      if (e.defaultPrevented) return
      // Radix skips onOpenAutoFocus when a field inside (autoFocus) already holds the focus at mount: nothing was recorded, so look at what was focused or pressed before it.
      if (opener.current.length === 0 && !signature.current) {
        const o = chooseOpener(e.target instanceof Element ? e.target : null, [lastPressed, ...recentFocus.map(resolve)])
        opener.current = [o, null]
        signature.current = o ? signatureOf(o) : null
      }
      const sig = signature.current
      // The recorded node may be gone (re-render): the equivalent control, else the page's main area, never the body.
      const o = returnTarget(opener.current, sig)
      opener.current = []
      signature.current = null
      if (o && !o.hasAttribute('tabindex') && !o.matches(OPENER)) o.setAttribute('tabindex', '-1')
      if (o) {
        e.preventDefault()
        o.focus()
      }
    },
  }
}

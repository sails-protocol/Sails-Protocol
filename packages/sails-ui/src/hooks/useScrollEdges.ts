/**
 * A strip of options that scrolls sideways (tabs, segmented control): marks the sides that still hide something
 * (`data-more-left` / `data-more-right`, faded by the `scroll-edges` utility) and keeps the current option in view.
 * Only the strip scrolls, never the page.
 */
import { useEffect, type RefObject } from 'react'
import { EDGE_REM, hiddenSides, scrollToShow } from '../lib/scrollEdges'

const CURRENT = '[aria-pressed="true"], [aria-selected="true"], [aria-current="page"]'
const measure = (el: HTMLElement) => ({ left: el.scrollLeft, width: el.clientWidth, content: el.scrollWidth })

/** Brings an option out of the fades. Nothing moves when it already shows. */
function show(el: HTMLElement, item: HTMLElement | null) {
  if (!item) return
  const edge = EDGE_REM * parseFloat(getComputedStyle(document.documentElement).fontSize)
  const start = item.getBoundingClientRect().left - el.getBoundingClientRect().left - el.clientLeft + el.scrollLeft
  el.scrollLeft = scrollToShow(measure(el), { start, width: item.offsetWidth }, edge)
}

export function useScrollEdges(ref: RefObject<HTMLElement | null>, current: string) {
  useEffect(() => {
    const el = ref.current
    if (!el) return
    const mark = () => {
      const more = hiddenSides(measure(el))
      el.toggleAttribute('data-more-left', more.left)
      el.toggleAttribute('data-more-right', more.right)
    }
    // Keyboard only: the browser may leave a focused option half cut, and moving it under a finger would lose the tap.
    const onFocus = (e: FocusEvent) => {
      if (e.target instanceof HTMLElement && e.target !== el && e.target.matches(':focus-visible')) show(el, e.target)
    }
    el.addEventListener('scroll', mark, { passive: true })
    el.addEventListener('focusin', onFocus)
    // The options too: a count or another language changes their width, not the strip's. Only the strip's own size
    // (first paint, a turned phone) or the current option's brings it back into view, so a late count on another
    // option never undoes the person's scroll.
    const sizes = new ResizeObserver((entries) => {
      if (entries.some((e) => e.target === el || e.target.matches(CURRENT))) show(el, el.querySelector<HTMLElement>(CURRENT))
      mark()
    })
    sizes.observe(el)
    for (const child of el.children) sizes.observe(child)
    return () => {
      el.removeEventListener('scroll', mark)
      el.removeEventListener('focusin', onFocus)
      sizes.disconnect()
    }
  }, [ref])

  useEffect(() => { if (ref.current) show(ref.current, ref.current.querySelector<HTMLElement>(CURRENT)) }, [ref, current])
}

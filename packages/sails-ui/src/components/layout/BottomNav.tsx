import { useEffect, useRef } from 'react'
import { Link, useLocation } from 'react-router'
import { useAuth } from '../../context/AuthContext'
import { isNavActive } from './navMatch'
import { NAV_ITEMS, NavIcon, useNavNote } from './Sidebar'
import { cn } from '../../lib/utils'
import { t } from '../../i18n'

/**
 * Phone navigation (below 600 px, `medium`; the rail takes over from there): the Sidebar's own destinations, icons and labels (NAV_ITEMS), so the
 * product has one navigation at every width. Items size to their label (`flex-auto`) so the longest
 * one ("Configurações") fits at 320px without shrinking the 12px text floor. With enlarged text (a screen under
 * 14.5rem) four labels no longer fit side by side: two rows of two, the icon beside the label, so no word breaks.
 */
export function BottomNav() {
  const { user } = useAuth()
  const { pathname } = useLocation()
  const navNote = useNavNote()
  const items = NAV_ITEMS.filter((item) => !item.requiresAuth || user)
  const navRef = useRef<HTMLElement>(null)

  // WCAG 2.4.11: `scroll-padding-bottom` (index.css) keeps a focused control clear of this bar in Chromium;
  // WebKit ignores it when focus scrolls, so a control the bar covers is scrolled up by the overlap.
  useEffect(() => {
    const onFocus = (e: FocusEvent) => {
      const el = e.target
      if (!(el instanceof Element) || !el.matches(':focus-visible') || el.closest('[role=dialog]')) return
      const clear = () => {
        const nav = navRef.current
        if (!nav || nav.contains(el)) return
        const bar = nav.getBoundingClientRect()
        if (bar.height === 0) return // hidden from 600 px
        const r = el.getBoundingClientRect()
        if (r.bottom > bar.top && r.top < window.innerHeight) window.scrollBy(0, r.bottom - bar.top + 8)
      }
      clear()
      // Again after the browser's own focus scroll, which can land a few px back under the bar.
      requestAnimationFrame(clear)
    }
    document.addEventListener('focusin', onFocus)
    return () => document.removeEventListener('focusin', onFocus)
  }, [])

  return (
    <nav ref={navRef} aria-label={t('shell.nav.main')} className="medium:hidden fixed bottom-0 inset-x-0 z-40 bg-brand-surface border-t border-brand-border-subtle flex max-[14.5rem]:grid max-[14.5rem]:grid-cols-[auto_auto] pb-[env(safe-area-inset-bottom)]">
      {items.map((item) => {
        const isActive = isNavActive(pathname, item)
        return (
          <Link
            key={item.to}
            to={item.to}
            aria-current={isActive ? 'page' : undefined}
            className={cn(
              // Active: a top accent bar plus orange label, the same language as the Sidebar's tint.
              'relative flex-auto min-w-0 min-h-14 px-1 flex flex-col items-center justify-center gap-1 text-xs text-center wrap-anywhere transition-colors focus-visible:-outline-offset-2',
              // Pixels here: the spacing scale grows with the text, and the room goes to the words.
              'max-[14.5rem]:min-h-[48px] max-[14.5rem]:flex-row max-[14.5rem]:justify-start max-[14.5rem]:gap-[4px] min-[11rem]:max-[14.5rem]:gap-[6px] max-[14.5rem]:pl-[8px] max-[14.5rem]:pr-[2px] max-[14.5rem]:text-left',
              isActive ? 'text-brand-orange-hover font-semibold' : 'text-brand-text-secondary'
            )}
          >
            {isActive && <span className="absolute top-0 inset-x-1/4 h-0.5 rounded-full bg-brand-orange-accent max-[14.5rem]:inset-x-auto max-[14.5rem]:left-0 max-[14.5rem]:inset-y-[8px] max-[14.5rem]:h-auto max-[14.5rem]:w-[3px]" aria-hidden="true" />}
            <span className="flex h-6 items-center max-[14.5rem]:h-auto max-[14.5rem]:justify-center min-[11rem]:max-[14.5rem]:min-w-[24px]"><NavIcon item={item} active={isActive} /></span>
            <span>{item.label}<span className="sr-only">{navNote(item)}</span></span>
          </Link>
        )
      })}
    </nav>
  )
}

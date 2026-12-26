import { useEffect, useRef, useState, type ReactElement } from 'react'
import { Link, NavLink, useLocation } from 'react-router'
import { ShoppingCart, ArrowLeftRight, User, Settings, PanelLeftClose, PanelLeftOpen } from 'lucide-react'
import { useAuth } from '../../context/AuthContext'
import { useYourTurn } from '../../hooks/useYourTurn'
import { turnBadge, turnNote } from '../../lib/yourTurn'
import { isNavActive, MARKETS_ROUTES, TRADES_ROUTES } from './navMatch'
import { Tooltip, TooltipContent, TooltipTrigger } from '../ui/tooltip'
import { IdentityAvatar } from '../ui/IdentityAvatar'
import { cn } from '../../lib/utils'
import { SailsLogo, SailsMark } from '../brand/SailsLogo'
import { t } from '../../i18n'

/**
 * Product navigation, shared by the desktop Sidebar and the mobile BottomNav (same destinations, icons and
 * labels at every width). Four real destinations: Market, Trades, Perfil, Configurações (DECISIONS.md
 * "Reorganização pela visão do usuário"). No "coming soon" entries: an item appears only when its route
 * exists. Planned capabilities are disabled rows INSIDE Configurações (pages/Settings.tsx), never menu entries.
 *
 * "Trades" opens /trades and stays active on every /trades/* tab (Ativos, Histórico, Minhas ofertas,
 * Disputas: TradesTabs.tsx) and on a trade page (/trade/:id, `also`); Disputas left the main menu for
 * that tab. `Perfil` is exact-match (`end`).
 * Perfil draws the viewer's avatar (ProfileNavIcon).
 */
export const NAV_ITEMS = [
  { to: '/', also: [MARKETS_ROUTES.explore], label: 'Market', icon: ShoppingCart, end: true, requiresAuth: false },
  { to: TRADES_ROUTES.active, also: ['/trade'], label: 'Trades', icon: ArrowLeftRight, end: false, requiresAuth: false },
  // Getters: read at render time, so the label follows the interface language (Market/Trades are names).
  { to: '/profile', get label() { return t('shell.nav.profile') }, icon: User, end: true, requiresAuth: false },
  { to: '/settings', get label() { return t('shell.nav.settings') }, icon: Settings, end: false, requiresAuth: false },
] as const

export type NavItem = (typeof NAV_ITEMS)[number]

/**
 * "Perfil" drawn as a profile picture: the signed-in user's identity avatar (public key, else user id) in
 * the viewer's avatar style; signed out, the neutral placeholder (empty circle, person silhouette). No
 * photo exists (no upload), so none is implied. The active item gets an orange ring.
 */
export function ProfileNavIcon({ active }: { active?: boolean }) {
  const { user } = useAuth()
  return (
    <IdentityAvatar
      seed={user ? user.publicKey || user.id : null}
      size={24}
      className={cn('ring-1', active ? 'ring-brand-orange-accent' : 'ring-brand-border')}
    />
  )
}

export function NavIcon({ item, active }: { item: NavItem; active: boolean }) {
  if (item.to === '/profile') return <ProfileNavIcon active={active} />
  const icon = <item.icon className="h-[18px] w-[18px] shrink-0" aria-hidden="true" />
  if (item.to !== TRADES_ROUTES.active) return icon
  return <span className="relative inline-flex max-[14.5rem]:items-center">{icon}<TurnCount /></span>
}

/** The number of trades waiting for the person, on the Trades icon. Outline, not solid: the step's action stays the screen's one solid orange.
 *  With enlarged text (BottomNav's two rows) it sits beside the icon, not over the label. */
function TurnCount() {
  const text = turnBadge(useYourTurn())
  if (!text) return null
  return (
    <span aria-hidden="true" className="absolute left-2.5 -top-2 max-[14.5rem]:static max-[14.5rem]:ml-[2px] inline-flex h-4 min-w-4 items-center justify-center rounded-full border border-brand-orange-accent bg-brand-bg px-0.5 whitespace-nowrap text-xs leading-none font-semibold tabular-nums text-brand-orange-hover">
      {text}
    </span>
  )
}

/** ", 2 aguardam você" for Trades, empty otherwise: said after the entry's own label, which stays the start of its name (voice control). */
export function useNavNote(): (item: NavItem) => string {
  const note = turnNote(useYourTurn())
  return (item) => (item.to === TRADES_ROUTES.active && note ? `, ${note}` : '')
}

/** Active/rest tone of a nav row, shared by the Sidebar and the top bar (one active-state language). */
export function navItemTone(isActive: boolean): string {
  // Active: orange tint + orange icon/text (orange is the one action accent).
  return cn('font-medium', isActive ? 'bg-brand-orange-accent/10 text-brand-orange-hover' : 'text-brand-text-secondary state-layer hover:text-brand-text')
}

const STORAGE_KEY = 'sails_ui_sidebar_collapsed'
const XL_QUERY = '(min-width: 1280px)'
// Hover peek only with a mouse: touch has no hover, so the toggle stays the way in there.
const HOVER_QUERY = '(hover: hover) and (pointer: fine)'
// Short delays so crossing the left edge (on the way to the browser's back button) doesn't flash the panel.
const PEEK_OPEN_MS = 200
const PEEK_CLOSE_MS = 300

function readCollapsed(): boolean {
  try {
    return localStorage.getItem(STORAGE_KEY) === '1'
  } catch {
    return false
  }
}

function useMedia(query: string): boolean {
  const [matches, setMatches] = useState(() => window.matchMedia(query).matches)
  useEffect(() => {
    const mq = window.matchMedia(query)
    const onChange = () => setMatches(mq.matches)
    mq.addEventListener('change', onChange)
    return () => mq.removeEventListener('change', onChange)
  }, [query])
  return matches
}

/**
 * Sidebar from 600 px (`medium`, PO 2026-11-27), collapsible. xl+: expanded by default and pushes the content; the viewer's
 * choice is remembered in localStorage (best effort). 600–1279 px: a 64px icon rail; expanding opens the full
 * panel OVER the content (scrim; Esc or a click outside closes and returns focus to the toggle), so the
 * Market table is never squeezed. Collapsed items keep their label as tooltip and accessible name.
 * Peek (PO 2026-11-29): when the menu is not pinned, resting the mouse on the rail opens the full panel over
 * the content and leaving closes it; keyboard focus inside the rail does the same; Esc closes it (WCAG 1.4.13).
 * The toggle then pins it ("Fixar menu"). Touch keeps the toggle only.
 */
export function Sidebar({ hideFromLg = false }: { hideFromLg?: boolean }) {
  const { user } = useAuth()
  const { pathname } = useLocation()
  const navNote = useNavNote()
  const items = NAV_ITEMS.filter((item) => !item.requiresAuth || user)
  const isXl = useMedia(XL_QUERY)
  const canHover = useMedia(HOVER_QUERY)
  const [collapsedXl, setCollapsedXl] = useState(readCollapsed)
  const [overlayOpen, setOverlayOpen] = useState(false)
  const [peek, setPeek] = useState(false)
  const peekTimer = useRef<number | undefined>(undefined)
  // Focus handed back to the toggle after Esc must not reopen the panel it just closed.
  const skipFocusPeek = useRef(false)
  const toggleRef = useRef<HTMLButtonElement>(null)
  const pinned = isXl ? !collapsedXl : overlayOpen
  const peeking = peek && !pinned
  const expanded = pinned || peeking
  const overlay = !isXl && overlayOpen

  const schedulePeek = (open: boolean) => {
    window.clearTimeout(peekTimer.current)
    peekTimer.current = window.setTimeout(() => setPeek(open), open ? PEEK_OPEN_MS : PEEK_CLOSE_MS)
  }
  const stopPeek = () => { window.clearTimeout(peekTimer.current); setPeek(false) }
  useEffect(() => () => window.clearTimeout(peekTimer.current), [])

  // The overlay and the peek never survive a navigation or a resize into the pushing layout.
  useEffect(() => { setOverlayOpen(false); stopPeek() }, [pathname, isXl])

  useEffect(() => {
    if (!overlay && !peeking) return
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== 'Escape') return
      stopPeek()
      if (overlay) {
        setOverlayOpen(false)
        skipFocusPeek.current = true
        toggleRef.current?.focus()
        skipFocusPeek.current = false
      }
    }
    document.addEventListener('keydown', onKey)
    return () => document.removeEventListener('keydown', onKey)
  }, [overlay, peeking])

  const toggle = () => {
    stopPeek()
    if (!isXl) {
      setOverlayOpen((o) => !o)
      return
    }
    const next = !collapsedXl
    setCollapsedXl(next)
    try {
      localStorage.setItem(STORAGE_KEY, next ? '1' : '0')
    } catch {
      // the preference just isn't remembered
    }
  }

  const toggleLabel = peeking ? t('shell.nav.pin') : expanded ? t('shell.nav.collapse') : t('shell.nav.expand')
  const motion = 'transition-[width] duration-medium ease-standard motion-reduce:transition-none'
  const rowClass = 'flex h-9 touch:h-11 w-full items-center gap-3 rounded-md px-[11px] text-sm whitespace-nowrap transition-colors'

  // Collapsed: the label shows as a tooltip and stays the accessible name. The wrapper stays mounted when
  // expanded (only the content goes), so the focused row is never remounted and keeps keyboard focus.
  const withTooltip = (label: string, node: ReactElement) => (
    <Tooltip>
      <TooltipTrigger asChild>{node}</TooltipTrigger>
      {!expanded && <TooltipContent side="right">{label}</TooltipContent>}
    </Tooltip>
  )

  return (
    // The outer box reserves the layout width (64px, or 224px when expanded at xl); below xl the panel
    // inside is wider than it when open, so it covers the content instead of pushing it.
    // hideFromLg: the viewer chose the top bar, which takes over from 1024 px (Layout.tsx).
    <div className={cn('hidden medium:block shrink-0', hideFromLg && 'lg:hidden', 'sticky top-0 h-screen z-50', motion, isXl && pinned ? 'w-56' : 'w-16')}>
      {overlay && (
        <div
          aria-hidden="true"
          onClick={() => { setOverlayOpen(false); toggleRef.current?.focus() }}
          className="fixed inset-0 bg-scrim"
        />
      )}
      <aside
        aria-label={t('shell.nav.main')}
        onMouseEnter={canHover ? () => schedulePeek(true) : undefined}
        onMouseLeave={canHover ? () => schedulePeek(false) : undefined}
        onFocus={(e) => {
          // Keyboard focus only (:focus-visible): a click or a tap on a row navigates, it doesn't peek.
          if (skipFocusPeek.current || !(e.target as HTMLElement).matches(':focus-visible')) return
          window.clearTimeout(peekTimer.current)
          setPeek(true)
        }}
        onBlur={(e) => { if (!e.currentTarget.contains(e.relatedTarget as Node | null)) stopPeek() }}
        className={cn(
          'absolute inset-y-0 left-0 flex flex-col overflow-hidden border-r border-brand-border-subtle bg-brand-surface',
          motion,
          expanded ? 'w-56' : 'w-16',
          (overlay || peeking) && 'shadow-elevation-3'
        )}
      >
        <div className={cn('h-14 flex items-center border-b border-brand-border-subtle shrink-0', expanded ? 'px-5' : 'justify-center')}>
          <NavLink to="/" className="inline-flex items-center touch:min-h-11 touch:min-w-11 justify-center font-display font-semibold tracking-tight text-brand-text whitespace-nowrap rounded-md" aria-label="Sails Market">
            {expanded ? <SailsLogo /> : <SailsMark size={28} />}
          </NavLink>
        </div>
        <nav className="flex-1 min-h-0 overflow-y-auto py-3 flex flex-col gap-1 px-2">
          {items.map((item) => {
            const isActive = isNavActive(pathname, item)
            return (
              <div key={item.to}>
                {withTooltip(item.label + navNote(item), (
                  <Link
                    to={item.to}
                    aria-label={expanded ? undefined : item.label + navNote(item)}
                    aria-current={isActive ? 'page' : undefined}
                    className={cn(rowClass, navItemTone(isActive))}
                  >
                    <span className="flex w-6 shrink-0 justify-center"><NavIcon item={item} active={isActive} /></span>
                    {expanded && <span>{item.label}<span className="sr-only">{navNote(item)}</span></span>}
                  </Link>
                ))}
              </div>
            )
          })}
        </nav>
        <div className="shrink-0 border-t border-brand-border-subtle p-2">
          {withTooltip(toggleLabel, (
            <button
              ref={toggleRef}
              type="button"
              onClick={toggle}
              aria-expanded={expanded}
              aria-label={toggleLabel}
              className={cn(rowClass, 'text-brand-text-secondary state-layer hover:text-brand-text')}
            >
              <span className="flex w-6 shrink-0 justify-center">
                {expanded ? <PanelLeftClose className="h-[18px] w-[18px]" aria-hidden="true" /> : <PanelLeftOpen className="h-[18px] w-[18px]" aria-hidden="true" />}
              </span>
              {expanded && <span>{toggleLabel}</span>}
            </button>
          ))}
        </div>
      </aside>
    </div>
  )
}

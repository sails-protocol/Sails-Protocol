import { useEffect, useLayoutEffect, useRef, useState } from 'react'
import { Link, Outlet, useLocation, useNavigationType } from 'react-router'
import { StatusFooter } from './StatusFooter'
import { Sidebar } from './Sidebar'
import { Topbar } from './Topbar'
import { BottomNav } from './BottomNav'
import { AccountMenu } from './AccountMenu'
import { OnboardingTour } from '../onboarding/OnboardingTour'
import { NodeUnreachableBanner } from './NodeUnreachableBanner'
import { opensAtTop, TRADES_ROUTES } from './navMatch'
import { useAuth } from '../../context/AuthContext'
import { buttonVariants } from '../ui/button'
import { cn } from '../../lib/utils'
import { hasSeenOnboarding, markOnboardingSeen } from '../../lib/onboarding'
import { SailsLogo } from '../brand/SailsLogo'
import { useNavPosition } from '../../lib/navPosition'
import { rememberMarketView } from '../../lib/marketView'
import { pageTitle } from '../../lib/pageTitle'
import { titleWithTurn } from '../../lib/yourTurn'
import { useYourTurn, useYourTurnWatch } from '../../hooks/useYourTurn'
import { t } from '../../i18n'
import { SkipLink } from './SkipLink'
import { PageBoundary } from './PageBoundary'

/** What Layout hands its pages via `useOutletContext` (Configurações' "Rever tour"). */
export interface LayoutOutletContext {
  replayTour: () => void
}

export function Layout() {
  // Real bug found in a cold-start UX walkthrough: on mobile, TopNav
  // (the only place login/wallet state was shown) is hidden entirely,
  // and this bar showed nothing about it — a first-time mobile user had
  // no way to tell whether they were connected without opening Perfil.
  // Mirrors TopNav's own avatar+name / "Conectar" pattern so the same
  // signal exists on both breakpoints.
  const { user } = useAuth()
  const location = useLocation()
  const navigation = useNavigationType()
  // The page the person is on. A language change remounts this layout with the same page, so it does not scroll.
  const page = useRef(location.pathname)
  useLayoutEffect(() => {
    if (opensAtTop(page.current, location, navigation)) window.scrollTo(0, 0)
    if (location.pathname !== '/login') page.current = location.pathname
  // eslint-disable-next-line react-hooks/exhaustive-deps -- only when the page changes, not its query or hash
  }, [location.pathname])
  // Settings → Aparência → "Posição do menu"; only changes the layout from 1024 px (lg).
  const [navPosition] = useNavPosition()
  const topNav = navPosition === 'top'
  useYourTurnWatch(user?.id, location.pathname)
  const waiting = useYourTurn()
  useEffect(() => { document.title = titleWithTurn(pageTitle(location.pathname), waiting) }, [location.pathname, waiting])

  // First-time onboarding (2026-08-04) — owned here rather than inside
  // OnboardingTour itself, since Layout already knows `user` and wraps
  // every authenticated route. Fires once per browser on the first
  // render where a session exists and the flag hasn't been set yet —
  // not tied to the login action itself, so a session restored on page
  // load (AuthContext's own silent re-authenticate effect) triggers it
  // exactly the same as a fresh "Conectar wallet" click would.
  const [tourOpen, setTourOpen] = useState(false)
  // Not over the sign-in dialog: the tour waits until the person is back on the page they came from.
  useEffect(() => {
    if (user && !hasSeenOnboarding() && location.pathname !== '/login') setTourOpen(true)
  }, [user, location.pathname])

  // Bumped when the nó Sails answers again after "Tentar de novo": remounts the page so it reads its data again.
  const [reloadKey, setReloadKey] = useState(0)
  const reloadPage = () => {
    // A form the person is filling (publish offer) keeps its state: only read-only pages reload.
    if (location.pathname !== TRADES_ROUTES.newOffer) setReloadKey((k) => k + 1)
    document.getElementById('main-content')?.focus()
  }

  // The Market's filters and search belong to who was signed in: the next person on this tab starts clean.
  const signedInAs = useRef(user?.id)
  useEffect(() => {
    if (signedInAs.current && signedInAs.current !== user?.id) {
      rememberMarketView(null)
      if (location.pathname === '/') setReloadKey((k) => k + 1)
    }
    signedInAs.current = user?.id
  // eslint-disable-next-line react-hooks/exhaustive-deps -- only when the person changes
  }, [user?.id])

  const closeTour = (open: boolean) => {
    setTourOpen(open)
    if (!open) markOnboardingSeen()
  }

  return (
    // UI-FOUNDATION-1 — hybrid sidebar + topbar shell
    // (docs/SAILS_MARKET_DESIGN_DIRECTION.md §7a's recommended option):
    // Sidebar is a fixed-height flex sibling (own `h-screen sticky`),
    // not part of the scrolling document — the row layout below just
    // reserves its width. Mobile is completely untouched: same header +
    // BottomNav, `medium:hidden`-gated (bottom nav below 600 px, the rail from 600: PO 2026-11-27).
    <div className="min-h-screen bg-brand-bg medium:flex">
      {/* First stop for keyboard users in both menu positions: jump past the navigation. */}
      <SkipLink />
      <Sidebar hideFromLg={topNav} />
      {/* From 600 px a column as tall as the screen, so the status bar sits at the bottom even on a short page. */}
      <div className="flex-1 min-w-0 medium:flex medium:flex-col medium:min-h-screen">
        <Topbar withNav={topNav} />
        {/* Phone-only bar (below 600 px): logo + session, nothing else. Theme and "Rever tour" live in Configurações at
            every width (reachable from BottomNav). */}
        <header className="medium:hidden min-h-14 flex flex-wrap items-center justify-between gap-3 px-4 border-b border-brand-border-subtle sticky top-0 z-40 bg-brand-bg/90 backdrop-blur">
          <Link to="/" aria-label={t('shell.nav.home')} className="inline-flex items-center rounded-md touch:min-h-11">
            <SailsLogo size="sm" />
          </Link>
          {user ? (
            <AccountMenu user={user} compact />
          ) : (
            <Link to="/login" state={{ from: location.pathname }} className={cn(buttonVariants({ size: 'sm', className: 'min-h-11 min-w-0 px-3 whitespace-normal text-center' }))}>
              {t('shell.session.connectWallet')}
            </Link>
          )}
        </header>
        <NodeUnreachableBanner onReconnected={reloadPage} />
        {/* UI-FOUNDATION-1 — max-w-6xl -> max-w-7xl: the sidebar now
            reserves its own width (Sidebar.tsx), so the old cap left a
            visibly asymmetric empty band on the right at wide desktop
            widths once content had a nav column beside it instead of
            spanning edge-to-edge. A modest widen, not full-bleed —
            dense market/table content still benefits from a line-length
            cap, just a less conservative one now that a sidebar exists. */}
        <main id="main-content" tabIndex={-1} className="w-full medium:flex-1 max-w-7xl mx-auto px-4 md:px-6 xl:px-8 py-6 pb-[calc(6rem+env(safe-area-inset-bottom))] medium:pb-8">
          <PageBoundary>
            <Outlet key={reloadKey} context={{ replayTour: () => setTourOpen(true) } satisfies LayoutOutletContext} />
          </PageBoundary>
        </main>
        <StatusFooter />
      </div>
      <BottomNav />
      <OnboardingTour open={tourOpen} onOpenChange={closeTour} />
    </div>
  )
}

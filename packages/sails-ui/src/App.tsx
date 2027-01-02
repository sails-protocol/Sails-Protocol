import { lazy, Suspense, useEffect, useLayoutEffect, useRef, useState, type ReactNode } from 'react'
import { BrowserRouter, Routes, Route, Navigate, useLocation } from 'react-router'
import { ThemeProvider, useTheme } from './context/ThemeContext'
import { AuthProvider } from './context/AuthContext'
import { TooltipProvider } from './components/ui/tooltip'
import { Toaster } from './components/ui/toast'
import { Layout } from './components/layout/Layout'
import { SessionExpiryRedirect } from './components/auth/SessionExpiryRedirect'
import { LEGACY_REDIRECTS, legacyRedirect, MARKET_PAGE_ROUTE, MARKETS_ROUTES, SPACE_SHOP_ROUTE, TRADES_ROUTES } from './components/layout/navMatch'
import { UiStringsProvider } from './components/ui/uiStrings'
import { t, useLocale } from './i18n'
import { sailsUiStrings } from './i18n/uiStrings'
import { FAQ_ROUTE } from './lib/faq'

// Route-level code splitting (2026-08-11) — vite build's own warning
// (a single ~2.6MB chunk) was every page in one bundle regardless of
// which one a visitor actually loads first. Each page is a named
// export, not default, so `.then()` re-shapes it into what `lazy()`
// requires. `Login` stays a normal (non-lazy) import — it's the one
// page an unauthenticated first visit always needs immediately, so
// deferring it would just move the same waterfall one step earlier.
import { Login } from './pages/Login'
import { UnlockHost } from './components/auth/UnlockHost'
import { NotFound } from './pages/NotFound'
const Marketplace = lazy(() => import('./pages/Marketplace').then((m) => ({ default: m.Marketplace })))
const MarketHome = lazy(() => import('./pages/Marketplace').then((m) => ({ default: m.MarketHome })))
const OfferDetail = lazy(() => import('./pages/OfferDetail').then((m) => ({ default: m.OfferDetail })))
const Trade = lazy(() => import('./pages/Trade').then((m) => ({ default: m.Trade })))
const Profile = lazy(() => import('./pages/Profile').then((m) => ({ default: m.Profile })))
const Faq = lazy(() => import('./pages/Faq').then((m) => ({ default: m.Faq })))
const PublishOffer = lazy(() => import('./pages/PublishOffer').then((m) => ({ default: m.PublishOffer })))
const TradeReturn = lazy(() => import('./pages/TradeReturn').then((m) => ({ default: m.TradeReturn })))
const TradeRecord = lazy(() => import('./pages/TradeRecord').then((m) => ({ default: m.TradeRecord })))
const TradeHistory = lazy(() => import('./pages/TradeHistory').then((m) => ({ default: m.TradeHistory })))
const ActiveTrades = lazy(() => import('./pages/ActiveTrades').then((m) => ({ default: m.ActiveTrades })))
const Settings = lazy(() => import('./pages/Settings').then((m) => ({ default: m.Settings })))
const Markets = lazy(() => import('./pages/Markets').then((m) => ({ default: m.Markets })))
const MarketPage = lazy(() => import('./pages/MarketPage').then((m) => ({ default: m.MarketPage })))
// A Satsails commercial service, its own module (not protocol): lib/spaceCatalog.ts.
const SpaceShop = lazy(() => import('./pages/spaces/SpaceShop').then((m) => ({ default: m.SpaceShop })))
const Disputes = lazy(() => import('./pages/Disputes').then((m) => ({ default: m.Disputes })))
const MyOffers = lazy(() => import('./pages/MyOffers').then((m) => ({ default: m.MyOffers })))
// Dev-only preview: import.meta.env.DEV is statically false in production builds, so Rollup drops this chunk.
const CurrentActionPreview = import.meta.env.DEV ? lazy(() => import('./pages/dev/CurrentActionPreview').then((m) => ({ default: m.CurrentActionPreview }))) : null
const SigningRequestPreview = import.meta.env.DEV ? lazy(() => import('./pages/dev/SigningRequestPreview').then((m) => ({ default: m.SigningRequestPreview }))) : null
const FundingInstructionPreview = import.meta.env.DEV ? lazy(() => import('./pages/dev/FundingInstructionPreview').then((m) => ({ default: m.FundingInstructionPreview }))) : null
const DepositStatusPreview = import.meta.env.DEV ? lazy(() => import('./pages/dev/DepositStatusPreview').then((m) => ({ default: m.DepositStatusPreview }))) : null
const MarketContextPreview = import.meta.env.DEV ? lazy(() => import('./pages/dev/MarketContextPreview').then((m) => ({ default: m.MarketContextPreview }))) : null
const DesignSystemPreview = import.meta.env.DEV ? lazy(() => import('./pages/dev/DesignSystemPreview').then((m) => ({ default: m.DesignSystemPreview }))) : null
const ConsolePreview = import.meta.env.DEV ? lazy(() => import('./pages/dev/ConsolePreview').then((m) => ({ default: m.ConsolePreview }))) : null
// Draft: the Console entry is registered in development only until its release is decided.
const ConsoleHome = import.meta.env.DEV ? lazy(() => import('./pages/console/ConsoleHome').then((m) => ({ default: m.ConsoleHome }))) : null
const WiringMap = import.meta.env.DEV ? lazy(() => import('./pages/dev/WiringMap').then((m) => ({ default: m.WiringMap }))) : null

// Mobile: top, so a toast never covers the page's primary action or the bottom nav.
const MOBILE_QUERY = '(max-width: 767px)'
function ThemedToaster() {
  const { theme } = useTheme()
  const [mobile, setMobile] = useState(() => window.matchMedia(MOBILE_QUERY).matches)
  useEffect(() => {
    const mq = window.matchMedia(MOBILE_QUERY)
    const onChange = () => setMobile(mq.matches)
    mq.addEventListener('change', onChange)
    return () => mq.removeEventListener('change', onChange)
  }, [])
  return <Toaster position={mobile ? 'top-center' : 'bottom-right'} theme={theme} />
}

// Same loading copy/style Trade.tsx's own initial-load state already
// uses — one consistent "carregando" look across the app, not a new one
// invented just for route transitions.
function RouteFallback() {
  return <div className="text-center py-16 text-brand-text-muted">{t('common.loading')}</div>
}

// Old address -> its new home (navMatch.ts LEGACY_REDIRECTS), replacing the history entry and keeping
// query, hash and router state (e.g. Login's `from`).
function LegacyRedirect() {
  const location = useLocation()
  const to = legacyRedirect(location)
  return to ? <Navigate replace to={to} state={location.state} /> : <NotFound />
}

// A language change remounts the routed tree (key), so every string, including those computed in lib/
// helpers, re-renders in the new language; providers above keep the session, theme and route.
function Localized({ children }: { children: ReactNode }) {
  const locale = useLocale()
  // The remount would drop focus (e.g. the language radio just chosen by keyboard): put it back on the same control.
  const shown = useRef(locale)
  const refocus = useRef<string | null>(null)
  if (shown.current !== locale) {
    const el = document.activeElement
    refocus.current = el instanceof HTMLInputElement && el.name
      ? `input[name="${CSS.escape(el.name)}"][value="${CSS.escape(el.value)}"]`
      : el?.id ? `#${CSS.escape(el.id)}` : null
    shown.current = locale
  }
  useLayoutEffect(() => {
    document.documentElement.lang = locale
    if (refocus.current) document.querySelector<HTMLElement>(refocus.current)?.focus()
    refocus.current = null
  }, [locale])
  return <UiStringsProvider key={locale} value={sailsUiStrings()}>{children}</UiStringsProvider>
}

export default function App() {
  return (
    <ThemeProvider>
      <AuthProvider>
        <TooltipProvider>
          <BrowserRouter>
            <Localized>
            <ThemedToaster />
            <SessionExpiryRedirect />
            <UnlockHost />
            <Routes>
              {/* Console (dev only): one interface per role, outside the Market shell */}
              {ConsolePreview && <Route path="/dev/console/:roleId" element={<Suspense fallback={<RouteFallback />}><ConsolePreview /></Suspense>} />}
              <Route element={<Layout />}>
                {/* Connect-wallet dialog over the Market: the app stays open without a session */}
                <Route path="/login" element={<><Suspense fallback={<RouteFallback />}><Marketplace /></Suspense><Login /></>} />
                <Route path="/" element={<Suspense fallback={<RouteFallback />}><MarketHome /></Suspense>} />
                <Route path="/offer/:id" element={<Suspense fallback={<RouteFallback />}><OfferDetail /></Suspense>} />
                <Route path="/trade/:id/record" element={<Suspense fallback={<RouteFallback />}><TradeRecord /></Suspense>} />
                <Route path="/trade" element={<Suspense fallback={<RouteFallback />}><TradeReturn /></Suspense>} />
                <Route path="/trade/:id" element={<Suspense fallback={<RouteFallback />}><Trade /></Suspense>} />
                <Route path="/profile" element={<Suspense fallback={<RouteFallback />}><Profile /></Suspense>} />
                <Route path={TRADES_ROUTES.active} element={<Suspense fallback={<RouteFallback />}><ActiveTrades /></Suspense>} />
                <Route path={TRADES_ROUTES.history} element={<Suspense fallback={<RouteFallback />}><TradeHistory /></Suspense>} />
                <Route path={TRADES_ROUTES.offers} element={<Suspense fallback={<RouteFallback />}><MyOffers /></Suspense>} />
                <Route path={TRADES_ROUTES.newOffer} element={<Suspense fallback={<RouteFallback />}><PublishOffer /></Suspense>} />
                <Route path={TRADES_ROUTES.disputes} element={<Suspense fallback={<RouteFallback />}><Disputes /></Suspense>} />
                <Route path="/settings" element={<Suspense fallback={<RouteFallback />}><Settings /></Suspense>} />
                <Route path={FAQ_ROUTE} element={<Suspense fallback={<RouteFallback />}><Faq /></Suspense>} />
                {Object.values(MARKETS_ROUTES).map((path) => <Route key={path} path={path} element={<Suspense fallback={<RouteFallback />}><Markets /></Suspense>} />)}
                <Route path={SPACE_SHOP_ROUTE} element={<Suspense fallback={<RouteFallback />}><SpaceShop /></Suspense>} />
                <Route path={MARKET_PAGE_ROUTE} element={<Suspense fallback={<RouteFallback />}><MarketPage /></Suspense>} />
                {Object.keys(LEGACY_REDIRECTS).map((from) => <Route key={from} path={from} element={<LegacyRedirect />} />)}
                {CurrentActionPreview && <Route path="/dev/current-action" element={<Suspense fallback={<RouteFallback />}><CurrentActionPreview /></Suspense>} />}
                {SigningRequestPreview && <Route path="/dev/signing-request" element={<Suspense fallback={<RouteFallback />}><SigningRequestPreview /></Suspense>} />}
                {FundingInstructionPreview && <Route path="/dev/funding-instruction" element={<Suspense fallback={<RouteFallback />}><FundingInstructionPreview /></Suspense>} />}
                {DepositStatusPreview && <Route path="/dev/deposit-status" element={<Suspense fallback={<RouteFallback />}><DepositStatusPreview /></Suspense>} />}
                {MarketContextPreview && <Route path="/dev/market-context" element={<Suspense fallback={<RouteFallback />}><MarketContextPreview /></Suspense>} />}
                {DesignSystemPreview && <Route path="/dev/design-system" element={<Suspense fallback={<RouteFallback />}><DesignSystemPreview /></Suspense>} />}
                {ConsoleHome && <Route path="/console" element={<Suspense fallback={<RouteFallback />}><ConsoleHome /></Suspense>} />}
                {WiringMap && <Route path="/dev/wiring" element={<Suspense fallback={<RouteFallback />}><WiringMap /></Suspense>} />}
                <Route path="*" element={<NotFound />} />
              </Route>
            </Routes>
            </Localized>
          </BrowserRouter>
        </TooltipProvider>
      </AuthProvider>
    </ThemeProvider>
  )
}

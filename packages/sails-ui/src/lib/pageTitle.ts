import { TRADES_ROUTES, MARKETS_ROUTES } from '../components/layout/navMatch'
import { t, type MessageKey } from '../i18n'
import { FAQ_ROUTE } from './faq'

const APP = 'Sails Market'

const TITLES: Readonly<Record<string, MessageKey>> = {
  [TRADES_ROUTES.active]: 'shell.tradesTabs.active',
  [TRADES_ROUTES.history]: 'shell.tradesTabs.history',
  [TRADES_ROUTES.offers]: 'trades.offers.title',
  [TRADES_ROUTES.newOffer]: 'trades.offers.publish',
  [TRADES_ROUTES.disputes]: 'shell.tradesTabs.disputes',
  [MARKETS_ROUTES.explore]: 'markets.action.explore',
  [MARKETS_ROUTES.mine]: 'markets.action.mine',
  [MARKETS_ROUTES.create]: 'markets.action.create',
  [MARKETS_ROUTES.join]: 'markets.action.join',
  [FAQ_ROUTE]: 'faq.title',
  '/profile': 'profile.title',
  '/settings': 'settings.title',
  '/login': 'auth.login.title',
}

/** The browser tab's title for a path (WCAG 2.4.2): the page, then the app. A trade or its record carries the short id the page shows. */
export function pageTitle(pathname: string): string {
  const path = pathname.replace(/\/+$/, '') || '/'
  const [, area, id, sub] = path.split('/')
  if (area === 'trade' && id) return `${sub === 'record' ? t('record.title') : 'Trade'} #${id.slice(0, 8)} · ${APP}`
  const key = TITLES[path]
  if (!key) return APP
  const trades = path === TRADES_ROUTES.active || path === TRADES_ROUTES.history || path === TRADES_ROUTES.disputes
  return `${t(key)}${trades ? ' · Trades' : ''} · ${APP}`
}

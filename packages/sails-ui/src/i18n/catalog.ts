import type { Locale } from '../lib/locale'
import { REVIEW_AREAS, type Area, type Message, type ReviewArea } from './define'
import common from './areas/common'
import shell from './areas/shell'
import auth from './areas/auth'
import market from './areas/market'
import offer from './areas/offer'
import labels from './areas/labels'
import reputation from './areas/reputation'
import ui from './areas/ui'
import trade from './areas/trade'
import escrow from './areas/escrow'
import agent from './areas/agent'
import trades from './areas/trades'
import record from './areas/record'
import publish from './areas/publish'
import disputes from './areas/disputes'
import profile from './areas/profile'
import markets from './areas/markets'
import settings from './areas/settings'
import looseWires from './areas/looseWires'
import spaces from './areas/spaces'
import shop from './areas/shop'
import faq from './areas/faq'
import stats from './areas/stats'
import identity from './areas/identity'
import deposits from './areas/deposits'
import commitment from './areas/commitment'
import consoleEntry from './areas/console'

/** Every area, in one list. Add a new area file here (keys must start with the area name). */
export const AREAS = { common, shell, auth, market, offer, labels, reputation, ui, trade, escrow, agent, trades, publish, disputes, profile, markets, settings, looseWires, spaces, shop, faq, stats, identity, deposits, record, commitment, console: consoleEntry } as const

type KeysOf<A> = A extends Area<infer K> ? K : never
export type MessageKey = KeysOf<(typeof AREAS)[keyof typeof AREAS]>

export const CATALOGS = Object.fromEntries(
  (['pt-BR', 'en', 'es', 'fr', 'de'] as const).map((l) => [l, Object.assign({}, ...Object.values(AREAS).map((a) => a.messages[l]))]),
) as Record<Locale, Record<MessageKey, Message>>

/** Sensitive keys, by review area: a native review is welcome but does not hold back publication (DECISIONS.md, 2026-12-07). */
export const NEEDS_NATIVE_REVIEW = Object.fromEntries(
  REVIEW_AREAS.map((r) => [r, Object.values(AREAS).flatMap((a) => ((a as Area<string>).review[r] ?? []) as MessageKey[])]),
) as Record<ReviewArea, MessageKey[]>

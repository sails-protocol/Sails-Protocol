/**
 * How many of the person's active trades wait for them, for the Trades entry of the menu and the browser tab's title.
 * The same rule as the Trades list (`tradeNextStep`). The number is exact, or says it is a floor ("10+"), or is
 * unknown (null) and nothing shows: a failed reading never lowers it.
 */
import type { Trade } from '@satsails/p2p-trading-sdk'
import type { EscrowStatus } from '../types'
import { MARKETS_ROUTES, TRADES_ROUTES } from '../components/layout/navMatch'
import { sailsClient } from './sailsClient'
import { tradeNextStep } from './tradeNextStep'
import { canSignCommitment } from './commitment'
import { isDemoMode } from './demoMarkers'
import { t } from '../i18n'

export interface YourTurn {
  count: number
  /** There may be more than `count`: not every trade was read. */
  more: boolean
}

const WAITING: ReadonlyArray<Trade['status']> = ['PENDING', 'ACTIVE', 'DISPUTED']
const PAGE = 50
/**
 * This runs in the background and shares the node's request limit (100 a minute by default) with the person's own
 * actions: at most 4 pages and 10 escrows per reading, and two readings a minute, so 28 requests a minute at worst.
 */
const MAX_PAGES = 4
const MAX_ESCROWS = 10
export const EVERY_MS = 60_000
export const MIN_GAP_MS = 30_000

/**
 * Null when an escrow that decides the number could not be read; rejects when the trades themselves could not.
 * `goOn` is asked before each further request; undefined when it said no and the reading was left unfinished.
 */
export async function countYourTurn(userId: string, goOn: () => boolean = () => true): Promise<YourTurn | null | undefined> {
  const active: Trade[] = []
  let more = false
  for (let page = 0; page < MAX_PAGES; page++) {
    if (page > 0 && !goOn()) return undefined
    const { trades, hasMore } = await sailsClient.openp2p.getTrades({ limit: PAGE, offset: page * PAGE })
    active.push(...trades.filter((trade) => WAITING.includes(trade.status)))
    more = hasMore && trades.length > 0
    if (!more) break
  }
  const withEscrow = active.filter((trade) => trade.escrowId)
  if (withEscrow.length > MAX_ESCROWS) more = true
  if (withEscrow.length > 0 && !goOn()) return undefined
  const statuses = new Map<string, { status: EscrowStatus; gen2: boolean }>()
  try {
    await Promise.all(withEscrow.slice(0, MAX_ESCROWS).map(async (trade) => {
      const escrow = await sailsClient.settlement.get(trade.escrowId!)
      statuses.set(trade.id, { status: escrow.status as EscrowStatus, gen2: escrow.type === 'MULTISIG_TAPROOT' })
    }))
  } catch {
    return null
  }
  const agreement = canSignCommitment() && !isDemoMode()
  const count = active.filter((trade) => (!trade.escrowId || statuses.has(trade.id))
    && tradeNextStep(statuses.get(trade.id)?.status, { isBuyer: trade.buyerId === userId, isSeller: trade.sellerId === userId }, { gen2: !!statuses.get(trade.id)?.gen2, agreement })?.yourTurn).length
  // The list does not say whose turn it is in these, so one of them may wait for the person.
  if (active.some((trade) => (trade.escrowId ? statuses.get(trade.id)?.gen2 : agreement))) more = true
  return { count, more }
}

let current: YourTurn | null = null
const listeners = new Set<() => void>()

export const getYourTurn = (): YourTurn | null => current
export function setYourTurn(next: YourTurn | null): void {
  if (next?.count === current?.count && next?.more === current?.more) return
  current = next
  listeners.forEach((notify) => notify())
}
export function subscribeYourTurn(notify: () => void): () => void {
  listeners.add(notify)
  return () => { listeners.delete(notify) }
}

/**
 * Pages where the person is filling something in. An expired session sends them to sign in on the next request, and a
 * background reading must not be what interrupts them there.
 */
const isForm = (pathname: string) => pathname === TRADES_ROUTES.newOffer || pathname === MARKETS_ROUTES.create
  || pathname.startsWith('/offer/') || pathname.startsWith('/trade/')

/** On any other page, the person is in the middle of something while a field has the focus or a dialog is open. */
export const isBusy = (doc: Pick<Document, 'activeElement' | 'querySelector'>): boolean =>
  !!doc.activeElement?.matches('input, textarea, select, [contenteditable]') || !!doc.querySelector('[role="dialog"], [role="alertdialog"]')

/** Reads now and every minute; `read` (page change, back to the tab) reads again unless the last reading is recent. */
export function watchYourTurn(userId: string, where: () => { pathname: string; visible: boolean; busy: boolean }): { read: () => void; stop: () => void } {
  let stopped = false
  let running = false
  let last = -Infinity
  const free = () => {
    const { pathname, busy } = where()
    return !stopped && !busy && !isForm(pathname)
  }
  const read = () => {
    if (running || !free() || !where().visible || Date.now() - last < MIN_GAP_MS) return
    running = true
    last = Date.now()
    // Left unfinished because the person started something: the last number stays.
    countYourTurn(userId, free)
      .then((turn) => { if (!stopped && turn !== undefined) setYourTurn(turn) }, () => { if (!stopped) setYourTurn(null) })
      .finally(() => { running = false })
  }
  read()
  const timer = setInterval(read, EVERY_MS)
  return {
    read,
    stop: () => {
      stopped = true
      clearInterval(timer)
      setYourTurn(null)
    },
  }
}

const shown = ({ count, more }: YourTurn) => `${count}${more ? '+' : ''}`

/** The badge's text, two characters at most; null when nothing is known to wait. */
export const turnBadge = (turn: YourTurn | null): string | null => (turn?.count ? (turn.count > 9 ? '9+' : shown(turn)) : null)

/** "3 aguardam você", for screen readers; empty when nothing is known to wait. */
export const turnNote = (turn: YourTurn | null): string => (turn?.count ? t('trades.active.waiting', { count: turn.count }).replace(String(turn.count), shown(turn)) : '')

/** "(2) Trades · Sails Market": the tab says it too, while the person is on another one. */
export const titleWithTurn = (title: string, turn: YourTurn | null): string => (turn?.count ? `(${shown(turn)}) ${title}` : title)

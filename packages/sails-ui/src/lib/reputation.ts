/**
 * Trust-signal display helpers. Every value shown comes from a real server
 * field: `reputationScore` (an unbounded +2/-5 running sum from
 * reputation.service.ts, never a 0-100 or star scale), `totalTrades`,
 * `disputeCount`/`disputeRate`. No UI-derived percentages or badges
 * (CTO Despacho 033 removed "N% positivo" and "Power Trader", which were
 * thresholds this UI invented).
 */
import type { User } from '../types'
import type { Explanation, TrustLineItem } from '../components/ui/trustTypes'
import { t } from '../i18n'

/** One definition of an account's dispute rate for Profile and Meus Trades: disputes opened ÷ completed trades (server counters). */
export const accountDisputeRateDefinition = () => t('reputation.disputeRateDefinition')

// The explanation objects below use getters so they follow the interface language on every read.

/**
 * The node's dispute metric (optional, new fields): disputedTrades = trades that had a dispute (a reopened dispute is still one trade),
 * disputeBase = the trades the rate is measured against, disputeRateByTrade = disputedTrades / disputeBase as the node computed it (0..1).
 * A node that does not send them is 'unknown': never "0 disputas" and never the old rate shown as if it were this one.
 * Base 0 is a real answer ('no-history'), decided by disputeBase and never by totalTrades.
 */
export interface DisputeFields { disputedTrades?: number | null; disputeBase?: number | null; disputeRateByTrade?: number | null }
export type DisputeMetric = { kind: 'unknown' } | { kind: 'no-history' } | { kind: 'rate'; disputed: number; base: number; pct: number }

const isCount = (n: unknown): n is number => typeof n === 'number' && Number.isInteger(n) && n >= 0
/** Loads the node's dispute fields for one account (Profile, Meus Trades); a failed or old-node answer is 'unknown', never a made-up number. */
export async function loadDisputeFields(getRep: (id: string) => Promise<unknown>, id: string): Promise<DisputeFields> {
  try { return disputeFieldsOf(await getRep(id)) } catch { return {} }
}
/** The three optional fields off any record (an SDK object that has not got them yet gives none). */
export const disputeFieldsOf = (o: unknown): DisputeFields => {
  const r = (o ?? {}) as Record<string, unknown>
  return { disputedTrades: r.disputedTrades as number | null | undefined, disputeBase: r.disputeBase as number | null | undefined, disputeRateByTrade: r.disputeRateByTrade as number | null | undefined }
}
export function disputeMetric(f: DisputeFields | null | undefined): DisputeMetric {
  if (!f || !isCount(f.disputedTrades) || !isCount(f.disputeBase)) return { kind: 'unknown' }
  if (f.disputeBase === 0) return { kind: 'no-history' }
  if (f.disputedTrades > f.disputeBase) return { kind: 'unknown' } // more disputed trades than the base cannot be a real answer
  const r = f.disputeRateByTrade
  if (typeof r !== 'number' || !Number.isFinite(r) || r < 0 || r > 1) return { kind: 'unknown' }
  return { kind: 'rate', disputed: f.disputedTrades, base: f.disputeBase, pct: Math.round(r * 100) }
}

/** A rate that rounds to 0 while a trade was disputed reads "<1", and one that rounds to 100 while some were not reads ">99". */
const pctText = (m: { disputed: number; base: number; pct: number }) => (m.disputed > 0 && m.pct === 0 ? '<1' : m.disputed < m.base && m.pct === 100 ? '>99' : String(m.pct))

/** The account's dispute rate as one value (Profile, Meus Trades): the node's rate, or a neutral line when there is none. */
export function formatAccountDisputeRate(f: DisputeFields | null | undefined): string {
  const m = disputeMetric(f)
  return m.kind === 'rate' ? `${pctText(m)}% (${t('reputation.disputeOfBase', { disputed: String(m.disputed), base: String(m.base) })})` : t(m.kind === 'no-history' ? 'reputation.disputeNoHistory' : 'reputation.disputeUnknown')
}

/**
 * Trust-line item for the metric. With a rate it is ONE item that carries its own base ("taxa de disputas 83% (5 de 6)"), never a
 * rate or a count next to a trade total of another base; otherwise one neutral line.
 */
const disputeItem = (m: DisputeMetric): TrustLineItem => {
  if (m.kind !== 'rate') return { kind: 'disputes', text: t(m.kind === 'no-history' ? 'reputation.disputeNoHistory' : 'reputation.disputeUnknown') }
  const pct = pctText(m)
  return {
    kind: 'disputeRate',
    text: `${t('offer.seller.disputeRate', { pct })} (${t('reputation.disputeOfBase', { disputed: String(m.disputed), base: String(m.base) })})`,
    srText: t('reputation.disputeRateSr', { pct, disputes: disputeCountText(m.disputed), trades: tradeCountText(m.base) }),
  }
}

// RFC-021 D7 (real peer vouching) — mirrors vouch.service.ts's own
// server-enforced eligibility bar (MIN_VOUCHER_TRADES = 3, reputationScore
// > 0) purely so VouchButton.tsx can hide/disable itself instead of
// letting someone tap a button guaranteed to 400. The server remains the
// real gate; this is UX only, not a security boundary.
const MIN_VOUCHER_TRADES = 3

export function canVouch(user: Pick<User, 'totalTrades' | 'reputationScore'>): boolean {
  return user.totalTrades >= MIN_VOUCHER_TRADES && user.reputationScore > 0
}

/** The one display format for reputationScore everywhere ("Reputação 96"): an unbounded +2/-5 sum, never a star rating or "pontos". */
export function formatReputation(score: number): string {
  return t('reputation.score', { score: score.toFixed(0) })
}

// Counts are passed as strings (no digit grouping, as before); pt-BR puts 0 in the "one" plural form, hence the Zero keys.
const tradeCountText = (n: number) => (n === 0 ? t('reputation.tradesZero') : t('reputation.trades', { count: String(n) }))
const disputeCountText = (n: number) => (n === 0 ? t('reputation.disputesZero') : t('reputation.disputes', { count: String(n) }))

/**
 * The one copy source for how reputationScore is computed (reputation.service.ts:57-58, RFC-007, RFC-021 D7
 * VOUCH_BURN_PENALTY). An unbounded sum: never shown as a fraction, percentage, stars or tier.
 */
export const REPUTATION_EXPLANATION: Explanation & { trigger: string } = {
  get title() { return t('reputation.explanation.title') },
  get lines() {
    return [
      t('reputation.explanation.completed'),
      t('reputation.explanation.disputeLost'),
      t('reputation.explanation.neutral'),
      t('reputation.explanation.vouchBurn'),
    ]
  },
  get footer() { return t('reputation.explanation.footer') },
  get trigger() { return t('reputation.explanation.trigger') },
}

/**
 * The one compact trader trust line ("Reputação 96 · 312 trades · 1 disputa"), shared by the Market rows,
 * the trade parties and the offer detail. Only the reputation is guaranteed; a count the source did not
 * return is left out instead of shown as "—" or a made-up 0.
 */
export function trustItems(s: { reputationScore: number; totalTrades?: number; disputeCount?: number; dispute?: DisputeMetric }): TrustLineItem[] {
  const items: TrustLineItem[] = [{ kind: 'reputation', text: formatReputation(s.reputationScore), srText: t('reputation.scoreSr', { score: s.reputationScore.toFixed(0) }) }]
  // With a rate the line shows the dispute base itself, so the trade total (another base) is not repeated beside it.
  if (s.totalTrades !== undefined && s.dispute?.kind !== 'rate') items.push({ kind: 'trades', text: tradeCountText(s.totalTrades) })
  // With the node's metric: the rate with its base (or a neutral line); the old counter is only for lists that have nothing newer.
  if (s.dispute) items.push(disputeItem(s.dispute))
  else if (s.disputeCount !== undefined) items.push({ kind: 'disputes', text: disputeCountText(s.disputeCount) })
  return items
}

/** The same trust line as plain strings, for accessible labels and text use. */
export function trustParts(s: { reputationScore: number; totalTrades?: number; disputeCount?: number }): string[] {
  return trustItems(s).map((item) => item.text)
}

/**
 * Star ratings (reputation.rate(), RFC-007): 1-5 per trade, informational only, never part of
 * reputationScore. Reading them back has no endpoint yet (LOOSE_WIRES.readRatings), so screens show
 * "Em breve" with this explanation and no number.
 */
export const RATINGS_EXPLANATION: Explanation = {
  get title() { return t('reputation.ratings.title') },
  get lines() { return [t('reputation.ratings.scale'), t('reputation.ratings.informational'), t('reputation.ratings.unavailable')] },
}

/** The same explanation when a rating summary is on screen, which today happens only with the dev demo's fictional data. */
export const RATINGS_DEMO_EXPLANATION: Explanation = {
  get title() { return RATINGS_EXPLANATION.title },
  get lines() { return [t('reputation.ratings.scale'), t('reputation.ratings.informational'), t('reputation.ratings.demoUnavailable')] },
}

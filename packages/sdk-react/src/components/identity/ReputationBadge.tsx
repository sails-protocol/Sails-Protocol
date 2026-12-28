import type { ReputationScore } from '@satsails/p2p-trading-sdk'

export interface ReputationBadgeProps {
  score: ReputationScore
  // Missão 11 Fase 9.3.6 — CONTRACT INTEGRITY FIX. `ReputationScore`
  // never actually carried identity fields at the wire level (see that
  // type's own updated header comment in packages/sails-sdk/src/types.ts)
  // — this component previously read `score.displayName`/`score.publicKey`
  // directly, both of which were always `undefined` against a real
  // server response (only ever true against the SDK's own wrong-shape
  // mock), so `score.publicKey.slice(0, 10)` would have thrown the
  // first time this rendered outside a test/story. A reputation lookup
  // and an identity lookup are two different, separately-scoped public
  // surfaces (`reputation.get()` vs `identity.get()`, INV-OP-10) — the
  // caller composes them, same pattern `sails-ui`'s Trade.tsx already
  // uses. Both optional: a caller with no identity data yet still gets
  // a real, honest badge (falls back to participantId).
  displayName?: string | null
  publicKey?: string
  className?: string
  style?: React.CSSProperties
}

const isCount = (n: unknown): n is number => typeof n === 'number' && Number.isInteger(n) && n >= 0

function disputeText({ totalTrades, disputedTrades: disputed, disputeBase: base, disputeRateByTrade: rate }: ReputationScore): string | null {
  if (!isCount(disputed) || !isCount(base) || base === 0 || disputed > base) return null
  if (typeof rate !== 'number' || !(rate >= 0 && rate <= 1)) return null
  if (totalTrades === 0) return `${disputed} of ${base} disputed`
  const rounded = Math.round((disputed / base) * 100)
  // A rate never rounds into "none" or "all" when that is not true.
  const percent = disputed > 0 && rounded === 0 ? '<1' : disputed < base && rounded === 100 ? '>99' : String(rounded)
  return `${percent}% disputed (${disputed} of ${base})`
}

/**
 * Built against @satsails/p2p-trading-sdk's real, server-verified
 * ReputationScore shape (participantId/total/tradeScore/volumeScore/
 * settlementScore/disputeRate/totalTrades/cumulativeFeesObserved —
 * reputation.service.ts's getScore(), traced directly, Missão 11 Fase
 * 9.3.6). `total` is the aggregate score.
 *
 * The dispute segment is the per-trade one, "83% disputed (5 of 6)":
 * disputed trades / trades completed or disputed, the percentage computed
 * from the two numbers shown. It is shown only when the node sends the three
 * per-trade fields, each within its limits, and `disputeBase` is above 0. With no
 * completed trade there is no percentage, only the numbers. The older
 * `disputeRate` (a ratio of two counters that can exceed 1) is never shown.
 */
export function ReputationBadge({ score, displayName, publicKey, className, style }: ReputationBadgeProps) {
  const label = displayName ?? (publicKey ? publicKey.slice(0, 10) : score.participantId.slice(0, 10))
  const disputes = disputeText(score)
  // totalTrades counts completed trades only: say so when a disputed trade is shown next to a zero.
  const trades = `${score.totalTrades} ${score.totalTrades === 0 && disputes !== null ? 'completed ' : ''}trade${score.totalTrades === 1 ? '' : 's'}`

  return (
    <div
      className={className}
      style={{ display: 'inline-flex', alignItems: 'center', gap: '8px', fontFamily: 'inherit', ...style }}
      data-testid="reputation-badge"
    >
      <span
        style={{
          display: 'inline-flex',
          alignItems: 'center',
          justifyContent: 'center',
          minWidth: '32px',
          height: '32px',
          borderRadius: '9999px',
          backgroundColor: '#fff7ed',
          color: '#c2410c',
          fontWeight: 700,
          fontSize: '0.875rem',
          padding: '0 8px',
        }}
        aria-label={`Reputation score: ${score.total}`}
      >
        {score.total}
      </span>
      <span style={{ fontSize: '0.8125rem', color: '#57534e' }}>
        {label} · {trades}
        {disputes !== null && ` · ${disputes}`}
      </span>
    </div>
  )
}

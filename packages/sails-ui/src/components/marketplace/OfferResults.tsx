import { memo, useDeferredValue, useEffect, useState } from 'react'
import type { Offer } from '../../types'
import { FaqTextLink } from '../faq/FaqLink'
import { ExplanationPopover } from '../ui/ExplanationPopover'
import { REPUTATION_EXPLANATION } from '../../lib/reputation'
import { OfferCard } from './OfferCard'
import { OfferTable } from './OfferTable'
import { isOwnOffer } from './offerList'
import { t } from '../../i18n'

// Tailwind's `lg`, in rem like the classes on this page.
const TABLE_QUERY = '(min-width: 64rem)'

function useTableLayout() {
  const [table, setTable] = useState(() => window.matchMedia(TABLE_QUERY).matches)
  useEffect(() => {
    const mq = window.matchMedia(TABLE_QUERY)
    const onChange = () => setTable(mq.matches)
    onChange()
    mq.addEventListener('change', onChange)
    return () => mq.removeEventListener('change', onChange)
  }, [])
  return table
}

const Row = memo(OfferCard)

// More rows than any first screen shows.
const FIRST_ROWS = 20

/**
 * The Market's rows: a real <table> from lg, compact rows below it. Only the layout on screen is built, and it is
 * memoized: with hundreds of offers, building both on every tap froze a slow phone for over a second. Rows off screen
 * are in the page (find, screen reader, links) but the browser styles and lays them out only near the viewport;
 * 7.5rem is the usual row height, used until a row is first shown.
 */
export const OfferResults = memo(function OfferResults({ offers, ownOfferIds, userId }: {
  offers: Offer[]
  ownOfferIds: ReadonlySet<string>
  userId?: string
}) {
  const table = useTableLayout()
  // A long list is drawn in pieces, so the tap that asked for it answers at once and the next tap is not held back.
  const rows = useDeferredValue(offers, offers.slice(0, FIRST_ROWS))
  const isOwn = (o: Offer) => isOwnOffer(o, ownOfferIds, userId)
  if (table) return <OfferTable offers={rows} isOwn={isOwn} />
  return (
    <>
      {/* Compact rows are whole-row links, so the reputation explanation sits above them, not inside one. */}
      <div className="flex justify-end border-b border-brand-border-subtle px-4">
        <ExplanationPopover variant="text" explanation={REPUTATION_EXPLANATION} label={REPUTATION_EXPLANATION.trigger} more={<FaqTextLink slug="reputacao">{t('faq.reputationLink')}</FaqTextLink>} />
      </div>
      <ul aria-label={t('market.results.list')}>
        {rows.map((offer) => (
          <li key={offer.id} className="[content-visibility:auto] [contain-intrinsic-height:auto_7.5rem]"><Row offer={offer} own={isOwn(offer)} /></li>
        ))}
      </ul>
    </>
  )
})

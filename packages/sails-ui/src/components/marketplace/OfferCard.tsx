import { Link } from 'react-router'
import type { Offer } from '../../types'
import { PaymentMethods } from '../ui/PaymentMethods'
import { LIST_METHODS_MAX, LIST_METHODS_MAX_NARROW, offerPaymentMethods } from '../../lib/paymentMethods'
import { UserAvatar } from '../ui/UserAvatar'
import { formatAmount } from '../../lib/format'
import { formatPrice } from '../../lib/currency'
import { ASSET_LABELS, ASSET_SHORT_LABELS, PAYMENT_METHOD_LABELS } from '../../lib/labels'
import { AssetNetworkLabel } from '../ui/AssetIcon'
import { sellerTrust } from './offerList'
import { TrustLine } from '../ui/TrustLine'
import { offerRatings, ratingCompactItem } from '../../lib/ratings'
import { buttonVariants } from '../ui/button'
import { cn } from '../../lib/utils'
import { Check } from 'lucide-react'
import { t } from '../../i18n'

/**
 * Compact offer row for widths below the desktop table (OfferTable.tsx): the same cells folded into
 * three lines, hairline separators, no boxes. Line 1 seller + trust line, line 2 price, line 3 limits and
 * payment; the action (or "Sua oferta" on the viewer's own offer) sits on the right. The whole row is
 * the link; the action is a visual affordance only (no nested interactive element). With enlarged text the
 * action moves below the text once the text would get under 6rem: side by side, 200% left it a few pixels.
 */
export function OfferCard({ offer, own = false }: { offer: Offer; own?: boolean }) {
  const action = own ? t('market.offer.yours') : offer.side === 'SELL' ? t('labels.side.buy') : t('labels.side.sell')
  const { name, items } = sellerTrust(offer)
  const seller = name ?? t('market.offer.seller')
  const price = formatPrice(offer.priceFiat, offer.fiatCurrency)
  const limits = `${formatAmount(offer.minAmount)} – ${formatAmount(offer.maxAmount)} ${ASSET_SHORT_LABELS[offer.asset]}`
  // Real offers carry one method; only the dev demo has several (offerPaymentMethods).
  const methods = offerPaymentMethods(offer).map((m) => PAYMENT_METHOD_LABELS[m])
  // One concise accessible name instead of every cell's text read in a row (same wording as the table).
  // Ratings: dev demo only until LOOSE_WIRES.readRatings; real rows show nothing. On phone they sit on the line below.
  const ratings = offerRatings(offer)
  const rating = ratings ? ratingCompactItem(ratings) : null
  const label = t('market.offer.cardLabel', { action, asset: ASSET_LABELS[offer.asset], price, seller, rating: rating ? `, ${rating.srText}` : '', methods: methods.join(', '), limits })

  return (
    <Link to={`/offer/${offer.id}`} aria-label={label} className="offer-row flex-wrap items-start">
      <UserAvatar user={{ id: offer.user.id, displayName: seller }} size="sm" />
      <div className="min-w-0 grow basis-24">
        <div className="flex flex-wrap items-baseline gap-x-2">
          <span className="flex items-center gap-1 min-w-0">
            <span data-seller-name className="text-sm font-medium text-brand-text">{seller}</span>
            {offer.user.verified && <Check aria-label={t('market.offer.verified')} className="size-icon-xs shrink-0 text-brand-orange-accent" />}
          </span>
          <TrustLine items={items} className="text-xs text-brand-text-muted" />
        </div>
        {rating && <TrustLine items={[rating]} className="block mt-0.5 text-xs text-brand-text-muted" />}
        <div className="mt-1 flex flex-wrap items-baseline gap-x-1.5">
          {/* Grows to 200% text (WCAG 1.4.4) and wraps between the symbol and the number when the row is too narrow:
              Intl joins them with a no-break space, swapped here for a normal one. Assumes U+00A0 is never the grouping
              separator in the supported locales (fr groups with U+202F); revisit with formatToParts if one is added (fr-CA). */}
          <span data-price className="money-lg text-brand-text">{price.replace(/\u00a0/g, ' ')}</span>
          <span className="inline-flex flex-wrap items-center gap-x-1 text-xs text-brand-text-muted">
            {t('market.offer.per')} <AssetNetworkLabel asset={offer.asset} />
            {offer.fiatCurrency !== 'USD' && ` · ≈ $${offer.priceUsd} USD`}
          </span>
        </div>
        <div className="mt-1 flex flex-wrap items-center gap-x-3 gap-y-0.5 text-xs text-brand-text-secondary tabular-nums">
          <span><span className="sr-only">{t('market.offer.limitsPrefix')} </span>{limits}</span>
          <PaymentMethods labels={methods} max={LIST_METHODS_MAX} maxNarrow={LIST_METHODS_MAX_NARROW} layout="inline" className="text-xs" />
        </div>
      </div>
      {own ? (
        <span className="ml-auto shrink-0 self-center text-xs font-medium text-brand-text-secondary">{action}</span>
      ) : (
        <span aria-hidden="true" className={cn(buttonVariants({ variant: offer.side === 'SELL' ? 'buy-tonal' : 'sell-tonal', size: 'sm' }), 'ml-auto shrink-0 self-center min-w-[5.5rem]')}>
          {action}
        </span>
      )}
    </Link>
  )
}

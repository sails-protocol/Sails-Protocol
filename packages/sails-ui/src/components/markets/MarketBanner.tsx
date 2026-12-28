/**
 * Layer A: a market's 3:1 banner. With `image` (a local preview the person chose, never a remote link) it shows that
 * image; otherwise a flat band with the market's icon (cards and the market page draw no band at all without an image). A remote banner (an admin's link) is never loaded here: see AdminImage. Decorative.
 */
import { cn } from '../../lib/utils'
import type { MarketView } from '../../lib/myMarkets'
import { marketIconOf } from './MarketIcon'
import { isLocalPreviewUrl } from '../../lib/localImage'

export function MarketBanner({ market, image, className }: {
  market: Pick<MarketView, 'id' | 'relation' | 'visibility'>
  image?: string | null
  className?: string
}) {
  const Icon = marketIconOf(market)
  return (
    <div aria-hidden="true" className={cn('relative aspect-[3/1] w-full overflow-hidden rounded-lg bg-brand-elevated', className)}>
      {isLocalPreviewUrl(image) ? (
        <img src={image} alt="" className="h-full w-full object-cover object-center" />
      ) : (
        <div className="flex h-full w-full items-center justify-center">
          <Icon className="h-6 w-6 text-brand-text-muted" />
        </div>
      )}
    </div>
  )
}

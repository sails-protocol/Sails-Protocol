import type { ReactNode } from 'react'
import type { LucideIcon } from 'lucide-react'
import { InfoTooltip } from './InfoTooltip'
import { cn } from '../../lib/utils'

export interface StatItem {
  label: string
  /** Decorative icon before the label. */
  icon?: LucideIcon
  value: ReactNode
  /** Definition shown in an info tooltip next to the label. */
  info?: string
}

/** Layer A: a row of label/value stats with no boxes, left-aligned; two per row on phones (2×2 for four). */
export function StatStrip({ items, className }: { items: StatItem[]; className?: string }) {
  return (
    <dl className={cn('grid grid-cols-2 gap-x-8 gap-y-3 sm:flex sm:flex-wrap', className)}>
      {items.map((item) => (
        <div key={item.label} className="min-w-0">
          <dt className="flex items-center gap-1 text-xs text-brand-text-muted">
            {item.icon && <item.icon aria-hidden="true" className="size-icon-xs shrink-0" />}
            {/* Own box so a long label (de/fr at 200% text) wraps beside the info icon instead of pushing it off screen. */}
            <span className="min-w-0 break-words hyphens-auto">{item.label}</span>
            {item.info && <InfoTooltip text={item.info} />}
          </dt>
          <dd className="money text-brand-text">{item.value}</dd>
        </div>
      ))}
    </dl>
  )
}

/**
 * Secondary detail behind a button on phones only (below md). From md up the button is gone and the detail always shows.
 * The caller keeps the state, so a link straight to the section can open it.
 */
import { useId, type ReactNode } from 'react'
import { ChevronDown } from 'lucide-react'
import { Button } from '../ui/button'
import { cn } from '../../lib/utils'

export function PhoneFold({ open, onOpenChange, show, hide, className, contentClassName, children }: {
  open: boolean
  onOpenChange: (open: boolean) => void
  /** Button text while closed ("Ver gráficos") and while open ("Ocultar gráficos"). */
  show: string
  hide: string
  className?: string
  contentClassName?: string
  children: ReactNode
}) {
  const id = useId()
  return (
    <div className={className}>
      <Button type="button" variant="secondary" aria-expanded={open} aria-controls={id} onClick={() => onOpenChange(!open)} className="h-auto min-h-11 w-full whitespace-normal md:hidden">
        {open ? hide : show}
        <ChevronDown aria-hidden="true" className={cn('transition-transform duration-short', open && 'rotate-180')} />
      </Button>
      <div id={id} className={cn(!open && 'max-md:hidden', open && 'max-md:mt-4', contentClassName)}>{children}</div>
    </div>
  )
}

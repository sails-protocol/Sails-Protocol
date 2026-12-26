/** One line for who arrives without an account: opens the four steps of a trade, leads to Ajuda, and can be dismissed. */
import { useId, useRef, useState } from 'react'
import { Link } from 'react-router'
import { ChevronDown } from 'lucide-react'
import { Button } from '../ui/button'
import { cn } from '../../lib/utils'
import { faqPath } from '../../lib/faq'
import { dismissFirstVisit, firstVisitDismissed, stepsOf } from '../../lib/firstVisit'
import { t } from '../../i18n'

export function FirstVisit({ className }: { className?: string }) {
  const [hidden, setHidden] = useState(firstVisitDismissed)
  const [open, setOpen] = useState(false)
  const id = useId()
  const line = useRef<HTMLDivElement>(null)
  if (hidden) return null
  const dismiss = () => {
    dismissFirstVisit()
    // The button leaves with the line: focus goes on to the next control instead of getting lost.
    line.current?.nextElementSibling?.querySelector<HTMLElement>('button, a[href]')?.focus()
    setHidden(true)
  }
  return (
    <div ref={line} className={cn('rounded-lg border border-brand-border-subtle bg-brand-surface', className)}>
      <button
        type="button"
        aria-expanded={open}
        aria-controls={id}
        onClick={() => setOpen((o) => !o)}
        className="state-layer flex min-h-11 w-full items-center justify-between gap-2 rounded-lg px-4 py-2 text-left text-body-sm font-medium text-brand-text"
      >
        {t('market.firstVisit.title')}
        <ChevronDown aria-hidden="true" className={cn('size-icon-sm shrink-0 text-brand-text-secondary transition-transform duration-short', open && 'rotate-180')} />
      </button>
      <div id={id} hidden={!open} className="px-4 pb-2">
        <ol className="max-w-[68ch] list-decimal space-y-2 pl-5 pt-1 text-body-sm text-brand-text-secondary">
          {stepsOf(t('faq.howItWorks.a')).map((step) => <li key={step}>{step}</li>)}
        </ol>
        <div className="mt-1 flex flex-wrap items-center gap-x-4">
          <Link to={faqPath('como-funciona')} className="inline-flex min-h-11 items-center text-body-sm font-medium text-brand-link underline underline-offset-2 hover:decoration-2">{t('market.firstVisit.more')}</Link>
          <Button type="button" variant="ghost" size="sm" onClick={dismiss} className="-ml-3 h-auto min-h-11 whitespace-normal">{t('market.firstVisit.dismiss')}</Button>
        </div>
      </div>
    </div>
  )
}

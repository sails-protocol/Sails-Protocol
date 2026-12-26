import { lazy, Suspense, useState } from 'react'
import { useNodeConnection } from '../../hooks/useNodeConnection'
import type { NodeConnectionStatus } from '../../lib/nodeConnection'
import { isDemoMode } from '../../lib/demoMarkers'
import { DOCS_URL, SUPPORT_EMAIL } from '../../lib/docs'
import { SAFETY_CENTER_LINK_PROPS, SafetyCenterNewTab, safetyCenterHref } from '../safety/SafetyCenterLink'
import { cn } from '../../lib/utils'
import { getLocale, t } from '../../i18n'

// Demo tools exist only in dev builds: in production this is null and the chunk is dropped.
const DemoPanel = import.meta.env.DEV ? lazy(() => import('../../demo/DemoPanel').then((m) => ({ default: m.DemoPanel }))) : null

const DOT: Record<NodeConnectionStatus, string> = {
  online: 'bg-brand-success-fg',
  unreachable: 'bg-brand-danger-fg',
  unknown: 'bg-brand-text-muted',
}

/**
 * Bottom bar from 600 px (PO 2026-11-29; the common trading-app status bar): the real connection to the Sails node on the left
 * (the same status as Configurações → Rede; the demo has no node and says so), links on the right. Support doesn't
 * exist yet ("Em breve", no fake page); Terms, Privacy and Risk disclosure open the Safety Center in the user's language. Below 600 px the bottom nav takes this
 * place; the same links live in Configurações → Ajuda e Sobre. Pinned to the bottom only from 1024 px: on a tablet
 * it wraps to 2 lines (and more at 200% text), so there it sits at the end of the page instead of covering it.
 */
export function StatusFooter() {
  const status = useNodeConnection()
  const demo = isDemoMode()
  const [demoOpen, setDemoOpen] = useState(false)
  // 24 px high with a mouse (the bar keeps its 32), 44 on touch: laid out, so targets on wrapped lines never overlap.
  const link = 'inline-flex min-h-6 touch:min-h-11 items-center rounded-sm text-brand-text-secondary hover:text-brand-text underline-offset-2 hover:underline'
  const soon = (label: string) => (
    <span className="text-brand-text-muted">
      {label} ({t('common.soon')})
    </span>
  )
  const openDemo = (className: string) => (
    <button type="button" aria-haspopup="dialog" onClick={() => setDemoOpen(true)} className={cn(link, className)}>{t('shell.footer.demo')}</button>
  )
  return (
    <>
    {/* Phones have no status bar: in the demo the same button ends the page, inside the space kept for the bottom nav. */}
    {demo && openDemo('medium:hidden mx-auto flex min-h-11 items-center px-3 text-caption -mt-[calc(6rem+env(safe-area-inset-bottom))] mb-[calc(5rem+env(safe-area-inset-bottom))]')}
    <footer
      aria-label={t('shell.footer.label')}
      className="hidden medium:flex lg:sticky lg:bottom-0 z-30 min-h-8 flex-wrap items-center justify-between gap-x-4 gap-y-1 touch:gap-y-0 border-t border-brand-border-subtle bg-brand-bg/95 px-4 py-1 text-caption backdrop-blur"
    >
      <span className="inline-flex items-center gap-1.5 text-brand-text-secondary">
        <span aria-hidden="true" className={cn('size-2 rounded-full', demo ? 'bg-brand-text-muted' : DOT[status])} />
        {demo ? openDemo('') : t('shell.footer.nodeStatus', { status: t(`settings.network.status.${status}`) })}
      </span>
      <div className="flex flex-wrap items-center gap-x-4 gap-y-1 touch:gap-y-0">
        <a href={DOCS_URL} target="_blank" rel="noopener noreferrer" className={link}>
          {t('shell.footer.docs')}<span className="sr-only">{getLocale() === 'en' ? '' : ` ${t('shell.safetyCenter.inEnglish')}`} {t('shell.safetyCenter.newTab')}</span>
        </a>
        <a href={safetyCenterHref()} {...SAFETY_CENTER_LINK_PROPS} className={link}>
          {t('shell.safetyCenter.label')}<SafetyCenterNewTab />
        </a>
        {SUPPORT_EMAIL ? <a href={`mailto:${SUPPORT_EMAIL}`} className={link}>{t('shell.footer.support')}</a> : soon(t('shell.footer.support'))}
        {(['terms', 'privacy', 'riskDisclosure'] as const).map((page) => (
          <a key={page} href={safetyCenterHref(page)} {...SAFETY_CENTER_LINK_PROPS} className={link}>
            {t(`shell.footer.${page}`)}<SafetyCenterNewTab />
          </a>
        ))}
      </div>
    </footer>
    {DemoPanel && demo && <Suspense fallback={null}><DemoPanel open={demoOpen} onOpenChange={setDemoOpen} /></Suspense>}
    </>
  )
}

import { useNodeConnection } from '../../hooks/useNodeConnection'
import type { NodeConnectionStatus } from '../../lib/nodeConnection'
import { isDemoMode } from '../../lib/demoMarkers'
import { DOCS_URL } from '../../lib/docs'
import { SAFETY_CENTER_LINK_PROPS, SafetyCenterNewTab, safetyCenterHref } from '../safety/SafetyCenterLink'
import { LEGAL_PAGE_URLS } from '../../lib/safetyCenter'
import { cn } from '../../lib/utils'
import { getLocale, t } from '../../i18n'

const DOT: Record<NodeConnectionStatus, string> = {
  online: 'bg-brand-success-fg',
  unreachable: 'bg-brand-danger-fg',
  unknown: 'bg-brand-text-muted',
}

/**
 * Bottom bar from 600 px (PO 2026-11-29; the common trading-app status bar): the real connection to the Sails node on the left
 * (the same status as Configurações → Rede; the demo has no node and says so), links on the right. Support doesn't
 * exist yet, and Terms and Privacy stay "Em breve" until the CTO publishes them (LEGAL_PAGE_URLS; no fake page). Below 600 px the bottom nav takes this
 * place; the same links live in Configurações → Ajuda e Sobre. Pinned to the bottom only from 1024 px: on a tablet
 * it wraps to 2 lines (and more at 200% text), so there it sits at the end of the page instead of covering it.
 */
export function StatusFooter() {
  const status = useNodeConnection()
  const demo = isDemoMode()
  const link = 'rounded-sm text-brand-text-secondary hover:text-brand-text underline-offset-2 hover:underline'
  const soon = (label: string) => (
    <span className="text-brand-text-muted">
      {label} ({t('common.soon')})
    </span>
  )
  const legal = (label: string, url: string | null) =>
    url ? (
      <a href={url} {...SAFETY_CENTER_LINK_PROPS} className={link}>
        {label}<SafetyCenterNewTab />
      </a>
    ) : (
      soon(label)
    )
  return (
    <footer
      aria-label={t('shell.footer.label')}
      className="hidden medium:flex lg:sticky lg:bottom-0 z-30 min-h-8 flex-wrap items-center justify-between gap-x-4 gap-y-1 border-t border-brand-border-subtle bg-brand-bg/95 px-4 py-1 text-caption backdrop-blur"
    >
      <span className="inline-flex items-center gap-1.5 text-brand-text-secondary">
        <span aria-hidden="true" className={cn('size-2 rounded-full', demo ? 'bg-brand-text-muted' : DOT[status])} />
        {demo ? t('shell.footer.demo') : t('shell.footer.nodeStatus', { status: t(`settings.network.status.${status}`) })}
      </span>
      <div className="flex flex-wrap items-center gap-x-4 gap-y-1">
        <a href={DOCS_URL} target="_blank" rel="noopener noreferrer" className={link}>
          {t('shell.footer.docs')}<span className="sr-only">{getLocale() === 'en' ? '' : ` ${t('shell.safetyCenter.inEnglish')}`} {t('shell.safetyCenter.newTab')}</span>
        </a>
        <a href={safetyCenterHref()} {...SAFETY_CENTER_LINK_PROPS} className={link}>
          {t('shell.safetyCenter.label')}<SafetyCenterNewTab />
        </a>
        {soon(t('shell.footer.support'))}
        {legal(t('shell.footer.terms'), LEGAL_PAGE_URLS.terms)}
        {legal(t('shell.footer.privacy'), LEGAL_PAGE_URLS.privacy)}
      </div>
    </footer>
  )
}

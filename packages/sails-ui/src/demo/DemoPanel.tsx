/**
 * DEV-ONLY dialog with every demo tool, opened from the status bar (StatusFooter): the screens themselves carry no demo
 * notice, so testing feels like the product. On a trade it shows the viewer's role and the escrow status and plays the
 * counterparty's next step, since the person testing is only ever one of the two parties.
 */
import { useEffect, useState } from 'react'
import { toast } from '../components/ui/toast'
import { Button } from '../components/ui/button'
import { Dialog, DialogContent, DialogDescription, DialogTitle } from '../components/ui/dialog'
import { EscrowStatusBadge } from '../components/ui/StatusBadges'
import { firstActiveOwnOffer, REFRESH_TRADE_ID, resetDemoAndReload, simulateCounterparty, simulateIncomingTrade, viewTrade, type DemoTradeView } from './demoBackend'
import { TRADES_ROUTES } from '../components/layout/navMatch'
import { useT, type MessageKey } from '../i18n'

const ROLE_LABEL: Record<DemoTradeView['role'], MessageKey> = {
  buyer: 'shell.demo.role.buyer',
  seller: 'shell.demo.role.seller',
  none: 'shell.demo.role.none',
  'signed-out': 'shell.demo.role.signedOut',
}

// Trade.tsx refetches only when its route param changes: hop through a
// placeholder id and back so it reloads the state the simulation changed.
function refreshTradePage() {
  const real = window.location.pathname + window.location.search
  const go = (url: string) => {
    window.history.replaceState(window.history.state, '', url)
    window.dispatchEvent(new PopStateEvent('popstate', { state: window.history.state }))
  }
  go(`/trade/${REFRESH_TRADE_ID}`)
  setTimeout(() => go(real), 50)
}

export function DemoPanel({ open, onOpenChange }: { open: boolean; onOpenChange: (open: boolean) => void }) {
  const t = useT()
  const [path, setPath] = useState(window.location.pathname)
  const [, setTick] = useState(0)
  // shortcut: polls the URL and demo state while the dialog is open; fine for a dev-only tool.
  useEffect(() => {
    if (!open) return
    setPath(window.location.pathname)
    const id = setInterval(() => { setPath(window.location.pathname); setTick((n) => n + 1) }, 500)
    return () => clearInterval(id)
  }, [open])

  const tradeId = /^\/trade\/([^/]+)$/.exec(path)?.[1]
  const view = tradeId && tradeId !== REFRESH_TRADE_ID ? viewTrade(tradeId) : null

  const simulate = () => {
    if (!tradeId) return
    try {
      const { label, live } = simulateCounterparty(tradeId)
      toast.success(t('shell.demo.simulated', { label }))
      onOpenChange(false) // the result is on the page behind
      if (!live) refreshTradePage()
    } catch (err) {
      toast.error(err instanceof Error ? err.message : t('shell.demo.simulateFailed'))
    }
  }

  // A fictional counterparty opens a trade on your first active offer, so the seller journey can be repeated.
  const ownOffer = firstActiveOwnOffer()
  const newTrade = () => {
    try {
      if (!ownOffer) throw new Error(t('shell.demo.noActiveOffer'))
      const id = simulateIncomingTrade(ownOffer)
      toast.success(t('trades.offers.simulatedTrade'))
      onOpenChange(false)
      window.history.pushState(null, '', `/trade/${id}`)
      window.dispatchEvent(new PopStateEvent('popstate', { state: null }))
    } catch (err) {
      toast.error(err instanceof Error ? err.message : t('shell.demo.simulateFailed'))
    }
  }
  const action = 'w-full min-h-[44px] whitespace-normal'
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="max-h-[90dvh] overflow-y-auto sm:max-w-md">
        <DialogTitle>{t('shell.demo.region')}</DialogTitle>
        <DialogDescription>{t('shell.demo.bannerLong')}</DialogDescription>
        <div className="space-y-2 text-sm">
          {!tradeId ? null : view ? (
            <>
              <p>{t(ROLE_LABEL[view.role])}</p>
              <p className="flex items-center gap-2">
                <span className="text-brand-text-secondary">{t('shell.demo.escrowLabel')}</span>
                {view.escrowStatus ? <EscrowStatusBadge status={view.escrowStatus} /> : <span>{t('shell.demo.escrowNotCreated')}</span>}
              </p>
              <Button variant="secondary" onClick={simulate} disabled={!view.nextCounterpartyStep} className={action}>
                {t('shell.demo.simulate')}
              </Button>
              <p className="text-xs text-brand-text-secondary">
                {view.nextCounterpartyStep ? t('shell.demo.nextStep', { step: view.nextCounterpartyStep }) : t('shell.demo.noPending')}
              </p>
            </>
          ) : (
            <p className="text-brand-text-secondary">{t('shell.demo.loadingTrade')}</p>
          )}
          {/* On a trade and on "Minhas ofertas", where a new demo trade starts. */}
          {(tradeId || path === TRADES_ROUTES.offers) && (
            <Button variant="secondary" onClick={newTrade} disabled={!ownOffer} className={action}>
              {t('trades.offers.simulateTrade')}
            </Button>
          )}
          <Button asChild variant="outline" className={action}><a href="/dev/wiring">{t('shell.demo.wiring')}</a></Button>
          <Button variant="outline" onClick={resetDemoAndReload} className={action}>{t('shell.demo.resetDemo')}</Button>
          {/* Full reload on purpose: turning the demo off must restore the real client. */}
          <Button asChild variant="outline" className={action}><a href="/?demo=0">{t('shell.demo.exit')}</a></Button>
        </div>
      </DialogContent>
    </Dialog>
  )
}

/**
 * Shell banner while the configured nó Sails cannot be reached (lib/nodeConnection.ts: a request got no response
 * at all; an HTTP error never shows it). "Tentar de novo" repeats one light read the Market already makes
 * (liquidity.discover, one offer) and, once the node answers, asks the shell to reload the page's data.
 * After an outage the same read also repeats quietly until it answers (lib/nodeRecovery.ts); the Market then reads its
 * list again. The banner hides on its own as soon as any request gets a response. Never in demo mode (no network there).
 */
import { useEffect, useRef, useState } from 'react'
import { WifiOff } from 'lucide-react'
import { Alert } from '../ui/alert'
import { Button } from '../ui/button'
import { useNodeConnection } from '../../hooks/useNodeConnection'
import { getNodeConnectionStatus, subscribeNodeConnection } from '../../lib/nodeConnection'
import { watchNodeReturn } from '../../lib/nodeRecovery'
import { sailsClient } from '../../lib/sailsClient'
import { isDemoMode } from '../../lib/demoMarkers'
import { t } from '../../i18n'

/** The outcome is in lib/nodeConnection.ts: an HTTP error still means the node answered. */
const read = () => sailsClient.liquidity.discover({ asset: 'BTC', side: 'SELL', limit: 1 }).then(() => undefined, () => undefined)

export function NodeUnreachableBanner({ onReconnected }: { onReconnected: () => void }) {
  const status = useNodeConnection()
  const [retrying, setRetrying] = useState(false)
  const asked = useRef(false)
  const recovery = useRef<ReturnType<typeof watchNodeReturn> | null>(null)
  const shown = status === 'unreachable' && !isDemoMode()

  const retry = async () => {
    if (retrying) return
    setRetrying(true)
    asked.current = true
    await read()
    asked.current = false
    setRetrying(false)
    if (getNodeConnectionStatus() !== 'online') return
    recovery.current?.cancel()
    onReconnected()
  }

  useEffect(() => {
    if (isDemoMode()) return
    const watch = watchNodeReturn({
      read,
      answered: () => getNodeConnectionStatus() === 'online',
      skip: () => document.hidden || !navigator.onLine || asked.current,
    }, () => getNodeConnectionStatus() === 'unreachable', subscribeNodeConnection)
    recovery.current = watch
    return watch.stop
  }, [])

  return (
    // Polite and always mounted, so the message is announced when it appears without interrupting.
    <div role="status" aria-live="polite">
      {shown && (
        <div className="max-w-7xl mx-auto px-4 md:px-6 xl:px-8 pt-4">
          <Alert
            tone="danger"
            icon={WifiOff}
            action={
              <Button variant="secondary" size="sm" onClick={retry} aria-disabled={retrying || undefined}>
                {retrying ? t('shell.node.retrying') : t('shell.node.retry')}
              </Button>
            }
          >
            {t('shell.node.unreachable')}
          </Alert>
        </div>
      )}
    </div>
  )
}

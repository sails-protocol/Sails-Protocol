import { useEffect, useRef, useSyncExternalStore } from 'react'
import { getYourTurn, isBusy, subscribeYourTurn, watchYourTurn, type YourTurn } from '../lib/yourTurn'

/** Trades waiting for the person; null while unknown. */
export function useYourTurn(): YourTurn | null {
  return useSyncExternalStore(subscribeYourTurn, getYourTurn, getYourTurn)
}

/** Keeps that number fresh while someone is signed in. Mounted once (Layout). */
export function useYourTurnWatch(userId: string | undefined, pathname: string): void {
  const path = useRef(pathname)
  path.current = pathname
  const watch = useRef<ReturnType<typeof watchYourTurn> | null>(null)

  useEffect(() => {
    if (!userId) return
    const started = watchYourTurn(userId, () => ({ pathname: path.current, visible: document.visibilityState === 'visible', busy: isBusy(document) }))
    watch.current = started
    document.addEventListener('visibilitychange', started.read)
    return () => {
      document.removeEventListener('visibilitychange', started.read)
      started.stop()
      watch.current = null
    }
  }, [userId])

  useEffect(() => { watch.current?.read() }, [pathname])
}

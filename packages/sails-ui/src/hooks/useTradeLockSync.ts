import { useEffect, type Dispatch, type SetStateAction } from 'react'
import type { Escrow, Trade } from '@satsails/p2p-trading-sdk'
import { sailsClient } from '../lib/sailsClient'
import { paymentDetailsOutdated } from '../lib/tradeState'

const POLL_MS = 15_000

interface Input {
  trade: Trade | null
  escrow: Escrow | null
  userId: string | undefined
  /** The deposit address still waits on a payout destination. */
  waiting: boolean
  setTrade: Dispatch<SetStateAction<Trade | null>>
  setEscrow: Dispatch<SetStateAction<Escrow | null>>
}

/** Keeps an open trade page right across the lock, even when no live frame arrives. Returns true while the payment details are being read again. */
export function useTradeLockSync({ trade, escrow, userId, waiting, setTrade, setEscrow }: Input): boolean {
  const isParty = !!userId && !!trade && (userId === trade.buyerId || userId === trade.sellerId)
  // A destination recorded by the other party sends no live frame, and the lock's frame can be lost: ask until the lock.
  const waitingForLock = waiting || (isParty && escrow?.status === 'CREATED')
  useEffect(() => {
    if (!escrow || !waitingForLock) return
    const timer = setInterval(async () => {
      const fresh = await sailsClient.settlement.get(escrow.id).catch(() => null)
      if (fresh) setEscrow((prev) => (prev?.id === fresh.id ? fresh : prev))
    }, POLL_MS)
    return () => clearInterval(timer)
  }, [escrow?.id, waitingForLock])

  // The payment details open with the escrow's state: read the trade again when it was read in another one, until it answers.
  const outdated = paymentDetailsOutdated(trade, escrow?.status, userId)
  useEffect(() => {
    if (!outdated || !trade || !escrow) return
    let cancelled = false
    const read = async () => {
      const [t, e] = await Promise.all([
        sailsClient.openp2p.getTrade(trade.id).catch(() => null),
        sailsClient.settlement.get(escrow.id).catch(() => null),
      ])
      if (cancelled) return
      if (t) setTrade(t)
      if (e) setEscrow(e)
    }
    void read()
    const timer = setInterval(read, POLL_MS)
    return () => { cancelled = true; clearInterval(timer) }
  }, [outdated, trade?.id, escrow?.id, escrow?.status])

  return outdated
}

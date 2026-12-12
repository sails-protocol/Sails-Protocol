/**
 * Layer C: reads `settlement.getDeposits(escrowId)` (P-1) and shows it in DepositStatusPanel. Mounted by Trade for a
 * MULTISIG escrow (depositsReadShown).
 */
import { useCallback, useEffect, useRef, useState } from 'react'
import type { EscrowStatus } from '../../types'
import { sailsClient } from '../../lib/sailsClient'
import { deriveDepositStatus, unreadableDeposits, type EscrowDepositsRead } from '../../lib/depositStatus'
import { DepositStatusPanel } from './DepositStatusPanel'

export function EscrowDepositsSection({ escrowId, escrowStatus }: { escrowId: string; escrowStatus: EscrowStatus }) {
  const [state, setState] = useState<{ escrowId: string; read: EscrowDepositsRead } | null>(null)
  const [refreshing, setRefreshing] = useState(false)
  const latest = useRef(0)

  const load = useCallback(async () => {
    const request = ++latest.current
    setRefreshing(true)
    let read: EscrowDepositsRead
    try { read = await sailsClient.settlement.getDeposits(escrowId) } catch { read = unreadableDeposits(new Date()) }
    // Only the newest request lands: a late answer (older refresh or previous escrow) is dropped.
    if (request !== latest.current) return
    setState({ escrowId, read })
    setRefreshing(false)
  }, [escrowId])

  useEffect(() => { void load() }, [load])

  if (!state || state.escrowId !== escrowId) return null
  return <DepositStatusPanel view={deriveDepositStatus(state.read, escrowStatus)} onRefresh={() => void load()} refreshing={refreshing} />
}

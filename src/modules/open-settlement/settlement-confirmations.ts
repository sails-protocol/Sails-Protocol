/**
 * Confirmations of each trade's release/refund transaction, for the trade list. The Protocol Fee is an output of that
 * same transaction, so one count serves both. null means "not read", never zero; 0 means read and unconfirmed.
 */
import { prisma } from '../../common/database'
import { fetchChainTipHeight, fetchTransactionConfirmationStatus } from './multisig.provider'

// shortcut: only the first N rows with a transaction (newest first) are read from the explorer; the rest answer null.
export const MAX_EXPLORER_STATUS_READS = 20

// List traffic must not compete with the reorg and fee sweepers for the same explorer, so reads are shared for a while.
// A failed read is held too (as null): an outage is when repeating it costs most.
// shortcut: per process; move to Redis if the API runs many instances.
export const EXPLORER_CACHE_TTL_MS = 60_000
const MAX_CACHED_READS = 5_000
const reads = new Map<string, { expiresAt: number; value: Promise<unknown> }>()

function cached<T>(key: string, read: () => Promise<T>): Promise<T | null> {
  const now = Date.now()
  const hit = reads.get(key)
  if (hit && hit.expiresAt > now) return hit.value as Promise<T | null>
  if (reads.size >= MAX_CACHED_READS) reads.clear()
  const value = read().catch(() => null)
  reads.set(key, { expiresAt: now + EXPLORER_CACHE_TTL_MS, value })
  return value
}

const sameHex = (a: string | null, b: string): boolean => a?.toLowerCase() === b.toLowerCase()

interface TradeWithSettlementTx {
  escrow?: { id: string; type: string; txReleaseId: string | null } | null
}

export interface TradeSettlement {
  txid: string
  confirmations: number | null
  fee: { requiredConfirmations: number | null; collectionStatus: string | null } | null
}

export async function withSettlementConfirmations<T extends TradeWithSettlementTx>(
  trades: T[],
): Promise<Array<T & { settlement: TradeSettlement | null }>> {
  const sent = trades.flatMap((t) => (t.escrow?.txReleaseId ? [t.escrow] : []))
  if (!sent.length) return trades.map((t) => ({ ...t, settlement: null }))

  // A fee belongs to this transaction only if its broadcast evidence names the same txid.
  const obligations = await prisma.feeObligation.findMany({
    where: { escrowId: { in: sent.map((e) => e.id) } },
    select: {
      escrowId: true,
      collectionStatus: true,
      feePolicyVersion: { select: { requiredConfirmations: true } },
      evidence: { where: { kind: 'BROADCAST' }, select: { txid: true } },
    },
  })

  const toRead = sent.filter((e) => e.type === 'MULTISIG').slice(0, MAX_EXPLORER_STATUS_READS)
  const confirmations = new Map<string, number>()
  // One tip for the whole page; if it cannot be read, no count can, so no status is asked for.
  const tip = toRead.length ? await cached('tip', fetchChainTipHeight) : null
  if (tip !== null) {
    await Promise.all(toRead.map(async (escrow) => {
      const txid = escrow.txReleaseId!
      const status = await cached(`tx:${txid}`, () => fetchTransactionConfirmationStatus(txid))
      if (!status) return
      if (!status.confirmed) confirmations.set(escrow.id, 0)
      // A block above the tip we read (it moved in between) is not counted as anything.
      else if (status.blockHeight !== null && status.blockHeight <= tip) confirmations.set(escrow.id, tip - status.blockHeight + 1)
    }))
  }

  return trades.map((trade) => {
    const escrow = trade.escrow
    if (!escrow?.txReleaseId) return { ...trade, settlement: null }
    const fee = obligations.find((o) => o.escrowId === escrow.id && o.evidence.some((e) => sameHex(e.txid, escrow.txReleaseId!)))
    return {
      ...trade,
      settlement: {
        txid: escrow.txReleaseId,
        confirmations: confirmations.get(escrow.id) ?? null,
        fee: fee ? { requiredConfirmations: fee.feePolicyVersion.requiredConfirmations, collectionStatus: fee.collectionStatus } : null,
      },
    }
  })
}

/**
 * A trade's record, receipt and period CSV (#885, #746). Only what Sails recorded: no chat, bank details or dispute
 * evidence, nothing inferred. A TXID is never proof of the fiat payment, and its presence is not a confirmation.
 */
import type { Escrow, Trade } from '@satsails/p2p-trading-sdk'
import { explorerTxUrl } from './explorerLinks'
import type { EscrowDepositsRead } from './depositStatus'

export interface ChainEvent { at: string | null; txid: string | null; url: string | null }

export function chainEvents(escrow: Escrow | null) {
  // Only these escrow types record an on-chain transaction id; others may record another kind of reference.
  const onChain = escrow?.type === 'MULTISIG' || escrow?.type === 'SAFE_GUARD_EVM'
  // A link needs the network for certain: only a Bitcoin mainnet deposit address says so ('bcrt1' is regtest).
  const network = escrow?.type === 'MULTISIG' && escrow.multisigAddr?.startsWith('bc1') ? 'bitcoin' : ''
  const event = (at: string | null | undefined, txid: string | null | undefined): ChainEvent => {
    const recorded = (onChain && txid) || null
    return { at: at ?? null, txid: recorded, url: explorerTxUrl(network, recorded ?? undefined) }
  }
  const status = escrow?.status
  return {
    // False: this escrow type may record another kind of reference, so "no transaction" cannot be claimed.
    known: !escrow || onChain,
    deposit: event(escrow?.lockedAt, escrow?.txLockId),
    outcomeKind: status === 'COMPLETED' ? 'release' : status === 'REFUNDED' ? 'refund' : status === 'SPLIT' ? 'split' : null,
    outcome: event(escrow?.releasedAt, escrow?.txReleaseId),
  } as const
}

/**
 * Confirmations of the recorded deposit outpoint, from the escrow's deposit read. null is unknown, never zero: the
 * read failed, the explorer was out, or that output is not listed. Contract: counts only on BOUND/EXACT_CANDIDATE.
 */
export function depositConfirmations(read: EscrowDepositsRead | null, escrow: Pick<Escrow, 'txLockId' | 'txLockVout'> | null) {
  if (!read?.source.available || !escrow?.txLockId) return null
  const found = read.deposits.find((d) => d.txid === escrow.txLockId && (escrow.txLockVout === null || d.vout === escrow.txLockVout))
  if (!found || (found.classification !== 'BOUND' && found.classification !== 'EXACT_CANDIDATE')) return null
  return { count: found.confirmations, required: read.requiredConfirmations, checkedAt: read.source.checkedAt }
}

// A cell starting with = + - @ would run as a formula in a spreadsheet.
const csvCell = (v: string) => `"${(/^[=+\-@\t\r]/.test(v) ? `'${v}` : v).replace(/"/g, '""')}"`

export const csv = (rows: string[][]) => rows.map((r) => r.map(csvCell).join(',')).join('\r\n')

/** `from` and `to` are the date inputs' YYYY-MM-DD, both inclusive, in the viewer's own time zone; '' is open. */
export function inPeriod(trade: Pick<Trade, 'createdAt'>, from: string, to: string): boolean {
  const at = new Date(trade.createdAt).getTime()
  return (!from || at >= new Date(`${from}T00:00:00`).getTime()) && (!to || at <= new Date(`${to}T23:59:59.999`).getTime())
}

/** `ruling` is overwritten on every appeal, so it is the decision only once the dispute is RESOLVED; null otherwise. */
export function rulingKey(dispute: { status: string; ruling?: 'RELEASE' | 'REFUND' | 'SPLIT' | null } | undefined) {
  return dispute?.status === 'RESOLVED' && dispute.ruling ? ({ RELEASE: 'record.release', REFUND: 'record.refund', SPLIT: 'record.split' } as const)[dispute.ruling] : null
}

/** Every page, not just the ones on screen: a statement that silently stops at 50 would be wrong. */
export async function allTrades(getPage: (page: { limit: number; offset: number }) => Promise<{ trades: Trade[]; hasMore: boolean }>): Promise<Trade[]> {
  const all: Trade[] = []
  // shortcut: 200 pages (10,000 trades). A node that ignores `offset` must not loop forever; hitting it fails the export.
  for (let i = 0; i < 200; i++) {
    const page = await getPage({ limit: 50, offset: all.length })
    all.push(...page.trades)
    if (!page.hasMore || page.trades.length === 0) return all
  }
  throw new Error('too many pages')
}

export function download(name: string, text: string, type: string) {
  const url = URL.createObjectURL(new Blob([text], { type }))
  const a = document.createElement('a')
  a.href = url
  a.download = name
  a.click()
  URL.revokeObjectURL(url)
}

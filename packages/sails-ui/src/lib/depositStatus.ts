/**
 * P-1 deposit read (contract: EPM-registros/CONTRATO_UI_P1_P4_depositos_2026-12-05.md, closed with the Principal
 * 2026-12-05). Turns `GET /v1/settlement/escrow/:id/deposits` into what the trade screen may say. Rules from the
 * contract and the CTO addendum: "financiado" only from the escrow status FUNDS_LOCKED, never from a deposit; an
 * explorer outage says "not available now", never "no deposit"; several exact candidates are listed and none is shown
 * as chosen; confirmations only on BOUND/EXACT_CANDIDATE; nothing is inferred about key control or spend authority.
 *
 * shortcut: these types mirror the contract until the SDK exposes `settlement.deposits()`; switch to the SDK types then.
 */
import { t } from '../i18n'
import { formatAmount, formatTime } from './format'

export type DepositClassification = 'BOUND' | 'EXACT_CANDIDATE' | 'AMOUNT_MISMATCH' | 'CLAIMED_BY_OTHER_ESCROW'
export type DepositReturnable = 'NOT_APPLICABLE' | 'KEY_CONTROL_PROOF_REQUIRED' | 'RESOLUTION_ONLY'

export interface EscrowDeposit {
  txid: string
  vout: number
  sats: number
  confirmations: number
  classification: DepositClassification
  returnable: DepositReturnable
  /** P-4; always null until it ships. Only `state` is read here. */
  review: { state: 'IN_REVIEW' | 'DECIDED' } | null
}

export interface EscrowDepositsRead {
  source: { available: boolean; checkedAt: string }
  expectedSats: number
  requiredConfirmations: number
  deposits: EscrowDeposit[]
}

export interface DepositRowView {
  outpoint: string
  title: string
  amount: string
  /** Lines under the title, in order. */
  notes: string[]
}

export interface DepositStatusView {
  checkedAt: string
  /** Shown when the read could not be completed; then `rows` is empty and must not be read as "no deposit". */
  unavailable: string | null
  empty: string | null
  /** Shown when more than one exact candidate exists: none of them was chosen. */
  severalExact: string | null
  rows: DepositRowView[]
}

const sats = (n: number) => t('deposits.sats', { amount: formatAmount(n, 0) })

export function deriveDepositStatus(read: EscrowDepositsRead, escrowStatus: string): DepositStatusView {
  const checkedAt = t('deposits.checkedAt', { time: formatTime(read.source.checkedAt) })
  if (!read.source.available) {
    return { checkedAt, unavailable: t('deposits.unavailable'), empty: null, severalExact: null, rows: [] }
  }
  const funded = escrowStatus === 'FUNDS_LOCKED'
  const exactCount = read.deposits.filter((d) => d.classification === 'EXACT_CANDIDATE').length
  const rows = read.deposits.map((d): DepositRowView => {
    const confirmations = t('deposits.confirmations', { count: d.confirmations, required: read.requiredConfirmations })
    const notes: string[] = []
    let title: string
    switch (d.classification) {
      case 'BOUND':
        title = funded ? t('deposits.row.funded') : t('deposits.row.detected')
        if (!funded) notes.push(confirmations)
        break
      case 'EXACT_CANDIDATE':
        title = t('deposits.row.detected')
        notes.push(confirmations)
        break
      case 'AMOUNT_MISMATCH':
        title = t('deposits.row.mismatch')
        notes.push(t('deposits.row.mismatchNote', { expected: sats(read.expectedSats) }))
        break
      case 'CLAIMED_BY_OTHER_ESCROW':
        title = t('deposits.row.otherEscrow')
        break
    }
    if (d.review?.state === 'IN_REVIEW') notes.push(t('deposits.review.inReview'))
    else if (d.returnable === 'RESOLUTION_ONLY') notes.push(t('deposits.return.resolutionOnly'))
    else if (d.returnable === 'KEY_CONTROL_PROOF_REQUIRED') notes.push(t('deposits.return.soon'))
    return { outpoint: `${d.txid}:${d.vout}`, title, amount: sats(d.sats), notes }
  })
  return {
    checkedAt,
    unavailable: null,
    empty: rows.length === 0 ? t('deposits.empty') : null,
    severalExact: exactCount > 1 ? t('deposits.severalExact') : null,
    rows,
  }
}

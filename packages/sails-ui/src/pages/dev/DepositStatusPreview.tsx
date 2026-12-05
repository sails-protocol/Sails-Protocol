/** Dev-only (see App.tsx): DepositStatusPanel (P-1) with example data only; the real read is not wired until the backend ships. */
import { useState } from 'react'
import { deriveDepositStatus, type EscrowDeposit, type EscrowDepositsRead } from '../../lib/depositStatus'
import { DepositStatusPanel } from '../../components/trade/DepositStatusPanel'
import type { EscrowStatus } from '../../types'

// Test-format placeholders, not real transactions.
const TX = (c: string) => c.repeat(64)
const dep = (over: Partial<EscrowDeposit>): EscrowDeposit => ({
  txid: TX('a'), vout: 0, sats: 1005000, confirmations: 1, classification: 'EXACT_CANDIDATE', returnable: 'NOT_APPLICABLE', review: null, ...over,
})
const read = (deposits: EscrowDeposit[], available = true): EscrowDepositsRead => ({
  source: { available, checkedAt: '2026-12-05T14:32:00Z' }, expectedSats: 1005000, requiredConfirmations: 2, deposits,
})

const CASES: { title: string; read: EscrowDepositsRead; status: EscrowStatus }[] = [
  { title: 'Explorador fora do ar', read: read([], false), status: 'CREATED' },
  { title: 'Nenhum depósito', read: read([]), status: 'CREATED' },
  { title: 'Candidato exato no mempool', read: read([dep({ confirmations: 0 })]), status: 'CREATED' },
  { title: 'Vários candidatos exatos', read: read([dep({}), dep({ txid: TX('b') })]), status: 'CREATED' },
  { title: 'Vinculado, escrow ainda CREATED', read: read([dep({ classification: 'BOUND' })]), status: 'CREATED' },
  { title: 'Vinculado, escrow FUNDS_LOCKED', read: read([dep({ classification: 'BOUND', confirmations: 3 })]), status: 'FUNDS_LOCKED' },
  { title: 'Vinculado, escrow em disputa (linha neutra)', read: read([dep({ classification: 'BOUND', confirmations: 9 })]), status: 'DISPUTED' },
  { title: 'Análise concluída (sem resultado)', read: read([dep({ classification: 'AMOUNT_MISMATCH', sats: 50000, returnable: 'KEY_CONTROL_PROOF_REQUIRED', review: { state: 'DECIDED' } })]), status: 'CREATED' },
  {
    title: 'Valor errado, outro trade e caminhos de devolução',
    read: read([
      dep({ classification: 'AMOUNT_MISMATCH', sats: 1000000, returnable: 'KEY_CONTROL_PROOF_REQUIRED' }),
      dep({ txid: TX('c'), classification: 'AMOUNT_MISMATCH', sats: 20000, returnable: 'RESOLUTION_ONLY' }),
      dep({ txid: TX('d'), classification: 'AMOUNT_MISMATCH', sats: 50000, returnable: 'KEY_CONTROL_PROOF_REQUIRED', review: { state: 'IN_REVIEW' } }),
      dep({ txid: TX('e'), classification: 'CLAIMED_BY_OTHER_ESCROW' }),
    ]),
    status: 'CREATED',
  },
]

export function DepositStatusPreview() {
  const [refreshed, setRefreshed] = useState(0)
  return (
    <div className="max-w-5xl mx-auto px-4 py-6">
      <div role="note" className="rounded-lg border border-brand-warning/25 bg-brand-warning/10 text-brand-warning text-sm px-4 py-3">
        Pré-visualização de desenvolvimento — dados de exemplo
      </div>
      <p className="mt-3 text-sm text-brand-text-secondary" aria-live="polite">Atualizações: {refreshed}</p>
      <div className="mt-4 grid gap-6 md:grid-cols-2">
        {CASES.map((c) => (
          <section key={c.title}>
            <h1 className="mb-2 text-xs font-mono text-brand-text-muted">{c.title}</h1>
            <DepositStatusPanel view={deriveDepositStatus(c.read, c.status)} onRefresh={() => setRefreshed((n) => n + 1)} />
          </section>
        ))}
      </div>
    </div>
  )
}

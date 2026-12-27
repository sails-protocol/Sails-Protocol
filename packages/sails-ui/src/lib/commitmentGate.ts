/**
 * Which card leads the trade while the payment agreement (commitment) is still to be signed. With the local key locked
 * the agreement cannot be read or signed, so the trade must NOT fall through to "Criar escrow" (the node refuses it
 * until the agreement is complete): it asks to unlock instead. Pure, so the rule is tested without a screen.
 */
export type CommitmentGate = 'none' | 'step' | 'locked'

export function commitmentGate(i: { pending: boolean; hasKey: boolean; hasCounterpartyKey: boolean }): CommitmentGate {
  if (!i.pending) return 'none'
  if (!i.hasKey) return 'locked'
  return i.hasCounterpartyKey ? 'step' : 'none'
}

/**
 * Why the node may refuse to prepare a spend or a deposit address, as a pure state. The UI never
 * computes a minimum or a fee limit: it reads the node's answer and shows the approved text. Not wired to a screen yet:
 * it plugs in where the node exposes these reasons (GEN2_FEE_TOO_HIGH_FOR_AMOUNT after the deposit; a floor and a 503 with
 * reason before it). Texts for the floor and for an unavailable estimate are written when the fields exist.
 */
export type SpendRefusal =
  | { kind: 'below-minimum'; minSats: bigint }
  | { kind: 'fee-estimate-unavailable' }
  | { kind: 'fee-too-high'; nothingSent?: boolean }

/** Message keys to show for a refusal; only texts that are approved today. `noneSent` only when the node says nothing was sent. */
export function refusalKeys(r: SpendRefusal): string[] {
  if (r.kind === 'fee-too-high') return ['escrow.gen2.fee.tooHigh', ...(r.nothingSent === true ? ['escrow.gen2.fee.noneSent'] : [])]
  return [] // below-minimum / fee-estimate-unavailable: no approved text yet, the screen shows nothing invented
}

/** Node fields: read as the node sends them, never recomputed. */
export interface SpendFeeField { state: string; nothingSent?: boolean }
export interface DepositRefusalField { code: string }

/** From steps.spendFee / steps.depositRefusal. `nothingSent` counts only as the literal true the node confirmed. */
export function refusalFromNode(spendFee: SpendFeeField | null | undefined, depositRefusal: DepositRefusalField | null | undefined): SpendRefusal | null {
  const code = depositRefusal?.code ?? (spendFee && spendFee.state !== 'ok' ? spendFee.state : null)
  if (code === 'GEN2_FEE_TOO_HIGH_FOR_AMOUNT') return { kind: 'fee-too-high', nothingSent: spendFee?.nothingSent === true }
  if (code === 'GEN2_FEE_ESTIMATE_UNAVAILABLE' || code === 'GEN2_FEE_ESTIMATE_STALE') return { kind: 'fee-estimate-unavailable' }
  return null
}

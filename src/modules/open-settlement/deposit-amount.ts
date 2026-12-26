/**
 * A Bitcoin deposit of another amount than the escrow requires, on either rail. It never funds the escrow. Once the trade
 * is cancelled, the seller can have one such output recorded at its real value, and it can then only be refunded.
 */
import { Prisma } from '@prisma/client'
import { AppError } from '../../common/errors'
import { computeRequiredFundingAmount } from './fee-reserve-math'

type SeenOutput = { txid: string; vout: number; value: number }
const listed = (outputs: readonly SeenOutput[]) => outputs.map((u) => ({ txid: u.txid, vout: u.vout, sats: u.value }))

export const amountMismatch = (address: string, expectedSats: number, outputs: readonly SeenOutput[]) =>
  new AppError(
    `The deposit at ${address} does not match the expected ${expectedSats} sats (${outputs.map((u) => `${u.txid}:${u.vout} = ${u.value} sats`).join(', ')}). ` +
    'It does not fund this escrow. To get it back: cancel the trade, then the seller records this output (txid:vout) and refunds it.',
    409, 'FUNDING_AMOUNT_MISMATCH', { address, expectedSats, outpoints: listed(outputs) })

/**
 * The output the seller of a cancelled trade pointed at, to be recorded for its refund. `pointed` is what is left of
 * `all` after the caller's own checks (that output, confirmed, not another escrow's). Refused while an output of the
 * exact amount is at the address, unconfirmed included: that one is the deposit to record.
 */
export function refundOnlyOutput<U extends SeenOutput>(address: string, expectedSats: number, all: readonly U[], pointed: readonly U[]): U {
  const exact = all.filter((u) => u.value === expectedSats)
  if (exact.length > 0) {
    throw new AppError(`A deposit of the exact amount is at ${address}: that is the one to record, not one of another amount.`, 409, 'FUNDING_EXACT_DEPOSIT_PRESENT',
      { address, expectedSats, outpoints: listed(exact) })
  }
  if (pointed.length === 0) {
    throw new AppError(`That output is not a confirmed deposit at ${address} available to this escrow: nothing recorded.`, 409, 'FUNDING_OUTPUT_NOT_FOUND', { address })
  }
  return pointed[0]
}

/** True when the recorded deposit is not the exact amount required: a release or a split would pay the buyer from money nobody agreed on. */
export function depositIsRefundOnly(escrow: {
  lockedAmount: Prisma.Decimal | string; fundedAmount?: Prisma.Decimal | string | null
  feePolicyVersionId?: string | null; snapshotProtocolFeeRate?: Prisma.Decimal | string | null; snapshotFeeCollectionWaivedPreFunding?: boolean | null
}): boolean {
  if (escrow.fundedAmount === null || escrow.fundedAmount === undefined) return false
  const rate = escrow.feePolicyVersionId && !escrow.snapshotFeeCollectionWaivedPreFunding ? escrow.snapshotProtocolFeeRate : null
  const required = rate == null ? escrow.lockedAmount : computeRequiredFundingAmount(escrow.lockedAmount, rate)
  return !new Prisma.Decimal(escrow.fundedAmount).equals(required)
}

export const refundOnlyRefusal = (what: string) =>
  new AppError(`${what}: its deposit is not the agreed amount, so it can only be refunded to the seller, never released or split.`, 409, 'DEPOSIT_REFUND_ONLY')

/**
 * What the screen tells each party about checking a payment, by the trade's payment method.
 * The texts that name the bank (app, statement, "an account in your name") appear ONLY for bank methods; every method gets the
 * general check. "Bank" is the existing catalog's own category: `PAYMENT_METHOD_CATEGORY[method] === 'BANK'` (lib/paymentMethodMeta.ts).
 * A method that is missing or not in the catalog is NOT bank: it gets the general text only, never a bank claim.
 * No text here says Sails verifies the payment, the payer's identity or the account's owner.
 */
import type { PaymentMethod } from '../types'
import type { MessageKey } from '../i18n'
import { PAYMENT_METHOD_CATEGORY } from './paymentMethodMeta'

export const isBankMethod = (method: string | null | undefined): boolean =>
  !!method && Object.prototype.hasOwnProperty.call(PAYMENT_METHOD_CATEGORY, method) && PAYMENT_METHOD_CATEGORY[method as PaymentMethod] === 'BANK'

/**
 * The seller's check before releasing. `panel`: the Gen-2 escrow panel (BTC) also says Sails does not undo the release.
 * `canDispute`: the dispute line only where the dispute is offered to this role in this state (never decided here).
 */
export function releaseCheckKeys(method: string | null | undefined, { panel = false, canDispute = false }: { panel?: boolean; canDispute?: boolean } = {}): MessageKey[] {
  const keys: MessageKey[] = ['trade.release.check.body']
  if (isBankMethod(method)) keys.push('trade.release.check.bank')
  if (panel) keys.push('trade.release.check.noUndo')
  if (canDispute) keys.push('trade.release.check.dispute')
  return keys
}

/** The buyer's note next to the "mark payment as sent" button. */
export const markPaidNoteKey = (method: string | null | undefined): MessageKey => (isBankMethod(method) ? 'trade.markPaid.beforePayBank' : 'trade.markPaid.beforePay')

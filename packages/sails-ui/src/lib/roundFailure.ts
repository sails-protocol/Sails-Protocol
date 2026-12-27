/**
 * Back from the signer: what the screen says when the node refuses the answer. The node's code decides (never its English text);
 * only a refusal with no known code gets the generic line. Copy and its five languages live in errors.ts / the escrow area.
 */
import { t } from '../i18n'
import { errorMessage } from './errors'

// Refusals that end this answer for good: the escrow moved on (the payment was marked, or the refund closed), so sending it again changes nothing.
const FINAL_CODES = new Set(['GEN2_REFUND_SIGNED_BY_BUYER', 'GEN2_REFUND_SIGNATURE_NOT_RECORDED', 'GEN2_SPEND_ALREADY_SENT'])
const KNOWN_CODES = new Set([...FINAL_CODES, 'GEN2_PAYOUT_ADDRESSES_REQUIRED', 'GEN2_SPEND_RECORDED', 'GEN2_PAYMENT_WINDOW_OPEN'])
const codeOf = (err: unknown): unknown => (err as { code?: unknown } | null)?.code

export const isKnownRoundRefusal = (err: unknown): boolean => typeof codeOf(err) === 'string' && KNOWN_CODES.has(codeOf(err) as string)
export const isFinalRoundRefusal = (err: unknown): boolean => typeof codeOf(err) === 'string' && FINAL_CODES.has(codeOf(err) as string)
// No answer from the node, or a failure of its own: it may have recorded the answer before the reply was lost, so nothing is said about what changed.
// The answer stays in this tab and is sent again when the page loads; the node takes a repeated one.
const isUnconfirmed = (err: unknown): boolean => codeOf(err) === 'TRANSPORT_ERROR' || Number((err as { statusCode?: unknown } | null)?.statusCode) >= 500

/** `someAccepted`: another answer sent with it was accepted, so "nothing was changed" would be false. `spendSeen`: the last steps read had spend.seen true (it picks the "sent" text for GEN2_SPEND_RECORDED; never "sent" otherwise). */
export const roundFailureText = (err: unknown, spendSeen = false, someAccepted = false): string => isKnownRoundRefusal(err) ? errorMessage(err, t('escrow.gen2.sendFailed'), spendSeen) : t(isUnconfirmed(err) || someAccepted ? 'escrow.gen2.sendUnconfirmed' : 'escrow.gen2.sendFailed')

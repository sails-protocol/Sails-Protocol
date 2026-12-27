/**
 * Small, dependency-free error classes shared across the UI's auth/escrow
 * key flows.
 *
 * PRE-M3-REALITY-GATE-1-R1 (2026-09-13) — `WrongPassphraseError` used to
 * live inline in `context/AuthContext.tsx`, which is fine for every real
 * caller (Login.tsx, Trade.tsx, useEscrowKey.ts all already import it from
 * there and keep doing so — see the re-export at the bottom of
 * AuthContext.tsx) but is the wrong home for a plain `instanceof` check
 * that a *pure, dependency-free* classification function needs to import:
 * AuthContext.tsx also imports `lib/sailsClient.ts` (which reads
 * `import.meta.env` — real Vite syntax ts-jest/CommonJS cannot transform)
 * and `lib/keyEncryption.ts` (real `localStorage`/WebCrypto calls at
 * module scope), so importing AuthContext.tsx from a Jest test — even
 * just to reach one class — would drag in code this repo's own
 * `packages/sails-ui` "no test runner configured" gap (TD#62/#63) exists
 * precisely to avoid pulling into a plain Node test. Moving the class
 * itself to this leaf module (no imports at all) lets
 * `escrowErrorClassification.ts` import it directly, with zero risk of
 * dragging React/DOM/Vite-only syntax into the test process. Nothing
 * about the class's behavior or its public import path from
 * `context/AuthContext` changed — see that file's own re-export.
 *
 * 2026-11-21 (UX-028): now imports `i18n` for its copy. That module is plain data plus
 * `lib/locale.ts` (no Vite-only syntax), so the Jest-safety reasoning above still holds.
 */
import { t, type MessageKey } from '../i18n'

export class WrongPassphraseError extends Error {
  constructor(message = t('auth.errors.wrongPassphrase')) {
    super(message)
    this.name = 'WrongPassphraseError'
  }
}

// SDK 409 codes from trade admission (PR #651), matched by `code` string so
// this leaf module stays import-free (SailsError carries `code`).
const SDK_ERROR_MESSAGES: Record<string, MessageKey> = {
  INTENT_BOUND: 'shell.errors.intentBound',
  AMBIGUOUS_INTENT: 'shell.errors.ambiguousIntent',
  IDEMPOTENCY_OUTCOME_UNKNOWN: 'shell.errors.idempotencyUnknown',
  // 403 from settlement.create when ESCROW_CREATE_SELLER_ONLY is enforced (CTO D7): the buyer sees the same waiting line as the trade card (EPM 2026-11-27).
  ESCROW_CREATE_SELLER_ONLY: 'escrow.action.waitCreate.title',
  // Network failure or a non-JSON (proxy 502) reply: never print the endpoint or the raw transport text.
  TRANSPORT_ERROR: 'shell.errors.nodeUnreachable',
  // 401 from the login challenge/verify: the node's English reason is not user copy.
  AUTH_ERROR: 'shell.errors.authRejected',
}

// Node refusals about the minimum amount (409) and about the network fee reading it needs (503/409): the node's English text is not user copy.
const FEE_READING_CODES = new Set(['GEN2_FEE_ESTIMATE_UNAVAILABLE', 'GEN2_FEE_ESTIMATE_STALE', 'GEN2_FEE_RATE_ABOVE_CAP'])

/** User-facing message for a caught error: known SDK codes first, then the error's own message, then `fallback`. */
export function errorMessage(err: unknown, fallback: string, spendSeen = false): string {
  const code = (err as { code?: unknown } | null)?.code
  if ((err as { statusCode?: unknown } | null)?.statusCode === 429) return t('shell.errors.tooManyRequests')
  if (code === 'OFFER_BELOW_MINIMUM' || code === 'GEN2_FEE_TOO_HIGH_FOR_AMOUNT') {
    const d = (err as { details?: unknown }).details
    const min = Array.isArray(d) ? (d[0] as { minAmount?: unknown } | undefined)?.minAmount : undefined
    return typeof min === 'string' && min !== '' ? t('publish.error.belowMinimum', { min }) : t('publish.error.belowMinimumUnknown')
  }
  // Safety net behind the screen's own gate: the node refuses to mark the payment until both destinations are authorized.
  if (code === 'GEN2_PAYOUT_ADDRESSES_REQUIRED') return t('escrow.error.payoutAddressesRequired')
  // The spend is already stored (marking refused) or already seen on the network (a dispute refused). Only a sighting by the node says "sent";
  // otherwise the screen says it is being sent. Neither text tells anyone to pay again or resend.
  if (code === 'GEN2_SPEND_ALREADY_SENT' || (code === 'GEN2_SPEND_RECORDED' && spendSeen)) return t('escrow.error.spendAlreadySent')
  if (code === 'GEN2_SPEND_RECORDED') return t('escrow.gen2.spend.recorded')
  // Refund x payment race (node rule): a buyer who signed the refund cannot mark the payment; a refund signature after the payment
  // was marked (or after the refund closed) is not recorded. The screen keeps its state; it only says what happened and what to do.
  if (code === 'GEN2_REFUND_SIGNED_BY_BUYER') return t('escrow.error.refundSignedByBuyer')
  // By code only. The node answers 409 GEN2_REFUND_SIGNATURE_NOT_RECORDED, both on the refund request and on the signature;
  // the screen shows escrow.error.refundNotRecorded.
  if (code === 'GEN2_REFUND_SIGNATURE_NOT_RECORDED') return t('escrow.error.refundNotRecorded')
  // The buyer can still pay, so the seller's refund signature waits: the request itself stands and the buyer sees it.
  if (code === 'GEN2_PAYMENT_WINDOW_OPEN') return t('escrow.error.paymentWindowOpen')
  if (typeof code === 'string' && FEE_READING_CODES.has(code)) return t('publish.error.feeUnavailable')
  if (typeof code === 'string' && SDK_ERROR_MESSAGES[code]) return t(SDK_ERROR_MESSAGES[code])
  // The node refuses settlement.create with ESCROW_ERROR and only names this reason in the message text.
  if (err instanceof Error && err.message.includes('E25_COMMITMENT_MISSING')) return t('trade.actionError.noCommitments')
  // A refusal that came from the node with a code we have no copy for: its message is the node's English text, not user copy.
  // The code stays available for a detail line (errorDetail); plain local errors keep their own message.
  if (err instanceof Error && typeof code === 'string' && code !== '') return t('shell.errors.generic')
  return err instanceof Error && err.message ? err.message : fallback
}

/** The technical code of a node refusal, for a detail line or tooltip only (never the main message). */
export function errorDetail(err: unknown): string | null {
  const code = (err as { code?: unknown } | null)?.code
  return typeof code === 'string' && code !== '' ? code : null
}

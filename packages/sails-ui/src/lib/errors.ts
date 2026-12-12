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
}

/** User-facing message for a caught error: known SDK codes first, then the error's own message, then `fallback`. */
export function errorMessage(err: unknown, fallback: string): string {
  const code = (err as { code?: unknown } | null)?.code
  if (typeof code === 'string' && SDK_ERROR_MESSAGES[code]) return t(SDK_ERROR_MESSAGES[code])
  // The node refuses settlement.create with ESCROW_ERROR and only names this reason in the message text.
  if (err instanceof Error && err.message.includes('E25_COMMITMENT_MISSING')) return t('trade.actionError.noCommitments')
  return err instanceof Error && err.message ? err.message : fallback
}

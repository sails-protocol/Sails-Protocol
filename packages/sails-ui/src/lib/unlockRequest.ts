/**
 * "Desbloquear neste dispositivo" opens the local-key step IN PLACE (a dialog over the screen the person is on) when a key is
 * stored on this device; with no stored key it goes to the full login (the screen state is then not kept). Never the
 * generic "Conectar wallet" route when a key exists: the screen keeps its state (a half-filled form, the current step) and the person resumes at
 * the same point. Callers only ask; the host (components/auth/UnlockHost) decides. Pure decision, so it is tested.
 */
export const UNLOCK_EVENT = 'sails:unlock-request'

export const requestUnlock = (): void => { window.dispatchEvent(new Event(UNLOCK_EVENT)) }

/** open: show the key step here. ignore: already unlocked. login: no key stored on this device, so the person must create/restore one (full login). */
export type UnlockAction = 'open' | 'ignore' | 'login'

export function unlockAction(i: { hasKey: boolean; hasStoredKey: boolean }): UnlockAction {
  if (i.hasKey) return 'ignore'
  return i.hasStoredKey ? 'open' : 'login'
}

/**
 * After the passphrase unlocked the key: is it the participant the restored session belongs to? 'different' only when both
 * public keys are known and unequal (the key stored on this device is someone else's): the screen must not keep the previous
 * person's state. Unknown (no restored session, or no participant yet) never blocks.
 */
export function unlockIdentity(restoredKey: string | null | undefined, afterKey: string | null | undefined): 'same' | 'different' | 'unknown' {
  if (!restoredKey || !afterKey) return 'unknown'
  return restoredKey === afterKey ? 'same' : 'different'
}

/**
 * The person asked to unlock for a pending action ("send the signature"): once the key is there, run that action ONCE.
 * Never while the same action is already running, and never without the ask (a key that appears for another reason does not send anything).
 */
export const resumeAfterUnlock = (i: { asked: boolean; hasKey: boolean; busy: boolean; actionPending: boolean }): boolean => i.asked && i.hasKey && !i.busy && i.actionPending

/** Where focus goes once the unlock dialog closes on a successful unlock: the control that opened it is gone by then. The unlocked content first, else the page title, else the page. */
export function unlockFocusTarget<T extends { focus: () => void }>(query: (selector: string) => T | null): T | null {
  return query('#payment-instructions') ?? query('main h1') ?? query('main')
}

/**
 * "Primeira vez aqui?" in the Market: shown while nobody is signed in, until the person dismisses it for good. The
 * dismissal lives in this browser only (guarded localStorage: with storage blocked the line just comes back).
 */
export const FIRST_VISIT_KEY = 'sails_ui_first_visit_dismissed'

export function firstVisitDismissed(): boolean {
  try { return localStorage.getItem(FIRST_VISIT_KEY) !== null } catch { return false }
}

export function dismissFirstVisit(): void {
  try { localStorage.setItem(FIRST_VISIT_KEY, '1') } catch { /* storage blocked: the line returns next time */ }
}

/** The help answer is one sentence per step; the same text serves both places, so they never disagree. */
export function stepsOf(answer: string): string[] {
  // No lookbehind: an older browser cannot parse it, and the whole Market file would fail to open.
  return (answer.match(/.+?\.(?=\s|$)/g) ?? [answer]).map((step) => step.trim())
}

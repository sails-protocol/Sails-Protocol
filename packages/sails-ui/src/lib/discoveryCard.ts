import { useSyncExternalStore } from 'react'

/**
 * "Descoberta na hora certa" (DECISIONS.md "Modelo mundo aberto"): the small markets card in the Market shows until it
 * is dismissed, then stays hidden for DISCOVERY_SNOOZE_DAYS. The dismissal lives in this browser only (guarded
 * localStorage: a blocked or private-mode storage just shows the card again on the next load, never breaks the page).
 * The Market has one copy of the card for phones and one for wider screens: both read the same dismissal.
 */
export const DISCOVERY_KEY = 'sails_ui_markets_card_dismissed_at'
export const DISCOVERY_SNOOZE_DAYS = 30
const DAY_MS = 86_400_000

/** Pure rule: show when never dismissed, when the stored value is unreadable, or after the snooze. */
export function shouldShowDiscovery(now: number, dismissedAt: string | null): boolean {
  if (!dismissedAt) return true
  const at = Date.parse(dismissedAt)
  return Number.isNaN(at) || now - at >= DISCOVERY_SNOOZE_DAYS * DAY_MS
}

let dismissedThisLoad: string | null = null
const listeners = new Set<() => void>()

export function readDiscoveryDismissedAt(): string | null {
  if (dismissedThisLoad) return dismissedThisLoad
  try { return localStorage.getItem(DISCOVERY_KEY) } catch { return null }
}

export function dismissDiscovery(now: number): void {
  dismissedThisLoad = new Date(now).toISOString()
  try { localStorage.setItem(DISCOVERY_KEY, dismissedThisLoad) } catch { /* storage blocked: the card returns on the next load */ }
  listeners.forEach((l) => l())
}

export const discoveryVisible = (): boolean => shouldShowDiscovery(Date.now(), readDiscoveryDismissedAt())

export function onDiscoveryChange(listener: () => void): () => void {
  listeners.add(listener)
  return () => { listeners.delete(listener) }
}

export const useDiscoveryVisible = (): boolean => useSyncExternalStore(onDiscoveryChange, discoveryVisible)

/**
 * The Console session token, in memory only: closing or reloading the tab ends it, and signing in again is one passkey
 * touch. Never written to storage, the URL, the console or analytics.
 */
import { useSyncExternalStore } from 'react'
import { ConsoleApi, type ActiveGrant, type Session } from './consoleApi'

interface State { token: string | null; active: ActiveGrant | null }
let state: State = { token: null, active: null }
const listeners = new Set<() => void>()
const set = (next: State) => { state = next; listeners.forEach((l) => l()) }

export const consoleApi = new ConsoleApi(import.meta.env.VITE_API_BASE_URL ?? 'http://localhost:3000', () => state.token)

export function startSession(session: Session, active: ActiveGrant): void { set({ token: session.token, active }) }
export function replaceToken(session: Session, active: ActiveGrant): void { set({ token: session.token, active }) }
export function clearSession(): void { set({ token: null, active: null }) }

export function useConsoleSession(): State {
  return useSyncExternalStore((l) => { listeners.add(l); return () => { listeners.delete(l) } }, () => state)
}

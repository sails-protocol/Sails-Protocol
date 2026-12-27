/**
 * Pure logic of a sent chat message waiting for its echo. The protocol has no client message id, so an echo is matched by its own
 * TEXT among the messages from me: a message that arrives never confirms another one that did not, and the other party's never confirm mine.
 */
export interface Pending { key: number; content: string; state: 'sending' | 'unconfirmed' }
export const ECHO_WAIT_MS = 8000

type Shown = { id: string; senderId: string | null; content: string }
/** The ids of my messages already on screen: only one that was not there before is an echo. */
export const mineIds = (messages: readonly Shown[], userId?: string): Set<string> => new Set(messages.filter((m) => m.senderId === userId).map((m) => m.id))

export const addPending = (list: Pending[], content: string, key: number): Pending[] => [...list.filter((x) => x.key !== key), { key, content, state: 'sending' }]

/** Each new message from me confirms the oldest pending one with the same text, and no other. First read (null) only records what is there. */
export function onMine(list: Pending[], previous: ReadonlySet<string> | null, messages: readonly Shown[], userId?: string): Pending[] {
  if (previous === null) return list
  return messages.filter((m) => m.senderId === userId && !previous.has(m.id)).reduce((left, m) => {
    const at = left.findIndex((x) => x.content === m.content)
    return at < 0 ? left : left.filter((_, i) => i !== at)
  }, list)
}

/** 8 s without an echo: still-sending becomes unconfirmed (an already delivered or unconfirmed one is left alone). */
export const onEchoTimeout = (list: Pending[], key: number): Pending[] => list.map((x) => (x.key === key && x.state === 'sending' ? { ...x, state: 'unconfirmed' as const } : x))

/** The connection dropped: everything still waiting is unconfirmed, never silently lost. */
export const onConnection = (list: Pending[], connection: 'connecting' | 'open' | 'failed'): Pending[] => (connection === 'failed' ? list.map((x) => ({ ...x, state: 'unconfirmed' as const })) : list)

export const canResend = (connection: 'connecting' | 'open' | 'failed'): boolean => connection === 'open'

/** Runs one action of the trade screen and keeps its failure tied to the trade it was started on. Pure: no React. */
export interface ActionError { tradeId: string | undefined; message: string }

export async function runTradeAction({ tradeId, currentTradeId, action, setError, notify, messageFor }: {
  tradeId: string | undefined
  /** Read when the action settles: the screen may be showing another trade by then. */
  currentTradeId: () => string | undefined
  action: () => Promise<void>
  setError: (e: ActionError | null) => void
  notify: (message: string) => void
  messageFor: (err: unknown) => string
}): Promise<void> {
  setError(null)
  try {
    await action()
  } catch (err) {
    // A late failure of the trade left behind is dropped: reopening it reads the real state from the node.
    if (currentTradeId() !== tradeId) return
    const message = messageFor(err)
    setError({ tradeId, message })
    notify(message)
  }
}

/** Also hides it during the render between the trade changing and the state being cleared. */
export const errorFor = (e: ActionError | null, tradeId: string | undefined): string | null => (e && e.tradeId === tradeId ? e.message : null)

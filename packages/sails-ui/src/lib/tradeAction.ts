/** The trade screen's actions and messages, silent once that screen is gone. Pure: no React. */
export async function runTradeAction({ stillShown, action, setError, notify, messageFor }: {
  /** Read when the action settles: the screen may have moved to another trade by then. */
  stillShown: () => boolean
  action: () => Promise<void>
  setError: (message: string | null) => void
  notify: (message: string) => void
  messageFor: (err: unknown) => string
}): Promise<void> {
  setError(null)
  try {
    await action()
  } catch (err) {
    // A late failure of the trade left behind is dropped: reopening it reads the real state from the node.
    if (!stillShown()) return
    const message = messageFor(err)
    setError(message)
    notify(message)
  }
}

type ToastFn = (...args: any[]) => unknown
export interface Toaster extends ToastFn { success: ToastFn; error: ToastFn; info: ToastFn }

/** The same toaster, saying nothing once `stillShown` is false. */
export function toastWhile(stillShown: () => boolean, toast: Toaster): Toaster {
  const guard = (fn: ToastFn): ToastFn => (...args) => (stillShown() ? fn(...args) : undefined)
  return Object.assign(guard(toast), { success: guard(toast.success), error: guard(toast.error), info: guard(toast.info) })
}

import { errorFor, runTradeAction, type ActionError } from '../src/lib/tradeAction'

function screen(startOn: string) {
  const s = { current: startOn, error: null as ActionError | null, toasts: [] as string[] }
  const run = (action: () => Promise<void>) => runTradeAction({
    tradeId: s.current,
    currentTradeId: () => s.current,
    action,
    setError: (e) => { s.error = e },
    notify: (m) => s.toasts.push(m),
    messageFor: (err) => (err as Error).message,
  })
  return { s, run, shown: () => errorFor(s.error, s.current) }
}

/** An action that settles only when the test says so, to switch trades while it is in flight. */
function pending() {
  let fail!: (e: Error) => void
  const promise = new Promise<void>((_, reject) => { fail = reject })
  return { action: () => promise, fail: (m: string) => fail(new Error(m)) }
}

describe('runTradeAction', () => {
  it("shows the failure on the trade it was started on", async () => {
    const { s, run, shown } = screen('A')
    await run(async () => { throw new Error('refused') })
    expect(shown()).toBe('refused')
    expect(s.toasts).toEqual(['refused'])
  })

  it("never shows a late failure on another trade, not even as a toast", async () => {
    const { s, run, shown } = screen('A')
    const p = pending()
    const done = run(p.action)
    s.current = 'B'
    p.fail('refused on A')
    await done
    expect(shown()).toBeNull()
    expect(s.error).toBeNull()
    expect(s.toasts).toEqual([])
  })

  it("a late failure of A does not replace the error already on B", async () => {
    const { s, run, shown } = screen('A')
    const late = pending()
    const done = run(late.action)
    s.current = 'B'
    await run(async () => { throw new Error('refused on B') })
    late.fail('refused on A')
    await done
    expect(shown()).toBe('refused on B')
  })

  it("hides an old error as soon as the trade changes", async () => {
    const { s, run, shown } = screen('A')
    await run(async () => { throw new Error('refused') })
    s.current = 'B'
    expect(shown()).toBeNull()
  })

  it("clears the error when the retry starts and keeps it cleared when it works", async () => {
    const { s, run, shown } = screen('A')
    await run(async () => { throw new Error('refused') })
    const p = pending()
    const retry = run(p.action)
    expect(shown()).toBeNull()
    p.fail('refused again')
    await retry
    expect(shown()).toBe('refused again')
    await run(async () => {})
    expect(s.error).toBeNull()
  })
})

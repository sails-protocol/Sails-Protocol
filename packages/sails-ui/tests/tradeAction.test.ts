import { runTradeAction, toastWhile, type Toaster } from '../src/lib/tradeAction'

function screen() {
  const said: string[] = []
  const s = { shown: true, error: null as string | null, said }
  const say = (m: string) => { said.push(m) }
  const toast = toastWhile(() => s.shown, Object.assign(say, { success: say, error: say, info: say }) as Toaster)
  const run = (action: () => Promise<void>) => runTradeAction({
    stillShown: () => s.shown,
    action,
    setError: (m) => { s.error = m },
    notify: (m) => toast.error(m),
    messageFor: (err) => (err as Error).message,
  })
  return { s, toast, run }
}

/** An action that settles only when the test says so, to leave the trade while it is in flight. */
function pending() {
  let ok!: () => void
  let fail!: (e: Error) => void
  const promise = new Promise<void>((resolve, reject) => { ok = resolve; fail = reject })
  return { promise, ok: () => ok(), fail: (m: string) => fail(new Error(m)) }
}

describe('the trade screen actions', () => {
  it("shows a failure on the screen that started it", async () => {
    const { s, run } = screen()
    await run(async () => { throw new Error('refused') })
    expect(s.error).toBe('refused')
    expect(s.said).toEqual(['refused'])
  })

  it("says nothing about a failure that arrives after leaving the trade", async () => {
    const { s, run } = screen()
    const p = pending()
    const done = run(() => p.promise)
    s.shown = false
    p.fail('refused')
    await done
    expect(s.error).toBeNull()
    expect(s.said).toEqual([])
  })

  it("says nothing about a success that arrives after leaving the trade", async () => {
    const { s, toast, run } = screen()
    const p = pending()
    const done = run(async () => { await p.promise; toast.success('escrow created'); toast.info('locked'); toast('contested') })
    s.shown = false
    p.ok()
    await done
    expect(s.said).toEqual([])
  })

  it("clears the error when the retry starts", async () => {
    const { s, run } = screen()
    await run(async () => { throw new Error('refused') })
    const p = pending()
    const retry = run(() => p.promise)
    expect(s.error).toBeNull()
    p.ok()
    await retry
    expect(s.error).toBeNull()
  })
})

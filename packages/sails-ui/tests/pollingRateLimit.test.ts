import { readFileSync } from 'fs'
import { join } from 'path'
import { isTerminalStatus } from '../src/lib/gen2Steps'
import { isRateLimited, rateLimitWaitMs, RATE_LIMIT_FALLBACK_MS, startPolling, type PollEnv } from '../src/lib/polling'

// The panel's own interval, read from its source (a .tsx file is not imported by these tests).
const REFRESH_MS = Number(/export const REFRESH_MS = ([0-9_]+)/.exec(readFileSync(join(__dirname, '../src/components/trade/Gen2EscrowPanel.tsx'), 'utf8'))![1].replace(/_/g, ''))

// A fake clock and a fake tab: no timers of the machine, no browser.
function fakeEnv() {
  let t = 0
  const timers: Array<{ id: number; every: number; next: number; fn: () => void; live: boolean }> = []
  const wake: Array<() => void> = []
  const env: PollEnv & { hiddenNow: boolean } = {
    hiddenNow: false,
    setInterval: (fn, every) => { const x = { id: timers.length, every, next: every, fn, live: true }; timers.push(x); return x.id },
    clearInterval: (id) => { timers[id as number].live = false },
    now: () => t,
    hidden() { return this.hiddenNow },
    onWake: (fn) => { wake.push(fn); return () => { wake.splice(wake.indexOf(fn), 1) } },
  }
  const advance = async (ms: number) => {
    const end = t + ms
    for (;;) {
      const due = timers.filter((x) => x.live && x.next <= end).sort((a, b) => a.next - b.next)[0]
      if (!due) break
      t = due.next; due.next += due.every; due.fn()
      await Promise.resolve(); await Promise.resolve(); await Promise.resolve()
    }
    t = end
  }
  return { env, advance, focus: () => wake.slice().forEach((f) => f()) }
}
const rateLimit = (retryAfterMs?: number) => Object.assign(new Error('429'), { name: 'SailsRateLimitError', statusCode: 429, ...(retryAfterMs === undefined ? {} : { retryAfterMs }) })

describe("panel reads: within the node's 100 requests per minute", () => {
  it("polls every 10 s: at most 6 reads in 60 s, plus one per focus", async () => {
    expect(REFRESH_MS).toBe(10_000)
    const { env, advance, focus } = fakeEnv()
    const read = jest.fn(async () => {})
    const stop = startPolling(read, { intervalMs: REFRESH_MS, env })
    await advance(60_000)
    expect(read).toHaveBeenCalledTimes(6)
    focus()
    await Promise.resolve()
    expect(read).toHaveBeenCalledTimes(7)
    stop()
    await advance(60_000)
    expect(read).toHaveBeenCalledTimes(7)
  })
  it("reads nothing while the tab is hidden, and one when it comes back", async () => {
    const { env, advance, focus } = fakeEnv()
    const read = jest.fn(async () => {})
    startPolling(read, { intervalMs: REFRESH_MS, env })
    env.hiddenNow = true
    await advance(60_000)
    expect(read).toHaveBeenCalledTimes(0)
    env.hiddenNow = false
    focus()
    expect(read).toHaveBeenCalledTimes(1)
  })
  it("one read at a time: a slow read does not pile up reads behind it", async () => {
    const { env, advance } = fakeEnv()
    let release = () => {}
    const read = jest.fn(() => new Promise<void>((res) => { release = res }))
    startPolling(read, { intervalMs: REFRESH_MS, env })
    await advance(60_000)
    expect(read).toHaveBeenCalledTimes(1)
    release(); await Promise.resolve(); await Promise.resolve()
    await advance(10_000)
    expect(read).toHaveBeenCalledTimes(2)
  })
  it("after a 429 nothing is asked until the time the node gave (even on focus), then it resumes", async () => {
    const { env, advance, focus } = fakeEnv()
    const read = jest.fn().mockRejectedValueOnce(rateLimit(40_000)).mockResolvedValue(undefined)
    startPolling(read, { intervalMs: REFRESH_MS, env })
    await advance(10_000)               // t = 10 s: first read, answered 429 with Retry-After 40 s (quiet until 50 s)
    expect(read).toHaveBeenCalledTimes(1)
    await advance(30_000)               // t = 40 s: the ticks at 20, 30 and 40 s read nothing
    focus()
    expect(read).toHaveBeenCalledTimes(1)
    await advance(10_000)               // t = 50 s: the wait is over
    expect(read).toHaveBeenCalledTimes(2)
  })
  it("a 429 without a wait time stays quiet for the fallback", async () => {
    expect(rateLimitWaitMs(rateLimit())).toBe(RATE_LIMIT_FALLBACK_MS)
    expect(rateLimitWaitMs(rateLimit(0))).toBe(RATE_LIMIT_FALLBACK_MS)
    expect(rateLimitWaitMs(rateLimit(7_000))).toBe(7_000)
    const { env, advance } = fakeEnv()
    const read = jest.fn().mockRejectedValueOnce(rateLimit()).mockResolvedValue(undefined)
    startPolling(read, { intervalMs: REFRESH_MS, env })
    await advance(10_000)               // t = 10 s: 429 without a wait time (quiet until 40 s)
    await advance(20_000)               // t = 30 s, still inside the 30 s fallback
    expect(read).toHaveBeenCalledTimes(1)
    await advance(20_000)               // t = 50 s: reads at 40 and 50 s
    expect(read).toHaveBeenCalledTimes(3)
  })
  it("another kind of failure does not silence the reads", async () => {
    expect(isRateLimited(new Error('boom'))).toBe(false)
    expect(isRateLimited(rateLimit())).toBe(true)
    const { env, advance } = fakeEnv()
    const read = jest.fn().mockRejectedValue(new Error('network'))
    startPolling(read, { intervalMs: REFRESH_MS, env })
    await advance(60_000)
    expect(read).toHaveBeenCalledTimes(6)
  })
  it("reads stop once the escrow is closed (enabled turns false) and resume if it is not", async () => {
    const { env, advance, focus } = fakeEnv()
    const read = jest.fn(async () => {})
    let closed = false
    startPolling(read, { intervalMs: REFRESH_MS, enabled: () => !closed, env })
    await advance(30_000)
    expect(read).toHaveBeenCalledTimes(3)
    closed = true
    await advance(120_000)
    focus()
    expect(read).toHaveBeenCalledTimes(3)
  })
  it("the panel marks the escrow closed from the node's own terminal status, every render", () => {
    const panel = readFileSync(join(__dirname, '../src/components/trade/Gen2EscrowPanel.tsx'), 'utf8')
    expect(panel).toContain('closedRef.current = isTerminalStatus(steps?.status)')
    expect(panel).toContain('const closedRef = useRef(false)')
    expect(panel).toContain('one read every 10 s')
    for (const st of ['COMPLETED', 'REFUNDED', 'SPLIT']) expect(isTerminalStatus(st)).toBe(true)
    for (const st of [undefined, 'CREATED', 'FUNDS_LOCKED', 'PAYMENT_PENDING', 'DISPUTED']) expect(isTerminalStatus(st)).toBe(false)
  })
  it("the panel reads through startPolling at REFRESH_MS and no longer owns a timer", () => {
    const panel = readFileSync(join(__dirname, '../src/components/trade/Gen2EscrowPanel.tsx'), 'utf8')
    expect(panel).toContain('startPolling(')
    expect(panel).toContain('intervalMs: REFRESH_MS')
    expect(panel).toContain('enabled: () => !closedRef.current')
    expect(panel).not.toContain('window.setInterval(tick, REFRESH_MS)')
  })
})

describe("a chat failure retries only the chat", () => {
  const page = readFileSync(join(__dirname, '../src/pages/Trade.tsx'), 'utf8')
  const start = page.indexOf('const startChat = async () => {')
  const end = page.indexOf('retryChatRef.current = startChat')
  const chatBody = page.slice(start, end)
  it("the chat part does not read the trade's parties or their reputation", () => {
    expect(start).toBeGreaterThan(0)
    expect(end).toBeGreaterThan(start)
    for (const word of ['fetchParticipantUser', 'identity.get', 'reputation.get', 'getCommitmentPairs', 'setReloadKey']) expect(chatBody).not.toContain(word)
    expect(chatBody).toContain('getMessages')
    expect(chatBody).toContain('openp2p.chat(')
  })
  it("the retry button calls the chat start, not the full reload, once the page has loaded", () => {
    // Both buttons use the one handler: the commitment step's and the chat window's.
    expect(page).toContain('onRetryChat={retryChat}')
    expect(page).toContain('onRetry={retryChat}')
    expect(page).toContain("if (!retryChatRef.current) { setReloadKey((k) => k + 1); return }")
    expect(page).toContain('if (retryingChatRef.current) return')
    expect(page).toContain('retryingChatRef.current = true')
    expect(page).toContain("void retryChatRef.current().catch(() => setChatState('failed')).finally(() => { retryingChatRef.current = false })")
    // The guard is checked BEFORE the retry starts and released only when it ends (also on failure).
    expect(page.indexOf('if (retryingChatRef.current) return')).toBeLessThan(page.indexOf('retryingChatRef.current = true'))
    expect(page.indexOf('retryingChatRef.current = true')).toBeLessThan(page.indexOf('void retryChatRef.current().catch'))
    expect(page).not.toMatch(/onRetry(Chat)?=\{\(\) => setReloadKey/)
    expect(page).toContain('retryChatRef.current = null')
  })
})

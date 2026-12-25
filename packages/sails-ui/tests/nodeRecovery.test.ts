import { resetNodeRecovery, startQuietChecks, subscribeNodeReturn } from '../src/lib/nodeRecovery'

describe('nodeRecovery', () => {
  let up: boolean
  let reads: number
  let returns: number
  const start = (skip = () => false) => startQuietChecks({ read: async () => { reads += 1 }, answered: () => up, skip })

  beforeEach(() => {
    jest.useFakeTimers()
    resetNodeRecovery()
    up = false
    reads = 0
    returns = 0
    subscribeNodeReturn(() => { returns += 1 })
  })
  afterEach(() => { jest.useRealTimers() })

  it('checks soon, then less often, and never stops while the node is away', async () => {
    const stop = start()
    const at: number[] = []
    for (let s = 1; s <= 125; s++) {
      const before = reads
      await jest.advanceTimersByTimeAsync(1_000)
      if (reads > before) at.push(s)
    }
    expect(at).toEqual([5, 15, 35, 65, 95, 125])
    expect(returns).toBe(0)
    stop()
  })

  it('announces the return once and stops', async () => {
    start()
    await jest.advanceTimersByTimeAsync(5_000)
    up = true
    await jest.advanceTimersByTimeAsync(120_000)
    expect([reads, returns]).toEqual([2, 1])
  })

  it('says nothing when another request ended the outage', async () => {
    const stop = start()
    up = true
    stop()
    await jest.advanceTimersByTimeAsync(60_000)
    expect([reads, returns]).toEqual([0, 0])
  })

  it('keeps its pause when the node drops right after every return', async () => {
    up = true
    // Each return makes the page read again; one address still fails, so the outage starts over at once.
    let stop = start()
    subscribeNodeReturn(() => { stop(); stop = start() })
    await jest.advanceTimersByTimeAsync(125_000)
    expect(returns).toBe(6)
    stop()
  })

  it('starts from the shortest interval again after a stable return', async () => {
    start()
    await jest.advanceTimersByTimeAsync(20_000)
    up = true
    await jest.advanceTimersByTimeAsync(20_000)
    expect(returns).toBe(1)
    await jest.advanceTimersByTimeAsync(60_000)
    start()
    await jest.advanceTimersByTimeAsync(5_000)
    expect(returns).toBe(2)
  })

  it('does not read while told to skip', async () => {
    const stop = start(() => true)
    await jest.advanceTimersByTimeAsync(60_000)
    expect(reads).toBe(0)
    stop()
  })
})

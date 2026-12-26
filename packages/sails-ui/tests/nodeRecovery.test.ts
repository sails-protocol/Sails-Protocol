import { getNodeConnectionStatus, recordNodeFailure, recordNodeResponse, resetNodeConnection, subscribeNodeConnection } from '../src/lib/nodeConnection'
import { resetNodeRecovery, startQuietChecks, subscribeNodeReturn, watchNodeReturn } from '../src/lib/nodeRecovery'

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

describe('watchNodeReturn, with the real connection state', () => {
  let up: boolean
  let returns: number
  let watch: ReturnType<typeof watchNodeReturn>
  const read = async () => { if (up) recordNodeResponse(); else recordNodeFailure(new Error('down')) }
  beforeEach(() => {
    jest.useFakeTimers()
    resetNodeRecovery()
    resetNodeConnection()
    up = false
    returns = 0
    subscribeNodeReturn(() => { returns += 1 })
    watch = watchNodeReturn({ read, answered: () => getNodeConnectionStatus() === 'online', skip: () => false }, () => getNodeConnectionStatus() === 'unreachable', subscribeNodeConnection)
  })
  afterEach(() => { watch.stop(); jest.useRealTimers() })

  it('still announces the return when another request succeeds before the next check', async () => {
    recordNodeFailure(new Error('down'))
    await jest.advanceTimersByTimeAsync(2_000)
    up = true
    recordNodeResponse()
    expect(returns).toBe(0)
    await jest.advanceTimersByTimeAsync(3_000)
    expect(returns).toBe(1)
    await jest.advanceTimersByTimeAsync(120_000)
    expect(returns).toBe(1)
  })

  it('checks again after a second outage, and reads nothing while the node is fine', async () => {
    recordNodeResponse()
    await jest.advanceTimersByTimeAsync(60_000)
    expect(returns).toBe(0)
    for (const n of [1, 2]) {
      up = false
      recordNodeFailure(new Error('down'))
      up = true
      await jest.advanceTimersByTimeAsync(70_000)
      expect(returns).toBe(n)
    }
  })

  it('says nothing after the person retried by hand, nor after stopping', async () => {
    recordNodeFailure(new Error('down'))
    up = true
    recordNodeResponse()
    watch.cancel()
    await jest.advanceTimersByTimeAsync(60_000)
    recordNodeFailure(new Error('down'))
    watch.stop()
    await jest.advanceTimersByTimeAsync(60_000)
    expect(returns).toBe(0)
  })

  it('does not announce a return the person already got by hand while a check was on its way', async () => {
    watch.stop()
    let answer = () => {}
    const slow = () => new Promise<void>((done) => { answer = () => { recordNodeResponse(); done() } })
    watch = watchNodeReturn({ read: slow, answered: () => getNodeConnectionStatus() === 'online', skip: () => false }, () => getNodeConnectionStatus() === 'unreachable', subscribeNodeConnection)
    recordNodeFailure(new Error('down'))
    await jest.advanceTimersByTimeAsync(5_000)
    recordNodeResponse()
    watch.cancel()
    answer()
    await jest.advanceTimersByTimeAsync(60_000)
    expect(returns).toBe(0)
  })

  it('keeps its pause when one address fails after every return', async () => {
    subscribeNodeReturn(() => recordNodeFailure(new Error('one address')))
    up = true
    recordNodeFailure(new Error('down'))
    await jest.advanceTimersByTimeAsync(125_000)
    expect(returns).toBe(6)
  })
})

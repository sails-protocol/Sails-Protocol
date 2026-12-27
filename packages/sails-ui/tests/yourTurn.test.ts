const getTrades = jest.fn()
const getEscrow = jest.fn()
jest.mock('../src/lib/sailsClient', () => ({ sailsClient: { openp2p: { getTrades: (p: unknown) => getTrades(p) }, settlement: { get: (id: string) => getEscrow(id) } } }))
const mockAgreement = jest.fn(() => false)
jest.mock('../src/lib/commitment', () => ({ canSignCommitment: () => mockAgreement() }))
jest.mock('../src/lib/demoMarkers', () => ({ isDemoMode: () => false }))

import { countYourTurn, EVERY_MS, getYourTurn, isBusy, MIN_GAP_MS, setYourTurn, subscribeYourTurn, titleWithTurn, turnBadge, turnNote, watchYourTurn } from '../src/lib/yourTurn'

let id = 0
const trade = (over: object = {}) => ({ id: `t${id++}`, status: 'ACTIVE', buyerId: 'me', sellerId: 'other', escrowId: 'e', ...over })
const oneList = (trades: object[], hasMore = false) => getTrades.mockResolvedValue({ trades, total: trades.length, hasMore })
const exact = (count: number) => ({ count, more: false })

beforeEach(() => {
  getTrades.mockReset()
  getEscrow.mockReset().mockResolvedValue({ status: 'FUNDS_LOCKED' })
  setYourTurn(null)
})

describe('countYourTurn', () => {
  it('counts what the Trades list calls "your turn", and only that', async () => {
    oneList([
      trade(), // buyer pays
      trade({ buyerId: 'other', sellerId: 'me' }), // seller waits for the payment
      trade({ escrowId: undefined, buyerId: 'other', sellerId: 'me' }), // seller creates the escrow
      trade({ status: 'COMPLETED', escrowId: 'done' }),
    ])
    await expect(countYourTurn('me')).resolves.toEqual(exact(2))
    expect(getEscrow).not.toHaveBeenCalledWith('done')
  })

  it('claims no turn where the list claims none, and says the number is a floor', async () => {
    oneList([trade(), trade({ escrowId: 'gen2' })])
    getEscrow.mockImplementation((e: string) => Promise.resolve({ status: 'FUNDS_LOCKED', type: e === 'gen2' ? 'MULTISIG_TAPROOT' : 'MULTISIG' }))
    await expect(countYourTurn('me')).resolves.toEqual({ count: 1, more: true })
    mockAgreement.mockReturnValue(true)
    try {
      oneList([trade(), trade({ escrowId: undefined, buyerId: 'other', sellerId: 'me' })]) // the agreement comes first, not the escrow
      await expect(countYourTurn('me')).resolves.toEqual({ count: 1, more: true })
      oneList([trade()])
      await expect(countYourTurn('me')).resolves.toEqual(exact(1))
    } finally {
      mockAgreement.mockReturnValue(false)
    }
  })

  it('is unknown, never lower, when an escrow cannot be read', async () => {
    oneList([trade(), trade({ escrowId: 'broken' })])
    getEscrow.mockImplementation((e: string) => (e === 'broken' ? Promise.reject(new Error('down')) : Promise.resolve({ status: 'FUNDS_LOCKED' })))
    await expect(countYourTurn('me')).resolves.toBeNull()
  })

  it('says "at least" when it stops before the end', async () => {
    oneList(Array.from({ length: 30 }, () => trade()))
    await expect(countYourTurn('me')).resolves.toEqual({ count: 10, more: true })
    expect(getEscrow).toHaveBeenCalledTimes(10)
    getTrades.mockClear()
    oneList([trade({ status: 'COMPLETED' })], true)
    await expect(countYourTurn('me')).resolves.toEqual({ count: 0, more: true })
    expect(getTrades).toHaveBeenCalledTimes(4)
  })

  it('fails when the trades cannot be read', async () => {
    getTrades.mockRejectedValue(new Error('down'))
    await expect(countYourTurn('me')).rejects.toThrow('down')
  })
})

describe('watchYourTurn', () => {
  const at = { pathname: '/', visible: true, busy: false }
  const settle = () => jest.advanceTimersByTimeAsync(0)
  let watch: ReturnType<typeof watchYourTurn>
  beforeEach(() => {
    jest.useFakeTimers()
    Object.assign(at, { pathname: '/', visible: true, busy: false })
    oneList([trade()])
    watch = watchYourTurn('me', () => at)
  })
  afterEach(() => { watch.stop(); jest.useRealTimers() })

  it('stays under 30 requests a minute with the heaviest list and constant page changes', async () => {
    watch.stop()
    getTrades.mockClear(); getEscrow.mockClear()
    oneList(Array.from({ length: 50 }, () => trade()), true)
    watch = watchYourTurn('me', () => at)
    for (let s = 0; s < 600; s++) { await jest.advanceTimersByTimeAsync(1000); watch.read() }
    expect((getTrades.mock.calls.length + getEscrow.mock.calls.length) / 10).toBeLessThan(30)
  })

  it('reads at once, not again within the gap, then every minute', async () => {
    await settle()
    expect(getYourTurn()).toEqual(exact(1))
    watch.read()
    expect(getTrades).toHaveBeenCalledTimes(1)
    await jest.advanceTimersByTimeAsync(MIN_GAP_MS)
    watch.read()
    expect(getTrades).toHaveBeenCalledTimes(2)
    await jest.advanceTimersByTimeAsync(EVERY_MS)
    expect(getTrades).toHaveBeenCalledTimes(3)
  })

  it.each([['on a hidden tab', { visible: false }], ['while publishing an offer', { pathname: '/trades/offers/new' }], ['while creating a market', { pathname: '/markets/new' }], ['on an offer', { pathname: '/offer/1' }], ['inside a trade', { pathname: '/trade/1' }], ['while the person types or a dialog is open', { busy: true }]])('does not read %s', async (_, where) => {
    await settle()
    Object.assign(at, where)
    await jest.advanceTimersByTimeAsync(EVERY_MS * 3)
    expect(getTrades).toHaveBeenCalledTimes(1)
  })

  it.each([['opens a form', { pathname: '/trades/offers/new' }], ['opens a dialog or types', { busy: true }]])('asks nothing more when the person %s during a reading, and keeps the last number', async (_, where) => {
    await settle()
    const list = { trades: [trade(), trade()], total: 2, hasMore: true }
    let answer: (v: unknown) => void = () => {}
    getTrades.mockReturnValue(new Promise((r) => { answer = r }))
    await jest.advanceTimersByTimeAsync(EVERY_MS)
    getTrades.mockClear(); getEscrow.mockClear()
    Object.assign(at, where)
    answer(list)
    await settle()
    expect([getTrades.mock.calls.length, getEscrow.mock.calls.length]).toEqual([0, 0])
    expect(getYourTurn()).toEqual(exact(1))
  })

  it('reads no escrow when a form opens while the last page is on its way', async () => {
    await settle()
    let answer: (v: unknown) => void = () => {}
    getTrades.mockReturnValue(new Promise((r) => { answer = r }))
    await jest.advanceTimersByTimeAsync(EVERY_MS)
    getEscrow.mockClear()
    at.pathname = '/trades/offers/new'
    answer({ trades: [trade()], total: 1, hasMore: false })
    await settle()
    expect(getEscrow).not.toHaveBeenCalled()
  })

  it('reads on the Trades list, and again once the person leaves the field', async () => {
    await settle()
    Object.assign(at, { pathname: '/trades', busy: true })
    await jest.advanceTimersByTimeAsync(EVERY_MS)
    expect(getTrades).toHaveBeenCalledTimes(1)
    at.busy = false
    await jest.advanceTimersByTimeAsync(EVERY_MS)
    expect(getTrades).toHaveBeenCalledTimes(2)
  })

  it('shows nothing after a failed reading, and after stopping ignores one that arrives late', async () => {
    await settle()
    getTrades.mockRejectedValue(new Error('down'))
    await jest.advanceTimersByTimeAsync(EVERY_MS)
    expect(getYourTurn()).toBeNull()
    let answer: (v: unknown) => void = () => {}
    getTrades.mockReturnValue(new Promise((r) => { answer = r }))
    await jest.advanceTimersByTimeAsync(EVERY_MS)
    watch.stop()
    answer({ trades: [trade()], total: 1, hasMore: false })
    await settle()
    expect(getYourTurn()).toBeNull()
  })
})

it('the person is busy with the focus in a field or a dialog open, not on a button', () => {
  const page = (focus: string | null, open: string | null = null) => isBusy({
    activeElement: focus === null ? null : { matches: (selector: string) => selector.split(', ').includes(focus) },
    querySelector: (selector: string) => (open && selector.split(', ').includes(open) ? {} : null),
  } as unknown as Document)
  for (const field of ['input', 'textarea', 'select', '[contenteditable]']) expect(page(field)).toBe(true)
  for (const dialog of ['[role="dialog"]', '[role="alertdialog"]']) expect(page('button', dialog)).toBe(true)
  expect(page('button')).toBe(false)
  expect(page(null)).toBe(false)
})

it('tells the menu only when the number changes', () => {
  const heard = jest.fn()
  const stop = subscribeYourTurn(heard)
  setYourTurn(exact(2)); setYourTurn(exact(2))
  expect(heard).toHaveBeenCalledTimes(1)
  setYourTurn({ count: 2, more: true })
  expect(heard).toHaveBeenCalledTimes(2)
  stop(); setYourTurn(null)
  expect(heard).toHaveBeenCalledTimes(2)
})

it('writes the number only when something waits, with a plus when there may be more', () => {
  const all = (turn: Parameters<typeof turnBadge>[0]) => [turnBadge(turn), turnNote(turn), titleWithTurn('Trades', turn)]
  expect(all(exact(3))).toEqual(['3', '3 aguardam você', '(3) Trades'])
  expect(all(exact(12))).toEqual(['9+', '12 aguardam você', '(12) Trades'])
  expect(all({ count: 10, more: true })).toEqual(['9+', '10+ aguardam você', '(10+) Trades'])
  expect(all({ count: 0, more: true })).toEqual([null, '', 'Trades'])
  expect(all(null)).toEqual([null, '', 'Trades'])
})

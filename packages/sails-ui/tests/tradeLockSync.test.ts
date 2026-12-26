/** An open trade page across the lock: the node gives the payment details to the other party only from the lock until the end. */
import { readFileSync } from 'fs'
import { join } from 'path'
import { createElement as h, act, useState } from 'react'

const mockGetTrade = jest.fn()
const mockGetEscrow = jest.fn()
jest.mock('../src/lib/sailsClient', () => ({ sailsClient: { openp2p: { getTrade: mockGetTrade }, settlement: { get: mockGetEscrow } } }))

import { useTradeLockSync } from '../src/hooks/useTradeLockSync'
import { paymentDetailsOutdated } from '../src/lib/tradeState'

// require: jsdom has no types here.
const { JSDOM } = require('jsdom')

const DETAILS = 'details-under-test'
const NO_DETAILS = 'none recorded', LOADING = 'loading', HIDDEN = 'hidden until locked'
const escrow = (status: string) => ({ id: 'e1', status }) as any
const trade = (status: string | null, paymentDetails: string | null, ownerId = 'seller') =>
  ({ id: 't1', buyerId: 'buyer', sellerId: 'seller', escrow: status && { status }, offer: { userId: ownerId, paymentDetails } }) as any

let root: any
let setEscrowFromFrame: (e: any) => void
const text = () => document.body.textContent ?? ''
const wait = (ms: number) => act(async () => { await jest.advanceTimersByTimeAsync(ms) })

// Stands in for PaymentInstructions (JSX does not compile in this suite): same order, loading before missing.
function Page({ first, firstEscrow, userId }: { first: any; firstEscrow: any; userId: string }) {
  const [tr, setTrade] = useState<any>(first)
  const [es, setEscrow] = useState<any>(firstEscrow)
  setEscrowFromFrame = setEscrow
  const loading = useTradeLockSync({ trade: tr, escrow: es, userId, waiting: false, setTrade, setEscrow })
  return h('p', null, es.status === 'CREATED' ? HIDDEN : loading ? LOADING : tr.offer.paymentDetails ?? NO_DETAILS)
}
const open = async (first: any, firstEscrow: any, userId = 'buyer') => {
  const { createRoot } = await import('react-dom/client')
  root = createRoot(document.getElementById('root')!)
  await act(async () => { root.render(h(Page, { first, firstEscrow, userId })) })
}

beforeEach(() => {
  const { window } = new JSDOM('<div id="root"></div>')
  Object.assign(globalThis, { window, document: window.document, IS_REACT_ACT_ENVIRONMENT: true })
  jest.useFakeTimers()
  mockGetTrade.mockReset(); mockGetEscrow.mockReset()
})
afterEach(async () => {
  await act(async () => { root?.unmount() })
  root = undefined
  jest.useRealTimers()
})

describe('payment details across the lock', () => {
  it('a page opened before the lock shows them after it, with the live notice lost', async () => {
    mockGetEscrow.mockResolvedValue(escrow('CREATED'))
    await open(trade('CREATED', null), escrow('CREATED'))
    await wait(15_000)
    expect(text()).toContain(HIDDEN)
    mockGetEscrow.mockResolvedValue(escrow('FUNDS_LOCKED'))
    mockGetTrade.mockResolvedValue(trade('FUNDS_LOCKED', DETAILS))
    await wait(15_000)
    expect(text()).toContain(DETAILS)
    expect(text()).not.toContain(NO_DETAILS)
    const reads = mockGetTrade.mock.calls.length
    await wait(60_000)
    expect(mockGetTrade).toHaveBeenCalledTimes(reads) // it stops asking once answered
  })

  it('says it is loading, never that they are missing, until the new read answers, and asks again after a failure', async () => {
    mockGetEscrow.mockResolvedValue(escrow('FUNDS_LOCKED'))
    mockGetTrade.mockRejectedValue(new Error('offline'))
    await open(trade('CREATED', null), escrow('CREATED'))
    await act(async () => { setEscrowFromFrame(escrow('FUNDS_LOCKED')) })
    expect(text()).toContain(LOADING)
    expect(text()).not.toContain(NO_DETAILS)
    mockGetTrade.mockResolvedValue(trade('FUNDS_LOCKED', DETAILS))
    await wait(15_000)
    expect(text()).toContain(DETAILS)
  })

  it('keeps the warning when the node answers that none are recorded', async () => {
    mockGetEscrow.mockResolvedValue(escrow('FUNDS_LOCKED'))
    mockGetTrade.mockResolvedValue(trade('FUNDS_LOCKED', null))
    await open(trade('CREATED', null), escrow('FUNDS_LOCKED'))
    expect(text()).toContain(NO_DETAILS)
    expect(mockGetTrade).toHaveBeenCalledTimes(1)
  })

  it.each([
    ['no escrow yet', trade(null, null), undefined, 'buyer', false],
    ['read before the escrow existed', trade(null, null), 'FUNDS_LOCKED', 'buyer', true],
    ['already readable', trade('CREATED', DETAILS), 'FUNDS_LOCKED', 'buyer', false],
    ['the offer is the viewer\u2019s own', trade('CREATED', null, 'buyer'), 'FUNDS_LOCKED', 'buyer', false],
  ])('outdated: %s', (_name, tr, status, viewer, expected) => {
    expect(paymentDetailsOutdated(tr, status, viewer)).toBe(expected)
  })

  it('the page passes that state on, and the section answers it before saying anything is missing', () => {
    const src = (f: string) => readFileSync(join(__dirname, '..', 'src', f), 'utf8')
    expect(src('pages/Trade.tsx')).toContain('loading={detailsOutdated && !usesSignedDestination}')
    expect(src('components/trade/PaymentInstructions.tsx')).toMatch(/function Details\([^\n]*\n  if \(loading\) return/)
  })
})

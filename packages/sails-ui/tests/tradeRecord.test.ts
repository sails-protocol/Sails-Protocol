import type { Escrow, Trade } from '@satsails/p2p-trading-sdk'
import { allTrades, chainEvents, csv, depositConfirmations, inPeriod, rulingKey } from '../src/lib/tradeRecord'

describe("rulingKey", () => {
  it("is the decision only once the dispute is RESOLVED: an appeal overwrites the ruling", () => {
    expect(rulingKey({ status: 'RESOLVED', ruling: 'REFUND' })).toBe('record.refund')
    expect(rulingKey({ status: 'RESOLVED', ruling: 'RELEASE' })).toBe('record.release')
    expect(rulingKey({ status: 'RESOLVED', ruling: 'SPLIT' })).toBe('record.split')
    expect(rulingKey({ status: 'APPEALED', ruling: 'REFUND' })).toBeNull()
    expect(rulingKey({ status: 'OPEN', ruling: null })).toBeNull()
    expect(rulingKey({ status: 'RESOLVED', ruling: null })).toBeNull()
    expect(rulingKey(undefined)).toBeNull()
  })
})

describe("allTrades", () => {
  const trades = (n: number) => Array.from({ length: n }, (_, i) => ({ id: String(i) }) as Trade)

  it("reads every page, not only the first 50", async () => {
    const calls: number[] = []
    const rows = await allTrades(async ({ offset }) => { calls.push(offset); return { trades: trades(offset < 100 ? 50 : 7), hasMore: offset < 100 } })
    expect(rows).toHaveLength(107)
    expect(calls).toEqual([0, 50, 100])
  })

  it("stops on an empty page even if the node still says hasMore", async () => {
    expect(await allTrades(async () => ({ trades: [], hasMore: true }))).toEqual([])
  })

  it("fails after 200 pages when the node ignores offset, instead of looping forever", async () => {
    let calls = 0
    await expect(allTrades(async () => { calls++; return { trades: trades(50), hasMore: true } })).rejects.toThrow('too many pages')
    expect(calls).toBe(200)
  })
})

const LOCK = 'a1'.repeat(32)
const OUT = 'b2'.repeat(32)
const escrow = (over: Partial<Escrow>) =>
  ({ type: 'MULTISIG', status: 'COMPLETED', multisigAddr: 'bc1qexample', txLockId: LOCK, txReleaseId: OUT, lockedAt: 'L', releasedAt: 'R', ...over }) as Escrow

describe("chainEvents", () => {
  it("keeps deposit and release as separate events with their own links", () => {
    const r = chainEvents(escrow({}))
    expect(r.deposit).toEqual({ at: 'L', txid: LOCK, url: `https://mempool.space/tx/${LOCK}` })
    expect(r.outcome.txid).toBe(OUT)
    expect(r.outcomeKind).toBe('release')
    expect(chainEvents(escrow({ status: 'REFUNDED' })).outcomeKind).toBe('refund')
  })

  it("invents nothing: no escrow, no transaction, an open escrow or a non on-chain reference", () => {
    expect(chainEvents(null).deposit).toEqual({ at: null, txid: null, url: null })
    expect(chainEvents(escrow({ status: 'FUNDS_LOCKED', txReleaseId: null })).outcomeKind).toBeNull()
    expect(chainEvents(escrow({ type: 'LIGHTNING_HODL' })).deposit.txid).toBeNull()
  })

  it("does not claim \"no transaction\" for an escrow type whose reference is not an on-chain id", () => {
    expect(chainEvents(escrow({ type: 'LIGHTNING_HODL' })).known).toBe(false)
    expect(chainEvents(escrow({})).known).toBe(true)
    expect(chainEvents(null).known).toBe(true)
  })

  it("never links regtest or an unknown network to the public explorer", () => {
    expect(chainEvents(escrow({ multisigAddr: 'bcrt1qexample' })).deposit.url).toBeNull()
    expect(chainEvents(escrow({ multisigAddr: null })).deposit.url).toBeNull()
    expect(chainEvents(escrow({ type: 'SAFE_GUARD_EVM' })).deposit.url).toBeNull()
  })
})

describe("period CSV", () => {
  it("quotes every cell and disarms spreadsheet formulas", () => {
    expect(csv([['a"b', '=1+1']])).toBe(`"a""b","'=1+1"`)
  })

  it("includes both end days", () => {
    const t = { createdAt: new Date('2026-12-05T23:30:00').toISOString() }
    expect(inPeriod(t, '2026-12-05', '2026-12-05')).toBe(true)
    expect(inPeriod(t, '', '2026-12-04')).toBe(false)
    expect(inPeriod(t, '2026-12-06', '')).toBe(false)
  })
})

describe("depositConfirmations", () => {
  const ref = { txLockId: LOCK, txLockVout: 1 }
  const read = (over: object = {}, available = true) => ({
    source: { available, checkedAt: 'T' }, expectedSats: 1, requiredConfirmations: 3,
    deposits: [{ txid: LOCK, vout: 1, sats: 1, confirmations: 2, classification: 'BOUND' as const, returnable: 'NOT_APPLICABLE' as const, review: null, ...over }],
  })

  it("counts only the recorded outpoint", () => {
    expect(depositConfirmations(read(), ref)).toEqual({ count: 2, required: 3, checkedAt: 'T' })
  })

  it("is unknown, never zero, when the read cannot say", () => {
    expect(depositConfirmations(null, ref)).toBeNull()
    expect(depositConfirmations(read({}, false), ref)).toBeNull()
    expect(depositConfirmations(read({ vout: 0 }), ref)).toBeNull()
    expect(depositConfirmations(read({ classification: 'AMOUNT_MISMATCH' }), ref)).toBeNull()
  })
})

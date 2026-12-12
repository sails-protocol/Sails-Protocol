/**
 * Read-only deposits view of a MULTISIG escrow (multisig.provider.ts observeDeposits()): classification against the
 * same expected value lockFunds() requires, fixed txid:vout order, confirmations, and fail-closed explorer handling.
 * Mocked explorer and database; no live infrastructure.
 */
export {}

const ORIGINAL_ENV = process.env
const EXPLORER = 'https://explorer.test/api'
const ADDR = 'tb1qdepositsviewaddress'

let claimedRows: Array<{ txLockId: string; txLockVout: number }> = []
const findMany = jest.fn(async () => claimedRows)
jest.mock('../src/common/database', () => ({ prisma: { escrow: { findMany: (...a: unknown[]) => (findMany as any)(...a) } } }))

const fetchMock = jest.fn()
let utxoReply: () => Promise<any>
let tip = 100

function loadProvider() {
  jest.resetModules()
  process.env = { ...ORIGINAL_ENV, MOCK_ESCROW: 'false', MULTISIG_SEED: 'seed-a', TRUSTED_ARBITRATORS: 'arb-1', MULTISIG_EXPLORER_API_URL: EXPLORER }
  return require('../src/modules/open-settlement/multisig.provider')
}

beforeEach(() => {
  claimedRows = []
  findMany.mockClear()
  tip = 100
  fetchMock.mockReset()
  fetchMock.mockImplementation(async (url: string) => {
    if (url.endsWith('/blocks/tip/height')) return { ok: true, status: 200, text: async () => String(tip) }
    if (url.endsWith(`/address/${ADDR}/utxo`)) return utxoReply()
    throw new Error(`unexpected fetch ${url}`)
  })
  ;(global as any).fetch = fetchMock
})
afterAll(() => { process.env = ORIGINAL_ENV })

const utxos = (list: unknown[]) => () => Promise.resolve({ ok: true, status: 200, json: async () => list })
const conf = (h: number) => ({ confirmed: true, block_height: h })
const base = { id: 'esc-1', tradeId: 'trade-1', lockedAmount: '0.001', multisigAddr: ADDR, status: 'CREATED' }

describe("deposits view: classification against the lock's own expected value", () => {
  it("classifies BOUND, CLAIMED_BY_OTHER_ESCROW, EXACT_CANDIDATE and AMOUNT_MISMATCH, in txid:vout order, with confirmations", async () => {
    const { multisigProvider } = loadProvider()
    utxoReply = utxos([
      { txid: 'dd', vout: 0, value: 100000, status: { confirmed: false } },
      { txid: 'bb', vout: 1, value: 99999, status: conf(100) },
      { txid: 'aa', vout: 2, value: 100000, status: conf(91) },
      { txid: 'bb', vout: 0, value: 100000, status: conf(95) },
      { txid: 'cc', vout: 0, value: 100000, status: conf(99) },
    ])
    claimedRows = [{ txLockId: 'cc', txLockVout: 0 }]
    const v = await multisigProvider.observeDeposits({ ...base, status: 'FUNDS_LOCKED', txLockId: 'aa', txLockVout: 2 })
    expect(v.source.available).toBe(true)
    expect(v.expectedSats).toBe(100000)
    expect(v.deposits.map((d: any) => [d.txid, d.vout, d.classification, d.returnable, d.confirmations])).toEqual([
      ['aa', 2, 'BOUND', 'NOT_APPLICABLE', 10],
      ['bb', 0, 'EXACT_CANDIDATE', 'RESOLUTION_ONLY', 6],
      ['bb', 1, 'AMOUNT_MISMATCH', 'RESOLUTION_ONLY', 1],
      ['cc', 0, 'CLAIMED_BY_OTHER_ESCROW', 'NOT_APPLICABLE', 2],
      ['dd', 0, 'EXACT_CANDIDATE', 'RESOLUTION_ONLY', 0],
    ])
  })

  it("exposes no field of another escrow: each deposit carries exactly the contract fields, and the claim lookup excludes this trade", async () => {
    const { multisigProvider } = loadProvider()
    utxoReply = utxos([{ txid: 'cc', vout: 0, value: 100000, status: conf(99) }])
    claimedRows = [{ txLockId: 'cc', txLockVout: 0 }]
    const v = await multisigProvider.observeDeposits(base)
    expect(Object.keys(v.deposits[0]).sort()).toEqual(['classification', 'confirmations', 'returnRequest', 'returnable', 'review', 'sats', 'txid', 'vout'])
    expect(v.deposits[0]).toMatchObject({ classification: 'CLAIMED_BY_OTHER_ESCROW', returnRequest: null, review: null })
    expect((findMany.mock.calls[0] as any)[0].where.NOT).toEqual({ tradeId: 'trade-1' })
  })

  it("the sole exact candidate of a CREATED escrow is its funding (NOT_APPLICABLE); with two, neither is", async () => {
    const { multisigProvider } = loadProvider()
    utxoReply = utxos([{ txid: 'aa', vout: 0, value: 100000, status: conf(100) }])
    expect((await multisigProvider.observeDeposits(base)).deposits[0].returnable).toBe('NOT_APPLICABLE')
    utxoReply = utxos([{ txid: 'aa', vout: 0, value: 100000, status: conf(100) }, { txid: 'ab', vout: 0, value: 100000, status: conf(100) }])
    expect((await multisigProvider.observeDeposits(base)).deposits.map((d: any) => d.returnable)).toEqual(['RESOLUTION_ONLY', 'RESOLUTION_ONLY'])
  })

  it("expectedSats is the lock's own required value (T + Fmax) for a fee-policy escrow", async () => {
    const { multisigProvider } = loadProvider()
    const escrow = { ...base, feePolicyVersionId: 'fp-1', snapshotProtocolFeeRate: '0.01', snapshotFeeCollectionWaivedPreFunding: false }
    utxoReply = utxos([])
    const v = await multisigProvider.observeDeposits(escrow)
    expect(v.expectedSats).toBe((multisigProvider as any).requiredFundingSats(escrow))
    expect(v.expectedSats).toBeGreaterThan(100000)
  })

  it("an escrow with no deposit address yet reads as available and empty, without asking the explorer", async () => {
    const { multisigProvider } = loadProvider()
    const v = await multisigProvider.observeDeposits({ ...base, multisigAddr: null })
    expect(v).toMatchObject({ source: { available: true }, expectedSats: 100000, deposits: [] })
    expect(fetchMock).not.toHaveBeenCalled()
  })
})

describe("deposits view: the explorer failing is never read as no deposits", () => {
  const unavailable = async (reply: () => Promise<any>) => {
    const { multisigProvider } = loadProvider()
    utxoReply = reply
    const v = await multisigProvider.observeDeposits(base)
    expect(v.source.available).toBe(false)
    expect(v.deposits).toEqual([])
    expect(v.expectedSats).toBe(100000)
    expect(typeof v.requiredConfirmations).toBe('number')
  }

  it("an explorer error yields available false, no deposits, and still the expected value", async () => {
    await unavailable(() => Promise.reject(new Error('ECONNREFUSED')))
  })

  it("a non-list explorer reply yields available false", async () => {
    await unavailable(utxos({ error: 'rate limited' } as unknown as unknown[]))
  })

  it("a confirmed UTXO without its block height yields available false", async () => {
    await unavailable(utxos([{ txid: 'aa', vout: 0, value: 100000, status: { confirmed: true } }]))
  })

  it("a chain tip read failure yields available false", async () => {
    const { multisigProvider } = loadProvider()
    utxoReply = utxos([{ txid: 'aa', vout: 0, value: 100000, status: conf(100) }])
    fetchMock.mockImplementation(async (url: string) => {
      if (url.endsWith('/blocks/tip/height')) throw new Error('timeout')
      return utxoReply()
    })
    const v = await multisigProvider.observeDeposits(base)
    expect(v).toMatchObject({ source: { available: false }, deposits: [] })
  })
})

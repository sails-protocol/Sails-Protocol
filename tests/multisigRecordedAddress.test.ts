/**
 * The escrow keys and its recorded deposit address are one commitment (multisig.provider.ts recordedScript()): funding,
 * both rescan paths and every spend refuse, before any explorer call, when the recorded address is missing or is not
 * the one the keys derive. Mocked explorer and database; no live infrastructure. Reconciliation: multisigProvider.test.ts.
 */
export {}

const ORIGINAL_ENV = process.env
const BUYER = '021744d7bd3cd8e7f62e7aa8f7db8292680b745d09f8f40377c4bbbc0136d4e299'
const SELLER = '038e41e2cb09677fd4bde9f232871533925c4b628c25efdb9d572546293850ddd4'
const PAYOUT = 'tb1qw508d6qejxtdg4y5r3zarvary0c5xw7kxpjzsx'
const OTHER_ADDR = 'tb1qrp33g0q5c5txsp9arysrx4k6zdkfs4nce4xj0gdcccefvpysxf3q0sl5k7'

jest.mock('../src/common/database', () => ({ prisma: { escrow: { findMany: async () => [] } } }))

const fetchMock = jest.fn()
beforeEach(() => {
  fetchMock.mockReset()
  ;(global as any).fetch = fetchMock
})
afterAll(() => { process.env = ORIGINAL_ENV })

async function setup() {
  jest.resetModules()
  process.env = { ...ORIGINAL_ENV, MOCK_ESCROW: 'false', MULTISIG_SEED: 'seed-a', TRUSTED_ARBITRATORS: 'arb-1' }
  const { multisigProvider } = require('../src/modules/open-settlement/multisig.provider')
  const { address, arbiterPubkeyHex } = await multisigProvider.getDepositAddress('t1', BUYER, SELLER)
  const escrow = {
    tradeId: 't1', buyerId: 'buyer-1', sellerId: 'seller-1', buyerPubkey: BUYER, sellerPubkey: SELLER, arbiterPubkey: arbiterPubkeyHex,
    lockedAmount: '0.001', status: 'PAYMENT_PENDING', multisigAddr: address as string | null,
  }
  return { multisigProvider, escrow, address: address as string }
}

const MISMATCH = { code: 'ESCROW_ADDRESS_MISMATCH', statusCode: 409 }
const withAddr = (e: object, multisigAddr: string | null | undefined) => ({ ...e, multisigAddr })

describe("every funding and spend path refuses an escrow whose keys do not derive its recorded address", () => {
  const sites: Array<[string, (p: any, e: any) => Promise<unknown>]> = [
    ['lockFunds', (p, e) => p.lockFunds({ ...e, status: 'CREATED' })],
    ['rescanFunding, recorded outpoint', (p, e) => p.rescanFunding({ ...e, txLockId: 'aa'.repeat(32), txLockVout: 0 })],
    ['rescanFunding, replacement scan', (p, e) => p.rescanFunding({ ...e, txLockId: null, txLockVout: null })],
    ['buildUnsignedRelease', (p, e) => p.buildUnsignedRelease({ ...e, txLockId: 'aa'.repeat(32), txLockVout: 0 }, PAYOUT)],
    ['buildUnsignedRefund', (p, e) => p.buildUnsignedRefund({ ...e, txLockId: 'aa'.repeat(32), txLockVout: 0 }, PAYOUT)],
    ['buildUnsignedSplit', (p, e) => p.buildUnsignedSplit({ ...e, txLockId: 'aa'.repeat(32), txLockVout: 0 }, PAYOUT, PAYOUT, 5000)],
  ]

  it.each(sites)("%s: an absent recorded address refuses before any explorer call", async (_name, call) => {
    const { multisigProvider, escrow } = await setup()
    await expect(call(multisigProvider, withAddr(escrow, undefined))).rejects.toMatchObject(MISMATCH)
    await expect(call(multisigProvider, withAddr(escrow, null))).rejects.toMatchObject(MISMATCH)
    expect(fetchMock).not.toHaveBeenCalled()
  })

  it.each(sites)("%s: a recorded address the keys do not derive refuses before any explorer call", async (_name, call) => {
    const { multisigProvider, escrow } = await setup()
    await expect(call(multisigProvider, withAddr(escrow, OTHER_ADDR))).rejects.toMatchObject(MISMATCH)
    expect(fetchMock).not.toHaveBeenCalled()
  })

  it("the recorded address the keys derive reaches the explorer at that address", async () => {
    const { multisigProvider, escrow, address } = await setup()
    fetchMock.mockResolvedValue({ ok: true, status: 200, json: async () => [] })
    await expect(multisigProvider.lockFunds({ ...escrow, status: 'CREATED' })).rejects.not.toMatchObject({ code: 'ESCROW_ADDRESS_MISMATCH' })
    expect(String(fetchMock.mock.calls[0][0])).toContain(`/address/${address}/utxo`)
  })
})

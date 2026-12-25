// An Offer's amounts: minimum at most maximum for every asset, and for on-chain BTC while the Gen-2 rail is open the
// node's amount floor (computed by gen2-floor.ts, mocked here). Each writer of an Offer's amounts goes through it.
export {}

let mockConfig: any
jest.mock('../src/config', () => ({ get config() { return mockConfig ?? { app: {} } } }))
const mockOfferCreate = jest.fn()
const mockIntentCreate = jest.fn()
const mockEnvelopeTx = jest.fn()
jest.mock('../src/common/database', () => ({
  prisma: {
    offer: { create: (...a: unknown[]) => mockOfferCreate(...a), findUnique: async () => ({ userId: 'u1', asset: 'BTC', user: { publicKey: mockOwner.publicKeyHex } }) },
    $transaction: (...a: unknown[]) => mockEnvelopeTx(...a),
  },
}))
jest.mock('../src/core/intent-engine', () => ({ intentEngine: { create: (...a: unknown[]) => mockIntentCreate(...a) } }))
jest.mock('../src/common/events/event-bus', () => ({ eventBus: { emit: jest.fn() } }))
const mockViable = jest.fn()
jest.mock('../src/modules/open-settlement/gen2-floor', () => ({ assertGen2AmountViable: (...a: unknown[]) => mockViable(...a) }))

// eslint-disable-next-line @typescript-eslint/no-var-requires
const nacl = require('tweetnacl')
const kp = nacl.sign.keyPair()
const mockOwner = { publicKeyHex: Buffer.from(kp.publicKey).toString('hex'), secretKeyHex: Buffer.from(kp.secretKey).toString('hex') }

import { AppError } from '../src/common/errors'
import { assertOfferRange, assertOfferAmounts } from '../src/modules/open-liquidity/offer-amounts'
import { LiquidityRouter } from '../src/modules/open-liquidity/liquidity.service'
import { publishOfferEnvelope } from '../src/modules/open-liquidity/offer-envelope.service'
import { signOfferEnvelope } from '../src/modules/open-liquidity/offer-envelope'

beforeEach(() => {
  mockConfig = { app: {}, features: { gen2TaprootEscrow: true, multisigReleaseReorgSweeper: true }, multisig: { network: 'regtest' } }
  mockOfferCreate.mockReset()
  mockIntentCreate.mockReset()
  mockEnvelopeTx.mockReset()
  mockViable.mockReset().mockResolvedValue(undefined)
})

const offerInput = (o: Record<string, string> = {}) => ({ userId: 'u1', asset: 'BTC', side: 'SELL', priceUsd: '65000', minAmount: '0.001', maxAmount: '0.01', paymentMethod: 'PIX', ...o }) as never

describe("offer range: minimum at most maximum", () => {
  it("a minimum above the maximum is 400 OFFER_MIN_ABOVE_MAX; equal is accepted; compared as exact decimals", () => {
    expect(() => assertOfferRange('0.30000001', '0.3')).toThrow(expect.objectContaining({ statusCode: 400, code: 'OFFER_MIN_ABOVE_MAX' }))
    expect(() => assertOfferRange('0.3', '0.30000000')).not.toThrow()
    expect(() => assertOfferRange('0.1', '100')).not.toThrow()
    expect(() => assertOfferRange('10', '9.99999999')).toThrow(AppError)
  })
})

describe("offer floor: on-chain BTC on the open Gen-2 rail only", () => {
  it("BTC with the rail open asks the node's floor for the minimum, in exact sats, with the offer's own code", async () => {
    await assertOfferAmounts('BTC', '0.00012345', '0.01')
    expect(mockViable).toHaveBeenCalledWith(12345, 'OFFER_BELOW_MINIMUM')
    mockViable.mockRejectedValueOnce(new AppError('below', 409, 'OFFER_BELOW_MINIMUM'))
    await expect(assertOfferAmounts('BTC', '0.00000001', '0.01')).rejects.toMatchObject({ code: 'OFFER_BELOW_MINIMUM' })
  })

  it("other assets, and BTC with the rail closed, are not affected; the range still applies to every asset", async () => {
    for (const asset of ['LN_BTC', 'LIQUID_BTC', 'SPARK', 'USDT_ERC20', 'USDT_TRC20', 'USDT_LIQUID']) await assertOfferAmounts(asset, '1', '2')
    mockConfig.features.gen2TaprootEscrow = false
    await assertOfferAmounts('BTC', '0.00000001', '0.01')
    expect(mockViable).not.toHaveBeenCalled()
    mockConfig.features.gen2TaprootEscrow = true; mockConfig.features.multisigReleaseReorgSweeper = false // admission closed: no Gen-2 floor
    await assertOfferAmounts('BTC', '0.00000001', '0.01')
    expect(mockViable).not.toHaveBeenCalled()
    await expect(assertOfferAmounts('USDT_ERC20', '3', '2')).rejects.toMatchObject({ code: 'OFFER_MIN_ABOVE_MAX' })
  })

  it("the range is checked before the floor: a reversed range never reaches it", async () => {
    await expect(assertOfferAmounts('BTC', '0.02', '0.01')).rejects.toMatchObject({ code: 'OFFER_MIN_ABOVE_MAX' })
    expect(mockViable).not.toHaveBeenCalled()
  })
})

describe("each writer of an Offer's amounts", () => {
  it("publishing an offer (the route's createOffer): a reversed range or a minimum below the floor writes nothing", async () => {
    const router = new LiquidityRouter()
    await expect(router.createOffer(offerInput({ minAmount: '0.02', maxAmount: '0.01' }))).rejects.toMatchObject({ statusCode: 400, code: 'OFFER_MIN_ABOVE_MAX' })
    mockViable.mockRejectedValueOnce(new AppError('below', 409, 'OFFER_BELOW_MINIMUM'))
    await expect(router.createOffer(offerInput())).rejects.toMatchObject({ statusCode: 409, code: 'OFFER_BELOW_MINIMUM' })
    expect(mockIntentCreate).not.toHaveBeenCalled()
    expect(mockOfferCreate).not.toHaveBeenCalled()
  })

  const signedEnvelope = (minAmount: string, maxAmount: string, status = 'ACTIVE') => {
    const content = {
      logicalOfferId: 'offer-1', ownerPublicKey: mockOwner.publicKeyHex, asset: 'BTC', side: 'SELL', priceUsd: '65000.00000000',
      minAmount, maxAmount, paymentMethod: 'PIX', revision: 1,
      createdAt: new Date().toISOString(), revisedAt: new Date().toISOString(), expiresAt: new Date(Date.now() + 3_600_000).toISOString(), status,
    }
    return { ...content, signature: signOfferEnvelope(content as never, mockOwner.secretKeyHex) }
  }

  it("publishing a signed envelope: a reversed range is refused before anything is stored", async () => {
    await expect(publishOfferEnvelope('u1', 'offer-1', signedEnvelope('0.50000000', '0.00100000') as never)).rejects.toMatchObject({ statusCode: 400, code: 'OFFER_MIN_ABOVE_MAX' })
    expect(mockEnvelopeTx).not.toHaveBeenCalled()
  })

  it("publishing a signed envelope: its own minimum goes through the same floor, on the Offer's asset; below it nothing is stored", async () => {
    mockViable.mockRejectedValueOnce(new AppError('below', 409, 'OFFER_BELOW_MINIMUM'))
    await expect(publishOfferEnvelope('u1', 'offer-1', signedEnvelope('0.00005000', '0.00100000') as never)).rejects.toMatchObject({ statusCode: 409, code: 'OFFER_BELOW_MINIMUM' })
    expect(mockViable).toHaveBeenCalledWith(5000, 'OFFER_BELOW_MINIMUM')
    expect(mockEnvelopeTx).not.toHaveBeenCalled()
  })

  it("publishing a signed cancellation: it funds nothing, so the floor is not asked; the range still applies", async () => {
    mockViable.mockRejectedValue(new AppError('fee estimate unavailable', 503, 'GEN2_FEE_ESTIMATE_UNAVAILABLE'))
    mockEnvelopeTx.mockResolvedValueOnce({ id: 'env-2', contentDigest: 'd' })
    await expect(publishOfferEnvelope('u1', 'offer-1', signedEnvelope('0.00005000', '0.00100000', 'CANCELLED') as never)).resolves.toMatchObject({ id: 'env-2' })
    expect(mockViable).not.toHaveBeenCalled()
    await expect(publishOfferEnvelope('u1', 'offer-1', signedEnvelope('0.50000000', '0.00100000', 'CANCELLED') as never)).rejects.toMatchObject({ statusCode: 400, code: 'OFFER_MIN_ABOVE_MAX' })
  })
})

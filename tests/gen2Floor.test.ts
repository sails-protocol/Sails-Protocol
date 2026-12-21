// Gen-2 amount floor: the smallest escrow every spend path can still pay at the current fee estimate raised by the
// margin, the exact integer fee rule it shares with the spend plan, and the one cached fee reading (refresh, maximum
// age, stale). Test keys only (software accounts of fixed test seeds); no network.
import * as bitcoin from 'bitcoinjs-lib'
import * as ecc from '@bitcoinerlab/secp256k1'
import { HDKey } from '@scure/bip32'
import {
  buildGen2Policy, gen2EscrowFromPolicy, gen2SpendFee, gen2FeeSats, gen2BreakEvenFeeRate, gen2PathVsizeBound, gen2MinimumAmountSats,
  Gen2FeeRefusal, GEN2_MAX_FEE_RATE_SAT_PER_VB, GEN2_MAX_FEE_PROPORTION_BPS, GEN2_MAX_DUST_SATS, type Gen2SpendPath,
} from '../src/modules/open-settlement/gen2-btc'
import { gen2AccountPath } from '../packages/sails-sdk/src/modules/gen2-signer'

bitcoin.initEccLib(ecc)

let mockConfig: any
jest.mock('../src/config', () => ({ get config() { return mockConfig } }))
jest.mock('../src/common/database', () => ({ prisma: {} }))
let feeReads = 0
let feeRead: () => Promise<number>
jest.mock('../src/modules/open-settlement/multisig.provider', () => ({ fetchFeeRateSatsPerVByte: () => { feeReads++; return feeRead() } }))

import { gen2FeeEstimate, gen2MinimumAmount, assertGen2AmountViable, resetGen2FeeEstimateCache } from '../src/modules/open-settlement/gen2-floor'
import { GEN2_MINIMUM_FEE_MARGIN_BPS, GEN2_FEE_ESTIMATE_REFRESH_MS, GEN2_FEE_ESTIMATE_MAX_AGE_MS } from '../src/modules/open-settlement/gen2-gate'

const ESCROW_ID = 'bd8b6483-5a94-494f-8d48-fc5e951c12ea'
const ROLES = ['BUYER', 'SELLER', 'ARBITER_1', 'ARBITER_2', 'ARBITER_3'] as const
const TPUB = { private: 0x04358394, public: 0x043587cf }
const SOFT = ROLES.map((role, i) => HDKey.fromMasterSeed(new Uint8Array(32).fill(i + 1), TPUB).derive(gen2AccountPath('regtest', role, ESCROW_ID)))
const policy = buildGen2Policy({ buyer: SOFT[0].publicExtendedKey, seller: SOFT[1].publicExtendedKey, arbiters: [SOFT[2].publicExtendedKey, SOFT[3].publicExtendedKey, SOFT[4].publicExtendedKey] }, 'regtest')
const escrow = gen2EscrowFromPolicy(policy, 'regtest')
const FUNDED = 'ab'.repeat(32)
const PATHS: Gen2SpendPath[] = ['BILATERAL', 'BUYER_WITH_QUORUM', 'SELLER_WITH_QUORUM']
const regtest = bitcoin.networks.regtest
const pub = SOFT[0].deriveChild(0).deriveChild(0).publicKey!
// One destination of each accepted kind: the largest script (P2TR, 34 bytes), P2WPKH, and P2PKH (the highest dust).
const P2TR = escrow.address
const P2WPKH = bitcoin.payments.p2wpkh({ pubkey: pub, network: regtest }).address!
const P2PKH = bitcoin.payments.p2pkh({ pubkey: pub, network: regtest }).address!

/** The plan's own fee for `amountSats` on `path` to `address` at `rate`, under the pilot caps; throws its refusal. */
const planFee = (amountSats: bigint, path: Gen2SpendPath, address: string, rate: number) =>
  gen2SpendFee(policy, 'regtest', { funded: { txid: FUNDED, vout: 1, amountSats }, path, address, maxFeeRateSatPerVb: GEN2_MAX_FEE_RATE_SAT_PER_VB, maxFeeProportionBps: GEN2_MAX_FEE_PROPORTION_BPS, feeRateSatPerVb: rate })

beforeEach(() => {
  mockConfig = { features: { gen2TaprootEscrow: true }, multisig: { network: 'regtest' } }
  resetGen2FeeEstimateCache()
  feeReads = 0
  feeRead = async () => 2.01
})

describe("gen-2 fee arithmetic: integers only, one rule for the plan and the floor", () => {
  it("ceil(rate x vsize) is exact where a float product is not, and the margin multiplies the rate", () => {
    expect(Math.ceil(1.1 * 100)).toBe(111) // the float product 110.00000000000001
    expect(gen2FeeSats(1.1, 100)).toBe(110n)
    expect(gen2FeeSats(2.01, 150)).toBe(302n) // 301.5 rounds up
    expect(gen2FeeSats(2.01, 150, 10000)).toBe(603n) // twice the rate: 603
    expect(gen2FeeSats(2.01, 150, 5000)).toBe(gen2FeeSats(3.015, 150))
  })

  it("the size bound before any policy is the plan's own size for the largest destination script, on every path", () => {
    for (const path of PATHS) expect(planFee(10_000_000n, path, P2TR, 1)).toBe(BigInt(gen2PathVsizeBound(path)))
    // A smaller destination script never makes a larger spend.
    for (const path of PATHS) for (const a of [P2WPKH, P2PKH]) expect(planFee(10_000_000n, path, a, 1)).toBeLessThanOrEqual(BigInt(gen2PathVsizeBound(path)))
  })
})

describe("gen-2 minimum amount: the worst path at the raised rate", () => {
  it("is the largest per-path minimum; at it every path pays every accepted destination, one sat below the worst path refuses", () => {
    const m = gen2MinimumAmountSats(2.01, 10000)
    expect(m.worstPath).not.toBe('BILATERAL') // the quorum leaves are larger
    expect(m.minAmountSats).toBe(m.perPath[m.worstPath].minAmountSats)
    for (const path of PATHS) {
      const fee = gen2FeeSats(2.01, gen2PathVsizeBound(path), 10000)
      expect(m.perPath[path].minAmountSats).toBe([fee * 20n, fee + GEN2_MAX_DUST_SATS].reduce((a, b) => (a > b ? a : b)))
      for (const a of [P2TR, P2WPKH, P2PKH]) expect(() => planFee(m.minAmountSats, path, a, 4.02)).not.toThrow()
    }
    expect(() => planFee(m.minAmountSats - 1n, m.worstPath, P2TR, 4.02)).toThrow(expect.objectContaining({ code: 'GEN2_FEE_TOO_HIGH_FOR_AMOUNT' }))
  })

  it("the margin is applied: the floor at R with 100% margin is the floor at 2R without it, and above the floor at R", () => {
    expect(gen2MinimumAmountSats(2.01, 10000).minAmountSats).toBe(gen2MinimumAmountSats(4.02, 0).minAmountSats)
    expect(gen2MinimumAmountSats(2.01, 10000).minAmountSats).toBeGreaterThan(gen2MinimumAmountSats(2.01, 0).minAmountSats)
    // A future collection output (not active, 0 by default): one more output in every path's size and one more dust share.
    expect(gen2MinimumAmountSats(2.01, 10000)).toEqual(gen2MinimumAmountSats(2.01, 10000, 0))
    const withCollection = gen2MinimumAmountSats(2.01, 10000, 1)
    expect(withCollection.perPath.BILATERAL.vsize).toBe(gen2PathVsizeBound('BILATERAL') + 43)
    expect(withCollection.minAmountSats).toBeGreaterThan(gen2MinimumAmountSats(2.01, 10000).minAmountSats)
  })

  it("a rate above 25 sat/vB, or no usable rate, is refused with its own code; the cap is checked on the raw rate", () => {
    expect(() => gen2MinimumAmountSats(25.00000001, 0)).toThrow(expect.objectContaining({ code: 'GEN2_FEE_RATE_ABOVE_CAP' }))
    // The floor's refusal keeps its own figures: the rate and its cap only (its contract does not change).
    let floorRefusal: any
    try { gen2MinimumAmountSats(26, 0) } catch (e) { floorRefusal = e }
    expect(floorRefusal.details).not.toHaveProperty('maxFeeProportionBps')
    expect(floorRefusal.details).toMatchObject({ feeRateSatPerVb: 26, maxFeeRateSatPerVb: 25 })
    expect(() => gen2MinimumAmountSats(20, 10000)).not.toThrow() // 40 sat/vB after the margin: the raw 20 is under the cap
    for (const r of [0, -1, NaN, Infinity]) expect(() => gen2MinimumAmountSats(r, 0)).toThrow(expect.objectContaining({ code: 'GEN2_FEE_ESTIMATE_UNAVAILABLE' }))
    expect(GEN2_MAX_FEE_RATE_SAT_PER_VB).toBe(25)
    expect(GEN2_MAX_FEE_PROPORTION_BPS).toBe(500)
  })
})

describe("gen-2 spend fee refusals: their code, their figures and the break-even rate", () => {
  it("5,000 sats at 2 sat/vB is above 5%: the plan passes at the break-even rate and refuses just above it", () => {
    let err: unknown
    try { planFee(5000n, 'BILATERAL', P2WPKH, 2) } catch (e) { err = e }
    expect(err).toBeInstanceOf(Gen2FeeRefusal)
    const d = (err as Gen2FeeRefusal).details
    expect((err as Gen2FeeRefusal).code).toBe('GEN2_FEE_TOO_HIGH_FOR_AMOUNT')
    expect(d).toMatchObject({ feeRateSatPerVb: 2, maxFeeRateSatPerVb: 25, maxFeeProportionBps: 500, amountSats: '5000', neverFits: false })
    const be = d.breakEvenFeeRateSatPerVb!
    expect(be).toBeLessThan(2)
    expect(be).toBe(gen2BreakEvenFeeRate(5000n, d.vsize!, 294n))
    expect(planFee(5000n, 'BILATERAL', P2WPKH, be) * 10_000n).toBeLessThanOrEqual(5000n * 500n)
    expect(() => planFee(5000n, 'BILATERAL', P2WPKH, Number((be + 1e-8).toFixed(8)))).toThrow(expect.objectContaining({ code: 'GEN2_FEE_TOO_HIGH_FOR_AMOUNT' }))
  })

  it("an amount whose 5% cannot pay even 1 sat/vB never fits: no break-even number, neverFits", () => {
    let err: Gen2FeeRefusal | undefined
    try { planFee(1000n, 'BILATERAL', P2WPKH, 1) } catch (e) { err = e as Gen2FeeRefusal }
    expect(err?.details).toMatchObject({ breakEvenFeeRateSatPerVb: null, neverFits: true })
    expect(gen2BreakEvenFeeRate(1000n, 150, 294n)).toBeNull()
  })

  it("each cause has its own code: no estimate, a rate above the cap, an output below dust", () => {
    expect(() => planFee(100_000n, 'BILATERAL', P2WPKH, NaN)).toThrow(expect.objectContaining({ code: 'GEN2_FEE_ESTIMATE_UNAVAILABLE' }))
    expect(() => planFee(100_000n, 'BILATERAL', P2WPKH, 26)).toThrow(expect.objectContaining({ code: 'GEN2_FEE_RATE_ABOVE_CAP' }))
    // Without the share cap, a fee that leaves less than dust is its own refusal.
    expect(() => gen2SpendFee(policy, 'regtest', { funded: { txid: FUNDED, vout: 1, amountSats: 400n }, path: 'BILATERAL', address: P2WPKH, maxFeeRateSatPerVb: 25, feeRateSatPerVb: 1 })).toThrow(expect.objectContaining({ code: 'GEN2_OUTPUT_BELOW_DUST' }))
  })
})

describe("gen-2 fee reading: one cache, refreshed after the window, never used past the maximum age", () => {
  it("reuses a reading inside the refresh window and reads again after it", async () => {
    expect(await gen2FeeEstimate(0)).toMatchObject({ state: 'ok', rate: 2.01, fetchedAt: 0 })
    expect(await gen2FeeEstimate(59_000)).toMatchObject({ state: 'ok', fetchedAt: 0 })
    expect(feeReads).toBe(1)
    feeRead = async () => 3
    expect(await gen2FeeEstimate(61_000)).toMatchObject({ state: 'ok', rate: 3, fetchedAt: 61_000 })
    expect(feeReads).toBe(2)
  })

  it("a failed refresh keeps the reading up to 120 s; at 121 s it is stale, at the deposit address and at publication alike", async () => {
    await gen2FeeEstimate(0)
    feeRead = async () => { throw new Error('explorer down') }
    expect(await gen2FeeEstimate(119_000)).toMatchObject({ state: 'ok', rate: 2.01, fetchedAt: 0 })
    expect(await gen2FeeEstimate(121_000)).toEqual({ state: 'stale-estimate', fetchedAt: 0 })
    for (const code of ['GEN2_FEE_TOO_HIGH_FOR_AMOUNT', 'OFFER_BELOW_MINIMUM'] as const) {
      await expect(assertGen2AmountViable(10_000_000, code, 121_000)).rejects.toMatchObject({ statusCode: 503, code: 'GEN2_FEE_ESTIMATE_STALE' })
      await expect(assertGen2AmountViable(10_000_000, code, 119_000)).resolves.toBeUndefined()
    }
    expect((await gen2MinimumAmount(121_000)).state).toBe('stale-estimate')
    // The age counts from when the reading was taken, never from when the cache answered: served at 119 s, still fetchedAt 0.
    expect(await gen2MinimumAmount(119_000)).toMatchObject({ state: 'ok', fetchedAt: new Date(0).toISOString(), validUntil: new Date(120_000).toISOString(), serverTime: new Date(119_000).toISOString() })
    expect(await gen2MinimumAmount(121_000)).toMatchObject({ minAmount: null, fetchedAt: new Date(0).toISOString(), validUntil: new Date(120_000).toISOString() })
  })

  it("with no reading ever, no estimate: 503 GEN2_FEE_ESTIMATE_UNAVAILABLE, and the public minimum says so", async () => {
    feeRead = async () => { throw new Error('explorer down') }
    await expect(assertGen2AmountViable(10_000_000, 'OFFER_BELOW_MINIMUM', 0)).rejects.toMatchObject({ statusCode: 503, code: 'GEN2_FEE_ESTIMATE_UNAVAILABLE' })
    expect(await gen2MinimumAmount(0)).toMatchObject({ state: 'no-estimate', minAmount: null, fetchedAt: null })
  })
})

describe("gen-2 floor checks: the node's minimum in exact sats", () => {
  it("one sat below the minimum is refused with the caller's code and the figures; the minimum itself passes", async () => {
    const min = await gen2MinimumAmount(0)
    expect(min).toMatchObject({ asset: 'BTC', state: 'ok', serverTime: new Date(0).toISOString(), fetchedAt: new Date(0).toISOString(), chain: { feeRateSatPerVb: 2.01, marginBps: 10000, maxFeeRateSatPerVb: 25, maxFeeProportionBps: 500 } })
    const sats = Number((min.chain as { minAmountSats: string }).minAmountSats)
    expect(sats).toBe(Number(gen2MinimumAmountSats(2.01, 10000).minAmountSats))
    expect(min.minAmount).toBe((sats / 1e8).toFixed(8))
    await expect(assertGen2AmountViable(sats, 'OFFER_BELOW_MINIMUM', 0)).resolves.toBeUndefined()
    await expect(assertGen2AmountViable(sats - 1, 'OFFER_BELOW_MINIMUM', 0)).rejects.toMatchObject({ statusCode: 409, code: 'OFFER_BELOW_MINIMUM', details: [expect.objectContaining({ amountSats: String(sats - 1) })] })
    await expect(assertGen2AmountViable(sats - 1, 'GEN2_FEE_TOO_HIGH_FOR_AMOUNT', 0)).rejects.toMatchObject({ statusCode: 409, code: 'GEN2_FEE_TOO_HIGH_FOR_AMOUNT' })
  })

  it("a rate above the cap accepts no amount", async () => {
    feeRead = async () => 30
    await expect(assertGen2AmountViable(1e9, 'OFFER_BELOW_MINIMUM', 0)).rejects.toMatchObject({ statusCode: 409, code: 'GEN2_FEE_RATE_ABOVE_CAP' })
    expect((await gen2MinimumAmount(1)).state).toBe('fee-rate-above-cap')
  })

  it("the margin and the reading's windows are code constants (2x, 60 s, 120 s), never configuration; the node applies the margin", async () => {
    expect([GEN2_MINIMUM_FEE_MARGIN_BPS, GEN2_FEE_ESTIMATE_REFRESH_MS, GEN2_FEE_ESTIMATE_MAX_AGE_MS]).toEqual([10_000, 60_000, 120_000])
    expect(GEN2_FEE_ESTIMATE_REFRESH_MS).toBeLessThan(GEN2_FEE_ESTIMATE_MAX_AGE_MS) // refreshed before it may expire
    const min = await gen2MinimumAmount(0)
    expect((min.chain as { minAmountSats: string }).minAmountSats).toBe(gen2MinimumAmountSats(2.01, 10_000).minAmountSats.toString())
    expect((min.chain as { minAmountSats: string }).minAmountSats).not.toBe(gen2MinimumAmountSats(2.01, 0).minAmountSats.toString())
  })

  it("concurrent checks at the refresh boundary share one explorer read", async () => {
    let release!: (n: number) => void
    feeRead = () => new Promise<number>((r) => { release = r })
    const both = Promise.all([gen2FeeEstimate(0), gen2FeeEstimate(0), gen2MinimumAmount(0)])
    release(2.01)
    await both
    expect(feeReads).toBe(1)
  })
})

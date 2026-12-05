// The deposit total the UI shows (fundingInstruction.ts expectedFundingSats) must equal, in sats, the total the
// MULTISIG provider requires at lock (multisig.provider.ts requiredFundingSats = expectedSats(T) + maxFeeSats), which
// is also the expectedSats of a 409 FUNDING_AMOUNT_MISMATCH. The server side is restated with the same decimal library
// Prisma.Decimal is (decimal.js) and the same rounding; the last test reads the server source and fails if either
// formula changes there, so a drift on either side fails this file. (Importing fee-reserve-math directly needs a
// generated Prisma client.)
import { readFileSync } from 'fs'
import { join } from 'path'
import Decimal from 'decimal.js'
import { expectedFundingSats, satsToBtcString, type FundingEscrow } from '../packages/sails-ui/src/lib/fundingInstruction'

function serverRequiredFundingSats(e: FundingEscrow): number {
  const t = Math.round(parseFloat(e.lockedAmount) * 1e8) // provider expectedSats()
  const policyAware = !!e.feePolicyVersionId && e.snapshotProtocolFeeRate !== null && e.snapshotProtocolFeeRate !== undefined
  if (!policyAware || e.snapshotFeeCollectionWaivedPreFunding) return t
  // fee-reserve-math computeProtocolFee(): basis × rate floored to 8 dp; provider decimalBtcToSats(): × 1e8, toFixed(0)
  const fmax = new Decimal(e.lockedAmount).times(e.snapshotProtocolFeeRate!).toDecimalPlaces(8, Decimal.ROUND_DOWN)
  return t + Number(fmax.times(1e8).toFixed(0))
}

const escrow = (lockedAmount: string, rate: string | null, waived: boolean | null = false): FundingEscrow => ({
  type: 'MULTISIG', status: 'CREATED', asset: 'BTC', lockedAmount, multisigAddr: 'tb1qexample',
  txLockId: null, txLockVout: null, fundedAmount: null,
  feePolicyVersionId: rate === null ? null : 'policy-1', snapshotProtocolFeeRate: rate, snapshotFeeCollectionWaivedPreFunding: waived,
})

describe("deposit total parity: UI expectedFundingSats == provider requiredFundingSats", () => {
  const vectors: Array<[string, string]> = [
    ['0.001', '0.004'], ['0.01', '0.005'], ['0.00123457', '0.0037'], ['1.23456789', '0.0025'],
    ['0.00010001', '0.00999'], ['21', '0.001'], ['0.5', '0'],
  ]
  it.each(vectors)("policy escrow T=%s rate=%s: exact T + Fmax, same sats as the server", (t, rate) => {
    const e = escrow(t, rate)
    expect(expectedFundingSats(e)).toBe(BigInt(serverRequiredFundingSats(e)))
  })

  it("0.001 BTC at 0.004 is 100 400 sats, shown as 0.001004", () => {
    const total = expectedFundingSats(escrow('0.001', '0.004'))
    expect(total).toBe(100_400n)
    expect(satsToBtcString(total!)).toBe('0.001004')
  })

  it("waived before funding: the total is T, same as the server", () => {
    const e = escrow('0.01', '0.005', true)
    expect(expectedFundingSats(e)).toBe(1_000_000n)
    expect(serverRequiredFundingSats(e)).toBe(1_000_000)
  })

  it("no policy: no exact total (the rule is at least T), and the server's minimum is T", () => {
    const e = escrow('0.01', null)
    expect(expectedFundingSats(e)).toBeNull()
    expect(serverRequiredFundingSats(e)).toBe(1_000_000)
  })

  it("formats sats as BTC exactly", () => {
    expect(satsToBtcString(0n)).toBe('0')
    expect(satsToBtcString(1n)).toBe('0.00000001')
    expect(satsToBtcString(100_000_000n)).toBe('1')
    expect(satsToBtcString(2_100_000_000_000_000n)).toBe('21000000')
    expect(satsToBtcString(123_456_789n)).toBe('1.23456789')
  })

  it("the server formulas restated above are still the server's", () => {
    const math = readFileSync(join(__dirname, '..', 'src', 'modules', 'open-settlement', 'fee-reserve-math.ts'), 'utf8')
    expect(math).toContain('return new Prisma.Decimal(basisAmount).times(rate).toDecimalPlaces(8, Prisma.Decimal.ROUND_DOWN)')
    expect(math).toMatch(/export function computeMaxProtocolFee\([^)]*\): Prisma\.Decimal \{\s*return computeProtocolFee\(lockedAmount, rate\)/)
    const provider = readFileSync(join(__dirname, '..', 'src', 'modules', 'open-settlement', 'multisig.provider.ts'), 'utf8')
    expect(provider).toContain('return Math.round(parseFloat(lockedAmount) * 1e8)')
    expect(provider).toContain('return Number(amount.times(1e8).toFixed(0))')
    expect(provider).toContain('return this.expectedSats(escrow.lockedAmount) + this.maxFeeSats(escrow)')
    expect(provider).toContain('if (escrow.snapshotFeeCollectionWaivedPreFunding) return 0')
  })
})

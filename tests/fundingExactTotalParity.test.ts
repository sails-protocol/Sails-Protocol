// The deposit total the UI shows (fundingInstruction.ts expectedFundingSats) must equal, in sats, the total the
// MULTISIG provider requires at lock (multisig.provider.ts requiredFundingSats = expectedSats(T) + maxFeeSats), which
// is also the expectedSats of a 409 FUNDING_AMOUNT_MISMATCH. Fmax and the BTC -> sats conversion come from the
// server's own fee-reserve-math and btc-amount, which the provider uses (imported, needs the generated Prisma
// client, as in CI); only the provider's private policy check is restated below.
import { computeMaxProtocolFee } from '../src/modules/open-settlement/fee-reserve-math'
import { btcDecimalToSats } from '../src/modules/open-settlement/btc-amount'
import { expectedFundingSats, satsToBtcString, type FundingEscrow } from '../packages/sails-ui/src/lib/fundingInstruction'

function serverRequiredFundingSats(e: FundingEscrow): number {
  // Since #864 the provider requires EXACTLY requiredFundingSats for every MULTISIG escrow, with or without a policy.
  const t = btcDecimalToSats(e.lockedAmount) // provider expectedSats()
  const policyAware = !!e.feePolicyVersionId && e.snapshotProtocolFeeRate !== null && e.snapshotProtocolFeeRate !== undefined
  if (!policyAware || e.snapshotFeeCollectionWaivedPreFunding) return t // provider maxFeeSats(): 0
  return t + btcDecimalToSats(computeMaxProtocolFee(e.lockedAmount, e.snapshotProtocolFeeRate!)) // provider decimalBtcToSats()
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

  it("no policy (since #864): the exact total is T, same sats as the server", () => {
    const e = escrow('0.01', null)
    expect(expectedFundingSats(e)).toBe(1_000_000n)
    expect(serverRequiredFundingSats(e)).toBe(1_000_000)
  })

  it("formats sats as BTC exactly", () => {
    expect(satsToBtcString(0n)).toBe('0')
    expect(satsToBtcString(1n)).toBe('0.00000001')
    expect(satsToBtcString(100_000_000n)).toBe('1')
    expect(satsToBtcString(2_100_000_000_000_000n)).toBe('21000000')
    expect(satsToBtcString(123_456_789n)).toBe('1.23456789')
  })
})

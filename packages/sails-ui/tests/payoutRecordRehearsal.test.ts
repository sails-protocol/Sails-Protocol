// The rehearsal build (regtest, no HOLD) is the only one that records a signed payout destination.
jest.mock('../src/lib/releaseProfile', () => jest.requireActual('../rehearsal/releaseProfile'))

import { generateEscrowKeypair, signPayoutDestination, verifyPayoutDestination } from '@satsails/p2p-trading-sdk'
import { canRecordPayout, payoutAddressFits, payoutRecordFields } from '../src/lib/payoutRecord'

const REGTEST = 'bcrt1qft5p2uhsdcdc3l2ua4ap5qqfg4pjaqlp250x7us7a8qqhrxrxfsqseac85'
const TESTNET = 'tb1qft5p2uhsdcdc3l2ua4ap5qqfg4pjaqlp250x7us7a8qqhrxrxfsqaqh7jw'
const MAINNET = 'bc1qft5p2uhsdcdc3l2ua4ap5qqfg4pjaqlp250x7us7a8qqhrxrxfsq2gp3gp'
const escrow = { id: 'e1', commitmentPair: { commitmentDigest: 'c'.repeat(64) } }

describe('payout record in the rehearsal build', () => {
  it("builds the record for the typed address, and its signature verifies under the escrow key", () => {
    expect(canRecordPayout()).toBe(true)
    const fields = payoutRecordFields(escrow, 'seller', REGTEST)
    expect(fields).toEqual({ commitmentDigest: 'c'.repeat(64), escrowId: 'e1', role: 'SELLER', destination: REGTEST, network: 'regtest' })
    const key = generateEscrowKeypair()
    expect(verifyPayoutDestination(fields, signPayoutDestination(fields, key.privateKey), key.publicKeyHex)).toBe(true)
  })

  it.each([MAINNET, TESTNET, REGTEST.slice(0, -1) + 'q', 'bcrt1qexample', ''])("refuses %p, which is not a regtest address", (address) => {
    expect(payoutAddressFits(address)).toBe(false)
    expect(() => payoutRecordFields(escrow, 'buyer', address)).toThrow('not a regtest address')
  })

  it("refuses an escrow with no commitment to bind to", () => {
    expect(() => payoutRecordFields({ id: 'e1', commitmentPair: null }, 'buyer', REGTEST)).toThrow('no commitment')
  })
})

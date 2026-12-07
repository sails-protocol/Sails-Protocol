import { canRecordPayout, payoutRecordFields, payoutRecordPending } from '../src/lib/payoutRecord'

const base = { type: 'MULTISIG', payoutRecordsRequired: true, payoutDestinations: [], multisigAddr: null } as any
const record = (role: 'BUYER' | 'SELLER') => ({ role })

describe('payoutRecordPending', () => {
  it("asks for the viewer's own record first, then for the counterparty's", () => {
    expect(payoutRecordPending(base, 'buyer')).toBe('mine')
    expect(payoutRecordPending({ ...base, payoutDestinations: [record('SELLER')] }, 'buyer')).toBe('mine')
    expect(payoutRecordPending({ ...base, payoutDestinations: [record('SELLER')] }, 'seller')).toBe('counterparty')
  })

  it("says nothing when the rule does not apply or is already met", () => {
    expect(payoutRecordPending({ ...base, payoutDestinations: [record('BUYER'), record('SELLER')] }, 'buyer')).toBeNull()
    expect(payoutRecordPending({ ...base, multisigAddr: 'bcrt1qexample' }, 'seller')).toBeNull()
    expect(payoutRecordPending({ ...base, payoutRecordsRequired: false }, 'seller')).toBeNull()
    expect(payoutRecordPending({ ...base, type: 'MOCK' }, 'seller')).toBeNull()
    expect(payoutRecordPending(base, 'other')).toBeNull()
    expect(payoutRecordPending(null, 'buyer')).toBeNull()
  })
})

describe('payout record in the release build', () => {
  it("cannot record or sign a destination while signing is on HOLD", () => {
    expect(canRecordPayout()).toBe(false)
    expect(() => payoutRecordFields({ id: 'e1', commitmentPair: { commitmentDigest: 'ab' } }, 'buyer', 'bcrt1qft5p2uhsdcdc3l2ua4ap5qqfg4pjaqlp250x7us7a8qqhrxrxfsqseac85')).toThrow('does not record')
  })
})

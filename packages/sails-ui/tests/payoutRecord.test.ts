import { canRecordPayout, payoutRecordPending, submitPayoutRecord } from '../src/lib/payoutRecord'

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
  it("never loads the key, signs or declares the capability profile while signing is on HOLD", async () => {
    expect(canRecordPayout()).toBe(false)
    const loadKey = jest.fn()
    const submitKey = jest.fn()
    const escrow = { id: 'e1', commitmentPair: { commitmentDigest: 'ab' } }
    await expect(submitPayoutRecord({ escrow, role: 'buyer', destination: 'bcrt1qft5p2uhsdcdc3l2ua4ap5qqfg4pjaqlp250x7us7a8qqhrxrxfsqseac85', loadKey, submitKey })).rejects.toThrow('does not record')
    expect(loadKey).not.toHaveBeenCalled()
    expect(submitKey).not.toHaveBeenCalled()
  })
})

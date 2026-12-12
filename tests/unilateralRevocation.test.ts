/**
 * #403 (CTO option a) - a simple cancellation is possible only while the protocol can prove no funds can exist.
 * Pure predicate over a fake transaction; the PostgreSQL proof is in tests/integration/tradeProjectionMonotonicity.test.ts.
 */
import { unilateralRevocationBlocker } from '../src/modules/open-settlement/unilateral-revocation'

const tx = (attempts: Array<{ status: string }> = []) =>
  ({ wdkTransferAttempt: { findMany: jest.fn().mockResolvedValue(attempts) } }) as never
const escrow = (over: Record<string, unknown>) => ({ id: 'e1', type: 'MOCK', status: 'CREATED', multisigAddr: null, ...over }) as never

describe('unilateralRevocationBlocker', () => {
  it('allows cancelling while the escrow is CREATED and no deposit address exists', async () => {
    for (const type of ['MOCK', 'MULTISIG', 'LIGHTNING_HODL']) {
      expect(await unilateralRevocationBlocker(tx(), escrow({ type }))).toBeNull()
    }
  })

  it.each(['MULTISIG', 'LIGHTNING_HODL'])('refuses %s once the deposit address is persisted, even when CREATED (it can be funded unseen)', async (type) => {
    expect(await unilateralRevocationBlocker(tx(), escrow({ type, multisigAddr: 'bcrt1qexample' }))).toMatch(/funding address/)
  })

  it.each(['FUNDS_LOCKED', 'PAYMENT_PENDING', 'EXPIRED', 'DISPUTED', 'COMPLETED'])('refuses any escrow status other than CREATED: %s (an expired deadline proves nothing about funds)', async (status) => {
    expect(await unilateralRevocationBlocker(tx(), escrow({ status }))).toMatch(new RegExp(status))
  })

  it('WDK: a transfer attempt that may have moved funds refuses; only never-submitted states allow', async () => {
    const e = escrow({ type: 'WDK_USDT_EVM' })
    expect(await unilateralRevocationBlocker(tx([{ status: 'PREPARED' }, { status: 'FAILED_BEFORE_SUBMISSION' }, { status: 'REVERTED' }]), e)).toBeNull()
    for (const status of ['SUBMISSION_UNKNOWN', 'SUBMITTED', 'CONFIRMED']) {
      expect(await unilateralRevocationBlocker(tx([{ status: 'REVERTED' }, { status }]), e)).toMatch(new RegExp(status))
    }
  })

  it('an unknown rail fails closed', async () => {
    expect(await unilateralRevocationBlocker(tx(), escrow({ type: 'SOMETHING_NEW' }))).toMatch(/no proof that it is unfunded/)
  })
})

const findMany = jest.fn()
const findRecipient = jest.fn()
jest.mock('../src/common/database', () => ({ prisma: { entitlementLedgerEntry: { findMany }, distributionRecipient: { findFirst: findRecipient } } }))
jest.mock('../src/config', () => ({ config: { multisig: { network: 'regtest' } } }))
jest.mock('../src/modules/open-settlement/entitlement-allocation.service', () => ({ nativeUnitDecimalsFor: () => 8 }))

import { getFeeStatement } from '../src/modules/open-settlement/fee-statement.service'

const row = (id: string, over: Record<string, unknown> = {}, obligation: Record<string, unknown> = {}) => ({
  id,
  createdAt: new Date('2026-12-05T00:00:00Z'),
  kind: 'ALLOCATION',
  amount: { toFixed: () => '12.3' },
  asset: 'BTC',
  rail: 'MULTISIG',
  feeObligationId: `ob-${id}`,
  confirmationEvidenceId: 'conf',
  reversedBy: [],
  feeObligation: { collectionStatus: 'COLLECTED', evidence: [{ id: 'conf' }], feePolicyVersion: { requiredConfirmations: 6 }, ...obligation },
  ...over,
})
const page = { limit: 20, offset: 0 }

it('reads only the caller\'s own recipient rows', async () => {
  findMany.mockResolvedValue([])
  findRecipient.mockResolvedValue({ id: 'r' })
  await getFeeStatement('me', page)
  expect(findMany.mock.calls[0][0].where).toEqual({ recipient: { identityKey: 'me' } })
})

it('reports network, confirmations and an unsent payout as null, not zero', async () => {
  findMany.mockResolvedValue([row('a')])
  const entries = (await getFeeStatement('me', page)).entries!
  expect(entries[0]).toMatchObject({
    amount: '12.3', network: 'regtest', status: 'RECEIVABLE', txid: null, batch: null,
    confirmations: { current: null, required: 6 }, origin: { rail: 'MULTISIG', feeObligationId: 'ob-a' },
  })
})

it('never shows a reversed or reorged line as receivable', async () => {
  findMany.mockResolvedValue([
    row('reversed', { reversedBy: [{ id: 'r' }] }),
    row('reversal', { kind: 'REVERSAL' }),
    row('reorged', {}, { collectionStatus: 'IN_PROGRESS' }),
    row('superseded', {}, { evidence: [{ id: 'newer' }] }),
  ])
  const entries = (await getFeeStatement('me', page)).entries!
  expect(entries.map((e) => e.status)).toEqual(['REVERSED', 'REVERSED', 'UNDER_REVIEW', 'UNDER_REVIEW'])
})

it('lets a read failure throw instead of answering an empty statement', async () => {
  findMany.mockRejectedValue(new Error('db down'))
  await expect(getFeeStatement('me', page)).rejects.toThrow('db down')
})

it('says there is no recipient instead of answering an empty statement', async () => {
  findMany.mockResolvedValue([])
  findRecipient.mockResolvedValue(null)
  expect(await getFeeStatement('me', page)).toEqual({ state: 'NO_RECIPIENT', entries: null, limit: 20, offset: 0 })
  expect(findRecipient.mock.lastCall![0].where).toEqual({ identityKey: 'me' })
})

it('answers OK with an empty list for a registered recipient with no lines', async () => {
  findMany.mockResolvedValue([])
  findRecipient.mockResolvedValue({ id: 'r' })
  expect(await getFeeStatement('me', page)).toEqual({ state: 'OK', entries: [], limit: 20, offset: 0 })
})

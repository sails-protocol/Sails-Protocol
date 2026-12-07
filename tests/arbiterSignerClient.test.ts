// The decision the node sends to the external arbiter signer is rebuilt from the stored Dispute row and its escrow's
// funding outpoint. The signer verifies the authority's signature over it, so it must be byte-identical to what the
// authority signed. Only a version 2 decision is sent (no fallback to v1).
export {}
import nacl from 'tweetnacl'
import { signAuthorityDecision, verifyAuthorityDecisionSignature, type AuthorityDecisionPayload } from '../src/modules/open-settlement/arbitration-authority'

const mockFindUnique = jest.fn()
const mockKeys = jest.fn()
const mockRecords = jest.fn()
const mockEscrow = jest.fn()
const mockPolicy = jest.fn()
jest.mock('../src/common/database', () => ({ prisma: {
  dispute: { findUnique: (args: unknown) => mockFindUnique(args) },
  escrow: { findUnique: (args: unknown) => mockEscrow(args) },
  feePolicyVersion: { findUnique: (args: unknown) => mockPolicy(args) },
  escrowParticipantKey: { findMany: (args: unknown) => mockKeys(args) },
  escrowPayoutDestination: { findMany: (args: unknown) => mockRecords(args) },
} }))

import { Prisma } from '@prisma/client'
import { loadCommittedFeeTerms, loadPayoutRecords, loadSignedRulingDecision } from '../src/modules/open-settlement/arbiter-signer-client'
import { feePolicyDigest } from '../src/modules/open-p2p/trade-commitment'

const authority = nacl.sign.keyPair()
const TXID = 'cd'.repeat(32)
const OUTPOINT = `${TXID}:1`
const signed = (issuedAt: string, over: Partial<AuthorityDecisionPayload> = {}) => {
  const payload: AuthorityDecisionPayload = { disputeId: 'd1', escrowId: 'e1', appealRound: 0, authorityId: 'arb-1', outcome: 'RELEASE', buyerBps: null, issuedAt, version: 2, outpoint: OUTPOINT, ...over }
  return { payload, signature: signAuthorityDecision(payload, authority.secretKey) }
}
// What resolveDispute() stores: the issuedAt string as a Date.
const storedRow = (issuedAt: string, signature: string, over: Record<string, unknown> = {}) => ({
  id: 'd1', escrowId: 'e1', appealRound: 0, arbiterId: 'arb-1', ruling: 'RELEASE', authoritySignature: signature,
  authorityIssuedAt: new Date(issuedAt), authorityBuyerBps: null, authorityDecisionVersion: 2, escrow: { txLockId: TXID, txLockVout: 1 }, ...over,
})
const verifies = (d: Awaited<ReturnType<typeof loadSignedRulingDecision>>) => {
  const { signature, ...payload } = d
  return verifyAuthorityDecisionSignature(payload, signature, Buffer.from(authority.publicKey).toString('hex'))
}

beforeEach(() => jest.clearAllMocks())

describe("loadSignedRulingDecision rebuilds exactly what the authority signed", () => {
  it("a canonical issuedAt (toISOString form) round-trips: the signer's check passes", async () => {
    const { signature } = signed('2026-12-05T10:20:30.123Z')
    mockFindUnique.mockResolvedValue(storedRow('2026-12-05T10:20:30.123Z', signature))
    const d = await loadSignedRulingDecision('d1')
    expect(d.issuedAt).toBe('2026-12-05T10:20:30.123Z')
    expect(verifies(d)).toBe(true)
  })

  it("a SPLIT carries the stored buyerBps; other outcomes carry null", async () => {
    const { signature } = signed('2026-12-05T10:20:30.123Z', { outcome: 'SPLIT', buyerBps: 2500 })
    mockFindUnique.mockResolvedValue(storedRow('2026-12-05T10:20:30.123Z', signature, { ruling: 'SPLIT', authorityBuyerBps: 2500 }))
    expect(verifies(await loadSignedRulingDecision('d1'))).toBe(true)
  })

  it("the decision names the escrow's funding outpoint, as version 2", async () => {
    const { signature } = signed('2026-12-05T10:20:30.123Z')
    mockFindUnique.mockResolvedValue(storedRow('2026-12-05T10:20:30.123Z', signature))
    const d = await loadSignedRulingDecision('d1')
    expect(d.version).toBe(2)
    expect(d.outpoint).toBe(OUTPOINT)
  })

  it("D5: if a reorg changed the escrow's funding outpoint after the ruling, the rebuilt decision no longer verifies (fail closed)", async () => {
    const { signature } = signed('2026-12-05T10:20:30.123Z')
    mockFindUnique.mockResolvedValue(storedRow('2026-12-05T10:20:30.123Z', signature, { escrow: { txLockId: 'ef'.repeat(32), txLockVout: 0 } }))
    expect(verifies(await loadSignedRulingDecision('d1'))).toBe(false)
  })

  it.each([
    ["a version 1 decision (D5: no fallback)", { authorityDecisionVersion: null }],
    ["an escrow with no funding outpoint", { escrow: { txLockId: null, txLockVout: null } }],
    ["an escrow with no funding vout", { escrow: { txLockId: TXID, txLockVout: null } }],
  ])("%s: refused, the signer is not asked", async (_label, over) => {
    mockFindUnique.mockResolvedValue({ ...storedRow('2026-12-05T10:20:30.123Z', 'sig'), ...over })
    await expect(loadSignedRulingDecision('d1')).rejects.toThrow('no authority decision v2')
  })

  it.each([
    ["no ruling", { ruling: null }],
    ["no authority signature", { authoritySignature: null }],
    ["no issuedAt", { authorityIssuedAt: null }],
  ])("%s: refused, the signer is not asked", async (_label, over) => {
    mockFindUnique.mockResolvedValue({ ...storedRow('2026-12-05T10:20:30.123Z', 'sig'), ...over })
    await expect(loadSignedRulingDecision('d1')).rejects.toThrow('no complete signed authority decision')
  })
})

describe("loadPayoutRecords sends the records of the escrow's current buyer and seller keys", () => {
  const BUYER = '02' + '11'.repeat(32)
  const SELLER = '03' + '22'.repeat(32)
  const row = (role: string, signerPubkey: string) => ({ commitmentDigest: 'ab'.repeat(32), escrowId: 'e1', role, destination: `dest-${role}`, network: 'testnet', signerPubkey, signature: 'ff'.repeat(64) })

  it("queries the records by role and current key and returns both", async () => {
    mockKeys.mockResolvedValue([{ role: 'buyer', pubkey: BUYER.toUpperCase() }, { role: 'seller', pubkey: SELLER }])
    mockRecords.mockResolvedValue([row('BUYER', BUYER), row('SELLER', SELLER)])
    const records = await loadPayoutRecords('e1')
    expect(records.map((r) => r.role)).toEqual(['BUYER', 'SELLER'])
    expect(mockRecords).toHaveBeenCalledWith({ where: { escrowId: 'e1', OR: [{ role: 'BUYER', signerPubkey: BUYER }, { role: 'SELLER', signerPubkey: SELLER }] } })
  })

  it("a missing record: refused (PAYOUT_DESTINATION_REQUIRED), the signer is not asked", async () => {
    mockKeys.mockResolvedValue([{ role: 'buyer', pubkey: BUYER }, { role: 'seller', pubkey: SELLER }])
    mockRecords.mockResolvedValue([row('BUYER', BUYER)])
    await expect(loadPayoutRecords('e1')).rejects.toMatchObject({ code: 'PAYOUT_DESTINATION_REQUIRED' })
  })

  it("an incomplete key set: refused", async () => {
    mockKeys.mockResolvedValue([{ role: 'buyer', pubkey: BUYER }])
    await expect(loadPayoutRecords('e1')).rejects.toThrow('no complete key set')
  })
})

describe("loadCommittedFeeTerms sends the pair's trade commitment and the fee policy version it names", () => {
  const TRADE = { amount: '0.00100000', feePolicyVersionId: 'p1' }
  const row = { protocolFeeRate: new Prisma.Decimal('0.01000000'), payerModel: 'SELLER_PAYS', economicBasis: 'SELLER_DELIVERED_VALUE', requiredConfirmations: 1, smallTradeRule: null, status: 'RETIRED' }

  it("the stored commitment, and the policy in its digest form, even when retired since", async () => {
    mockEscrow.mockResolvedValue({ commitmentPair: { trade: TRADE, feePolicyVersionId: 'p1' } })
    mockPolicy.mockResolvedValue(row)
    const terms = await loadCommittedFeeTerms('e1')
    expect(terms.commitment).toBe(TRADE)
    expect(terms.feePolicy).toEqual({ protocolFeeRate: '0.01', payerModel: 'SELLER_PAYS', economicBasis: 'SELLER_DELIVERED_VALUE', requiredConfirmations: 1, smallTradeRule: null })
    expect(feePolicyDigest(terms.feePolicy)).not.toBeNull()
    expect(mockPolicy).toHaveBeenCalledWith({ where: { id: 'p1' } })
  })

  it.each([
    ["an escrow with no commitment pair", { commitmentPair: null }, row],
    ["a pair whose fee policy version is missing", { commitmentPair: { trade: TRADE, feePolicyVersionId: 'p1' } }, null],
  ])("%s: refused, the signer is not asked", async (_label, escrow, policy) => {
    mockEscrow.mockResolvedValue(escrow)
    mockPolicy.mockResolvedValue(policy)
    await expect(loadCommittedFeeTerms('e1')).rejects.toThrow('no committed fee terms')
  })
})

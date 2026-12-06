// The decision the node sends to the external arbiter signer is rebuilt from the stored Dispute row. The signer
// verifies the authority's signature over it, so it must be byte-identical to what the authority signed.
export {}
import nacl from 'tweetnacl'
import { signAuthorityDecision, verifyAuthorityDecisionSignature, type AuthorityDecisionPayload } from '../src/modules/open-settlement/arbitration-authority'

const mockFindUnique = jest.fn()
jest.mock('../src/common/database', () => ({ prisma: { dispute: { findUnique: (args: unknown) => mockFindUnique(args) } } }))

import { loadSignedRulingDecision } from '../src/modules/open-settlement/arbiter-signer-client'

const authority = nacl.sign.keyPair()
const signed = (issuedAt: string, over: Partial<AuthorityDecisionPayload> = {}) => {
  const payload: AuthorityDecisionPayload = { disputeId: 'd1', escrowId: 'e1', appealRound: 0, authorityId: 'arb-1', outcome: 'RELEASE', buyerBps: null, issuedAt, ...over }
  return { payload, signature: signAuthorityDecision(payload, authority.secretKey) }
}
// What resolveDispute() stores: the issuedAt string as a Date.
const storedRow = (issuedAt: string, signature: string, over: Record<string, unknown> = {}) => ({
  id: 'd1', escrowId: 'e1', appealRound: 0, arbiterId: 'arb-1', ruling: 'RELEASE', authoritySignature: signature,
  authorityIssuedAt: new Date(issuedAt), authorityBuyerBps: null, ...over,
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

  // Known limit, decision pending: an issuedAt the authority signed in another ISO form (no milliseconds, an offset)
  // is stored as a Date and comes back in toISOString form, so the signer refuses it (DECISION_SIGNATURE_INVALID).
  it("a non-canonical issuedAt does not round-trip (documented: resolve accepts it today)", async () => {
    const { signature } = signed('2026-12-05T10:20:30Z')
    mockFindUnique.mockResolvedValue(storedRow('2026-12-05T10:20:30Z', signature))
    const d = await loadSignedRulingDecision('d1')
    expect(d.issuedAt).toBe('2026-12-05T10:20:30.000Z')
    expect(verifies(d)).toBe(false)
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

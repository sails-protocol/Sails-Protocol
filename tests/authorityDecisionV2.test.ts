// Authority decision version 2 (bound to the funding outpoint): its own domain and version, so a v1 signature never
// verifies as v2 nor the reverse (D6); canonical issuedAt required only for v2 (the v1 contract is unchanged); the SDK
// produces the same bytes.
import nacl from 'tweetnacl'
import {
  canonicalizeAuthorityDecision, hashAuthorityDecision, signAuthorityDecision, verifyAuthorityDecisionSignature,
  type AuthorityDecisionPayload,
} from '../src/modules/open-settlement/arbitration-authority'
import {
  canonicalizeAuthorityDecision as sdkCanonicalize, hashAuthorityDecision as sdkHash,
} from '../packages/sails-sdk/src/modules/settlement'

const authority = nacl.sign.keyPair()
const PUB = Buffer.from(authority.publicKey).toString('hex')
const OUTPOINT = `${'aa'.repeat(32)}:1`
const v1: AuthorityDecisionPayload = {
  disputeId: 'dispute-1', escrowId: 'escrow-1', appealRound: 0, authorityId: 'arbiter-1', outcome: 'RELEASE', buyerBps: null,
  issuedAt: '2026-12-05T00:00:00.000Z',
}
const v2: AuthorityDecisionPayload = { ...v1, version: 2, outpoint: OUTPOINT }

describe("authority decision v2: version dispatch (D6)", () => {
  it("v2 canonical form: own domain, version 2, outpoint last", () => {
    expect(canonicalizeAuthorityDecision(v2)).toBe(`SAILS_AUTHORITY_DECISION_V2|2|dispute-1|escrow-1|0|arbiter-1|RELEASE||2026-12-05T00:00:00.000Z|${OUTPOINT}`)
    expect(canonicalizeAuthorityDecision(v1)).toBe('SAILS_AUTHORITY_DECISION_V1|1|dispute-1|escrow-1|0|arbiter-1|RELEASE||2026-12-05T00:00:00.000Z')
  })

  it("a v1 signature never verifies as v2, and a v2 signature never verifies as v1", () => {
    const sig1 = signAuthorityDecision(v1, authority.secretKey)
    const sig2 = signAuthorityDecision(v2, authority.secretKey)
    expect(verifyAuthorityDecisionSignature(v1, sig1, PUB)).toBe(true)
    expect(verifyAuthorityDecisionSignature(v2, sig2, PUB)).toBe(true)
    expect(verifyAuthorityDecisionSignature(v2, sig1, PUB)).toBe(false)
    expect(verifyAuthorityDecisionSignature(v1, sig2, PUB)).toBe(false)
  })

  it("a v2 signature does not verify for another outpoint", () => {
    const sig2 = signAuthorityDecision(v2, authority.secretKey)
    expect(verifyAuthorityDecisionSignature({ ...v2, outpoint: `${'aa'.repeat(32)}:0` }, sig2, PUB)).toBe(false)
    expect(verifyAuthorityDecisionSignature({ ...v2, outpoint: `${'bb'.repeat(32)}:1` }, sig2, PUB)).toBe(false)
  })

  it("an outpoint without version 2, or version 2 without an outpoint, is refused", () => {
    expect(() => canonicalizeAuthorityDecision({ ...v1, outpoint: OUTPOINT })).toThrow(/only part of a version 2/)
    expect(() => canonicalizeAuthorityDecision({ ...v1, version: 2 })).toThrow(/funding outpoint/)
    for (const bad of ['AA'.repeat(32) + ':0', 'aa'.repeat(31) + ':0', `${'aa'.repeat(32)}:01`, `${'aa'.repeat(32)}`, `${'aa'.repeat(32)}:-1`]) {
      expect(() => canonicalizeAuthorityDecision({ ...v2, outpoint: bad })).toThrow(/funding outpoint/)
    }
  })

  it("G1: v2 refuses a non-canonical issuedAt; v1 keeps accepting it (legacy contract unchanged)", () => {
    for (const issuedAt of ['2026-12-05T00:00:00Z', '2026-12-05T00:00:00.000+00:00', '2026-12-05', 'not a date']) {
      expect(() => canonicalizeAuthorityDecision({ ...v2, issuedAt })).toThrow(/canonical form/)
    }
    expect(() => canonicalizeAuthorityDecision({ ...v1, issuedAt: '2026-12-05T00:00:00Z' })).not.toThrow()
  })
})

describe("authority decision v2: server and SDK produce the same bytes", () => {
  const fixtures: AuthorityDecisionPayload[] = [
    v2,
    { ...v2, outcome: 'REFUND', appealRound: 2, outpoint: `${'0f'.repeat(32)}:4294967295` },
    { ...v2, outcome: 'SPLIT', buyerBps: 3000, outpoint: `${'12'.repeat(32)}:0` },
  ]
  it.each(fixtures.map((f, i) => [i, f] as const))("v2 fixture %i", (_i, f) => {
    expect(sdkCanonicalize(f)).toBe(canonicalizeAuthorityDecision(f))
    expect(Buffer.from(sdkHash(f)).toString('hex')).toBe(hashAuthorityDecision(f))
  })

  it("the SDK refuses the same malformed v2 decisions", () => {
    expect(() => sdkCanonicalize({ ...v1, outpoint: OUTPOINT })).toThrow()
    expect(() => sdkCanonicalize({ ...v1, version: 2 })).toThrow()
    expect(() => sdkCanonicalize({ ...v2, issuedAt: '2026-12-05T00:00:00Z' })).toThrow()
  })
})

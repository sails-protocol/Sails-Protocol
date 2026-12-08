/**
 * Evidence signature V2 (2026-12-08): an evidence signature never verifies as any other identity signature type,
 * even when the attached file is byte for byte that type's canonical text.
 */
import nacl from 'tweetnacl'
import { createHash } from 'crypto'
import { canonicalizeAuthorityDecision, verifyAuthorityDecisionSignature, type AuthorityDecisionPayload } from '../src/modules/open-settlement/arbitration-authority'
import { verifyUnblockDecision, OFFER_CAPACITY_UNBLOCK_DOMAIN_TAG } from '../src/modules/open-liquidity/offer-capacity-declaration'
import { verifyDigestSignature } from '../src/modules/open-p2p/trade-commitment'

const sha256 = (b: Buffer | string) => createHash('sha256').update(b).digest()
// Independent re-implementation of proof.service.ts's evidenceSignatureDigestV2 (same fixed vector as the SDK test).
const evidenceDigestV2 = (proofId: string, media: Buffer) => sha256(`SAILS_EVIDENCE_V2|${proofId}|${sha256(media).toString('hex')}`)
const keypair = nacl.sign.keyPair()
const pk = Buffer.from(keypair.publicKey).toString('hex')
const evidenceSig = (media: Buffer) => Buffer.from(nacl.sign.detached(evidenceDigestV2('proof-1', media), keypair.secretKey)).toString('hex')

describe("evidence signature V2 domain separation", () => {
  it("matches the fixed vector shared with the SDK", () => {
    expect(evidenceDigestV2('proof-vector-1', Buffer.from('sails evidence vector')).toString('hex'))
      .toBe('750ada062b0c26dc66000c878c26cb9371b3e9c03e0000f9f8e356148ec17bfc')
  })

  it.each([1, 2] as const)("an evidence over an authority decision V%p text does not verify as that decision", (version) => {
    const payload: AuthorityDecisionPayload = {
      disputeId: 'dispute-1', escrowId: 'escrow-1', appealRound: 0, authorityId: 'authority-1', outcome: 'RELEASE',
      buyerBps: null, issuedAt: '2026-12-08T00:00:00.000Z',
      ...(version === 2 ? { version: 2, outpoint: `${'ab'.repeat(32)}:0` } : {}),
    } as AuthorityDecisionPayload
    const sig = evidenceSig(Buffer.from(canonicalizeAuthorityDecision(payload), 'utf8'))
    expect(verifyAuthorityDecisionSignature(payload, sig, pk)).toBe(false)
  })

  it("an evidence over an unblock-decision preimage does not verify as that decision", () => {
    const requestDigestHex = 'cd'.repeat(32)
    const sig = evidenceSig(Buffer.from([OFFER_CAPACITY_UNBLOCK_DOMAIN_TAG, requestDigestHex].join('\x1f'), 'utf8'))
    expect(verifyUnblockDecision(requestDigestHex, pk, sig).valid).toBe(false)
  })

  it("an evidence over any canonical text does not verify against sha256 of that text (commitments, offers, capacity)", () => {
    for (const text of ['sails-trade-commitment-v1\x1fa\x1fb', 'sails-offer-envelope-v1\x1fx', 'any canonical bytes']) {
      const media = Buffer.from(text, 'utf8')
      expect(verifyDigestSignature(sha256(media).toString('hex'), evidenceSig(media), pk)).toBe(false)
    }
  })
})

/**
 * Evidence signature V2 (2026-12-08): the signature covers
 * sha256("SAILS_EVIDENCE_V2|" + proofId + "|" + sha256hex(media)), never the bare media digest.
 */
import nacl from 'tweetnacl'
import { createHash } from 'crypto'
import { SailsTransport } from '../src/transport'
import { SailsProofModule, evidenceSignatureMessageV2 } from '../src/modules/proof'
import type { WalletAdapter } from '../src/wallet-adapter'

const sha256 = (b: Uint8Array | string) => createHash('sha256').update(b).digest()

describe("evidence signature V2", () => {
  it("matches the fixed vector shared with the server", () => {
    const mediaHex = sha256(Buffer.from('sails evidence vector')).toString('hex')
    expect(mediaHex).toBe('a64fe928b22230e3d4c744967643ac08ddbac62c9ef44c28a853826dd91a9c28')
    expect(Buffer.from(evidenceSignatureMessageV2('proof-vector-1', mediaHex)).toString('hex'))
      .toBe('750ada062b0c26dc66000c878c26cb9371b3e9c03e0000f9f8e356148ec17bfc')
  })

  it("attachEvidence() signs the V2 message, and that signature does not verify over the bare media digest", async () => {
    const keypair = nacl.sign.keyPair()
    const signMessage = jest.fn(async (m: Uint8Array) => nacl.sign.detached(m, keypair.secretKey))
    const fetchImpl = jest.fn(async () => ({ ok: true, status: 201, json: async () => ({ success: true, data: { id: 'ref-1' } }) }))
    const transport = new SailsTransport({ baseUrl: 'http://localhost:3000', fetchImpl: fetchImpl as unknown as typeof fetch })
    transport.setSessionToken('session-xyz')
    // Media equal to another signature type's canonical text: the evidence signature must not double as that type's.
    const media = new Uint8Array(Buffer.from('sails-authority-decision-v2|2|dispute-1|escrow-1|0|auth-1|BUYER||2026-12-08T00:00:00.000Z|ab:0'))

    await new SailsProofModule(transport).attachEvidence('proof-1', media, 'document', { signMessage } as unknown as WalletAdapter)

    const signed = signMessage.mock.calls[0][0]
    expect(Buffer.from(signed).toString('hex')).toBe(sha256(`SAILS_EVIDENCE_V2|proof-1|${sha256(media).toString('hex')}`).toString('hex'))
    const sigHex: string = JSON.parse((fetchImpl.mock.calls[0] as unknown as [string, { body: string }])[1].body).signatureHex
    const sig = Buffer.from(sigHex, 'hex')
    expect(sigHex).toMatch(/^[0-9a-f]{128}$/)
    expect(nacl.sign.detached.verify(signed, sig, keypair.publicKey)).toBe(true)
    expect(nacl.sign.detached.verify(sha256(media), sig, keypair.publicKey)).toBe(false)
  })
})

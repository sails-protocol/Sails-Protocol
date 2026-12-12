// The node reaches the Gen-2 escrow policy only through src/modules/open-settlement/gen2-btc.ts (the SDK's
// workspace-internal entry). Same vector the SDK tests use (a hardware simulator registered it; Bitcoin Core 32.1 gave
// the same checksum and address).
import * as bridge from '../src/modules/open-settlement/gen2-btc'
import { buildGen2Policy, gen2EscrowFromPolicy, verifyGen2KeyPossession } from '../src/modules/open-settlement/gen2-btc'

const FIVE = [
  'tpubDE1nChiZPpv5nFyAfJrQ81Hf98A8P4AvG4JDiJeWgtuwRchEQ9MZQ8yEhCxAVSyET56NqrdfFpMD1PfATccffxJXPqnhqj5oi8udne296H1',
  'tpubDF3e1f7CuDY6DSgFWWWVrsobRR6sEavEAe5uxZAJwNb1Aqfakvq9nGENTvFKn1PyLCGuypt7FhBxKZ5ftXxFUiFQF4oS2Yucvw3NXPGQDH9',
  'tpubDDvEMFzrnV4SS8acCUbCNske7eKbqER2DXm6Vu1wme4zer8D1kyMeF3zC76KaDDUkRWrsDjg2nwkNMPbneb8FRd5TDdVLHgxRBaaQYHEuHd',
  'tpubDEpNs2qGFD7Xur9XNo6DhkcMCr31FQbjoxrk27j8hQEdnmMP61gpaJaBtWZYmj4UAitCyT43QHnGqeP3gpHZfx2PBWG99ei41VMjJHhz1CQ',
  'tpubDFUyVnrY5CGR7aRtQMrEmqwyZRSS2AtQHetEtZatT7M884KaF6yjDzcrb98iQHqPD7oKxu9KkNsJ7aPSnjkQAnZjKHDSBUDDC8JAmPw4uc7',
]

describe("node bridge to the Gen-2 escrow policy", () => {
  it("builds the policy from the five account keys, computes @5 itself, and derives the same address and checksum", () => {
    const policy = buildGen2Policy({ buyer: FIVE[0], seller: FIVE[1], arbiters: [FIVE[2], FIVE[3], FIVE[4]] }, 'regtest')
    expect(policy.keys[5]).toBe('tpubD6NzVbkrYhZ4XpJUC9EPw49dJkfFxB8jgQHyCmtEDxECTtmQG5mULwYu9rjrusy1h2qi8c41DU8qthR8qZMGvTjWPwgLmgQBAVE6LdSj66S')
    const escrow = gen2EscrowFromPolicy(policy, 'regtest')
    expect(escrow.address).toBe('bcrt1p25x7ljygs76jf4cktln885gpxmnn0mhxhr6duln7ukervgz92xzq9lm7ul')
    expect(escrow.descriptor.endsWith('#ayfkaxte')).toBe(true)
  })

  it("a v1 possession proof (no policy version, no operator roles) no longer verifies; the v2 proof, destination and spend are reachable", async () => {
    const escrow = gen2EscrowFromPolicy(buildGen2Policy({ buyer: FIVE[0], seller: FIVE[1], arbiters: [FIVE[2], FIVE[3], FIVE[4]] }, 'regtest'), 'regtest')
    const fields = { network: 'regtest' as const, escrowId: 'bd8b6483-5a94-494f-8d48-fc5e951c12ea', role: 'BUYER' as const, challenge: '76cea5ee269c6bbdfb6e88b58a1b5d58a45b678649ff31ba81f3c6b76bed730b' }
    const v1Sig = 'f62aafa7736cde7ef43e075bb80970a7d77ec0baa0b79645833f2f8a65975ea3ac9cdc0d2f4fe91113a9826d9b9d5874c58e557f7e496ba886ab1ce555bbfff2'
    const consume = jest.fn(() => true)
    expect(await verifyGen2KeyPossession(fields, v1Sig, escrow, consume)).toBe(false)
    expect(consume).not.toHaveBeenCalled()
    for (const f of [bridge.gen2DestinationRequest, bridge.verifyGen2Destination, bridge.gen2SpendPsbt, bridge.checkGen2SignedPsbt, bridge.finalizeGen2Psbt]) expect(typeof f).toBe('function')
  })
})

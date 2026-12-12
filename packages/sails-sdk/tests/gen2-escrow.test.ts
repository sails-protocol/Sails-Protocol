import { HDKey } from '@scure/bip32'
import * as bitcoin from 'bitcoinjs-lib'
import {
  gen2AccountKeyId,
  GEN2_POLICY_TEMPLATE, buildGen2Policy, descriptorChecksum, deviceAddressMatchesGen2Escrow, gen2EscrowFromPolicy, gen2PossessionMessage,
  gen2PossessionRequest, verifyGen2KeyPossession, verifyGen2Policy, type Gen2Policy, type Gen2PossessionFields,
  gen2TapleafHash, gen2DestinationMessage, gen2DestinationRequest, verifyGen2Destination, type Gen2DestinationFields,
} from '../src/modules/gen2-escrow'
import * as ecc from '@bitcoinerlab/secp256k1'

// Regtest rehearsal vector: @0 is the per-escrow account xpub of an unmodified BitBox02 v9.29.0 simulator
// (m/48'/1'/958823331'/3'), @1..@4 per-escrow software accounts, @5 computed by the convention. The device registered
// this policy and showed @5 as provably unspendable; Bitcoin Core 32.1 gave the same checksum and address.
const KEYS = [
  'tpubDE1nChiZPpv5nFyAfJrQ81Hf98A8P4AvG4JDiJeWgtuwRchEQ9MZQ8yEhCxAVSyET56NqrdfFpMD1PfATccffxJXPqnhqj5oi8udne296H1',
  'tpubDF3e1f7CuDY6DSgFWWWVrsobRR6sEavEAe5uxZAJwNb1Aqfakvq9nGENTvFKn1PyLCGuypt7FhBxKZ5ftXxFUiFQF4oS2Yucvw3NXPGQDH9',
  'tpubDDvEMFzrnV4SS8acCUbCNske7eKbqER2DXm6Vu1wme4zer8D1kyMeF3zC76KaDDUkRWrsDjg2nwkNMPbneb8FRd5TDdVLHgxRBaaQYHEuHd',
  'tpubDEpNs2qGFD7Xur9XNo6DhkcMCr31FQbjoxrk27j8hQEdnmMP61gpaJaBtWZYmj4UAitCyT43QHnGqeP3gpHZfx2PBWG99ei41VMjJHhz1CQ',
  'tpubDFUyVnrY5CGR7aRtQMrEmqwyZRSS2AtQHetEtZatT7M884KaF6yjDzcrb98iQHqPD7oKxu9KkNsJ7aPSnjkQAnZjKHDSBUDDC8JAmPw4uc7',
  'tpubD6NzVbkrYhZ4XpJUC9EPw49dJkfFxB8jgQHyCmtEDxECTtmQG5mULwYu9rjrusy1h2qi8c41DU8qthR8qZMGvTjWPwgLmgQBAVE6LdSj66S',
]
const POLICY: Gen2Policy = { template: GEN2_POLICY_TEMPLATE, keys: KEYS }
const ADDRESS = 'bcrt1p25x7ljygs76jf4cktln885gpxmnn0mhxhr6duln7ukervgz92xzq9lm7ul'
const CORE_CHECKSUM = 'ayfkaxte'

const TPUB = { private: 0x04358394, public: 0x043587cf }
const withKey = (i: number, xpub: string): Gen2Policy => ({ ...POLICY, keys: POLICY.keys.map((k, j) => (j === i ? xpub : k)) })
const h = HDKey.fromExtendedKey(KEYS[5], TPUB)

describe("Generation-2 escrow policy (BIP-388)", () => {
  test("rebuilds the descriptor and address the device and Bitcoin Core derived", () => {
    const escrow = gen2EscrowFromPolicy(POLICY, 'regtest')
    expect(escrow.address).toBe(ADDRESS)
    expect(escrow.descriptor.endsWith(`#${CORE_CHECKSUM}`)).toBe(true)
  })

  test("computes the same internal key the device showed as provably unspendable", () => {
    expect(buildGen2Policy({ buyer: KEYS[0], seller: KEYS[1], arbiters: [KEYS[2], KEYS[3], KEYS[4]] }, 'regtest')).toEqual(POLICY)
  })

  test("every leaf needs the buyer or the seller; arbitral leaves need 2 of the 3 operators", () => {
    const { leaves, derivedKeys: d } = gen2EscrowFromPolicy(POLICY, 'regtest')
    const [a1, a2, a3] = d.arbiters
    expect(leaves.buyerSeller).toBe(`20${d.buyer[0]}ac20${d.seller[0]}ba529c`)
    expect(leaves.buyerQuorum).toBe(`20${d.buyer[1]}ad20${a1[0]}ac20${a2[0]}ba20${a3[0]}ba529c`)
    expect(leaves.sellerQuorum).toBe(`20${d.seller[1]}ad20${a1[1]}ac20${a2[1]}ba20${a3[1]}ba529c`)
    expect(new Set([...d.buyer, ...d.seller, ...d.arbiters.flat(), d.internal]).size).toBe(11)
  })

  test("what the node persists holds no xpub and no chain code", () => {
    const persisted = JSON.stringify(gen2EscrowFromPolicy(POLICY, 'regtest').derivedKeys)
    for (const k of KEYS) {
      expect(persisted).not.toContain(k)
      expect(persisted).not.toContain(Buffer.from(HDKey.fromExtendedKey(k, TPUB).chainCode!).toString('hex'))
    }
  })

  test("accepts each party's and operator's own key at its own role", () => {
    for (const [role, i] of [['BUYER', 0], ['SELLER', 1], ['ARBITER_1', 2], ['ARBITER_2', 3], ['ARBITER_3', 4]] as const) {
      expect(verifyGen2Policy(POLICY, 'regtest', { role, xpub: KEYS[i] })).toEqual({ ok: true })
    }
  })

  test("matches the device's address by script, under the testnet prefix the device uses", () => {
    const escrow = gen2EscrowFromPolicy(POLICY, 'regtest')
    const tb = bitcoin.address.fromOutputScript(Buffer.from(escrow.outputScript, 'hex'), bitcoin.networks.testnet)
    expect(tb.startsWith('tb1p')).toBe(true)
    expect(deviceAddressMatchesGen2Escrow(tb, escrow, 'regtest')).toBe(true)
    expect(deviceAddressMatchesGen2Escrow(ADDRESS, escrow, 'regtest')).toBe(true)
    const swapped = gen2EscrowFromPolicy(buildGen2Policy({ buyer: KEYS[1], seller: KEYS[0], arbiters: [KEYS[2], KEYS[3], KEYS[4]] }, 'regtest'), 'regtest')
    expect(deviceAddressMatchesGen2Escrow(swapped.address, escrow, 'regtest')).toBe(false)
    expect(deviceAddressMatchesGen2Escrow('not an address', escrow, 'regtest')).toBe(false)
  })

  test("a mainnet escrow matches only a bc1 address of its script, never a device in testnet mode", () => {
    const script = gen2EscrowFromPolicy(POLICY, 'regtest').outputScript
    const bc = bitcoin.address.fromOutputScript(Buffer.from(script, 'hex'), bitcoin.networks.bitcoin)
    const tb = bitcoin.address.fromOutputScript(Buffer.from(script, 'hex'), bitcoin.networks.testnet)
    expect(deviceAddressMatchesGen2Escrow(bc, { outputScript: script }, 'mainnet')).toBe(true)
    expect(deviceAddressMatchesGen2Escrow(tb, { outputScript: script }, 'mainnet')).toBe(false)
    expect(deviceAddressMatchesGen2Escrow(bc, { outputScript: script }, 'regtest')).toBe(false)
  })

  test("descriptor checksum matches BIP-380", () => {
    expect(descriptorChecksum('raw(deadbeef)')).toBe('89f8spxm')
  })

  const anotherKey = new HDKey({ publicKey: HDKey.fromExtendedKey(KEYS[1], TPUB).deriveChild(9).publicKey!, chainCode: h.chainCode!, versions: TPUB })
  test.each([
    ["@5 replaced by another key", withKey(5, anotherKey.publicExtendedKey)],
    ["@5 = H with another chain code", withKey(5, new HDKey({ publicKey: h.publicKey!, chainCode: new Uint8Array(32).fill(7), versions: TPUB }).publicExtendedKey)],
    ["@5 = H with a non-zero depth", withKey(5, new HDKey({ publicKey: h.publicKey!, chainCode: h.chainCode!, depth: 1, versions: TPUB }).publicExtendedKey)],
    ["a changed template (derivations)", { ...POLICY, template: GEN2_POLICY_TEMPLATE.replace('@0/<2;3>/*', '@0/<4;5>/*') }],
    ["a changed template (keys swapped in a leaf)", { ...POLICY, template: GEN2_POLICY_TEMPLATE.replace('multi_a(2,@0/<0;1>/*,@1/<0;1>/*)', 'multi_a(2,@1/<0;1>/*,@0/<0;1>/*)') }],
    ["five keys", { ...POLICY, keys: KEYS.slice(0, 5) }],
    ["a repeated key", withKey(1, KEYS[0])],
    ["a mainnet xpub on regtest", withKey(1, new HDKey({ publicKey: HDKey.fromExtendedKey(KEYS[1], TPUB).publicKey!, chainCode: HDKey.fromExtendedKey(KEYS[1], TPUB).chainCode! }).publicExtendedKey)],
  ])("refuses %s", (_label, policy) => {
    expect(verifyGen2Policy(policy as Gen2Policy, 'regtest').ok).toBe(false)
    expect(() => gen2EscrowFromPolicy(policy as Gen2Policy, 'regtest')).toThrow('gen2 policy')
  })

  test("refuses a private extended key", () => {
    expect(verifyGen2Policy(withKey(1, HDKey.fromMasterSeed(new Uint8Array(32).fill(1), TPUB).privateExtendedKey), 'regtest').ok).toBe(false)
  })

  test.each([
    ["the buyer key checked as the seller", 'SELLER', KEYS[0]],
    ["an operator checked at another operator's place", 'ARBITER_2', KEYS[2]],
    ["a key that is not in the policy", 'BUYER', HDKey.fromMasterSeed(new Uint8Array(32).fill(2), TPUB).publicExtendedKey],
  ] as const)("refuses %s", (_label, role, xpub) => {
    expect(verifyGen2Policy(POLICY, 'regtest', { role, xpub })).toEqual({ ok: false, reason: 'your key is not at your role in this policy' })
  })
})

describe("Generation-2 proofs: key possession v2 and payout destination", () => {
  // Test keys only: per-escrow accounts m/86'/1'/0' of five fixed test seeds, signed in software.
  const ROLES = ['BUYER', 'SELLER', 'ARBITER_1', 'ARBITER_2', 'ARBITER_3'] as const
  const accounts = ROLES.map((_, i) => HDKey.fromMasterSeed(new Uint8Array(32).fill(i + 1), TPUB).derive("m/86'/1'/0'"))
  const policy = buildGen2Policy({ buyer: accounts[0].publicExtendedKey, seller: accounts[1].publicExtendedKey, arbiters: [accounts[2].publicExtendedKey, accounts[3].publicExtendedKey, accounts[4].publicExtendedKey] }, 'regtest')
  const escrow = gen2EscrowFromPolicy(policy, 'regtest')
  const leafFor = (role: string) => Buffer.from(role.startsWith('ARBITER') ? escrow.leaves.buyerQuorum : escrow.leaves.buyerSeller, 'hex')
  const signProof = (toSign: bitcoin.Transaction, role: string) => {
    const sighash = toSign.hashForWitnessV1(0, [Buffer.from(escrow.outputScript, 'hex')], [1n], bitcoin.Transaction.SIGHASH_DEFAULT, gen2TapleafHash(leafFor(role)))
    return Buffer.from(ecc.signSchnorr(sighash, accounts[ROLES.indexOf(role as never)].deriveChild(0).deriveChild(0).privateKey!)).toString('hex')
  }
  const F: Gen2PossessionFields = { network: 'regtest', escrowId: 'bd8b6483-5a94-494f-8d48-fc5e951c12ea', role: 'BUYER', challenge: '76'.repeat(32) }
  const once = () => { let used = false; return () => (used ? false : (used = true)) }

  test.each(ROLES)("accepts the %s's proof once, from its own key in a leaf of the policy", async (role) => {
    const f = { ...F, role }
    const sig = signProof(gen2PossessionRequest(f, escrow).toSign, role)
    const consume = once()
    expect(await verifyGen2KeyPossession(f, sig, escrow, consume)).toBe(true)
    expect(await verifyGen2KeyPossession(f, sig, escrow, consume)).toBe(false)
  })

  test("the message binds network, escrow, policy version, role, key and nonce; the request is a virtual spend", () => {
    const m = gen2PossessionMessage({ ...F, role: 'ARBITER_2' }, escrow)
    for (const line of ['Sails escrow key possession v2', 'network: regtest', `escrow: ${F.escrowId}`, `policy: ${escrow.descriptor.split('#')[1]}`, 'role: ARBITER_2', `key: ${escrow.derivedKeys.arbiters[1][0]}`, `challenge: ${F.challenge}`]) expect(m).toContain(line)
    const { toSign, input, opReturnNote } = gen2PossessionRequest(F, escrow)
    expect(toSign.version).toBe(2)
    expect(toSign.ins).toHaveLength(1)
    expect(toSign.outs).toHaveLength(1)
    expect(Number(toSign.outs[0].value)).toBe(0)
    expect(Buffer.from(toSign.outs[0].script).toString('hex')).toBe('6a' + opReturnNote.length.toString(16) + Buffer.from(opReturnNote).toString('hex'))
    expect(input).toMatchObject({ vout: 0, valueSats: 1, keypathSuffix: '/0/0' })
  })

  test("refuses another role, nonce, escrow, network or policy; a bad signature; and burns no nonce on refusal", async () => {
    const sig = signProof(gen2PossessionRequest(F, escrow).toSign, 'BUYER')
    for (const f of [{ ...F, role: 'SELLER' as const }, { ...F, role: 'ARBITER_1' as const }, { ...F, challenge: 'ab'.repeat(32) }, { ...F, escrowId: 'other' }, { ...F, network: 'mainnet' as const }]) {
      expect(await verifyGen2KeyPossession(f, sig, escrow, () => true)).toBe(false)
    }
    expect(await verifyGen2KeyPossession(F, sig, gen2EscrowFromPolicy(POLICY, 'regtest'), () => true)).toBe(false)
    for (const bad of [sig + '01', sig.toUpperCase(), sig.slice(0, -2) + (sig.endsWith('00') ? '01' : '00')]) expect(await verifyGen2KeyPossession(F, bad, escrow, () => true)).toBe(false)
    const consume = jest.fn(() => true)
    expect(await verifyGen2KeyPossession(F, sig.slice(0, -2) + (sig.endsWith('00') ? '01' : '00'), escrow, consume)).toBe(false)
    expect(consume).not.toHaveBeenCalled()
  })

  const PAYOUT = 'bcrt1q6rz28mcfaxtmd6v789l9rrlrusdprr9pz3cppk'
  const D: Gen2DestinationFields = { network: 'regtest', escrowId: F.escrowId, role: 'SELLER', funded: { txid: 'ab'.repeat(32), vout: 1 }, address: PAYOUT }

  test("a party's destination authorization verifies for that outpoint and address only; the device shows the address", () => {
    const { toSign, opReturnNote } = gen2DestinationRequest(D, escrow)
    expect(opReturnNote).toBe(`Sails payout to ${PAYOUT}`)
    // A virtual spend, like the possession proof: never a payment.
    expect(toSign.version).toBe(2)
    expect(toSign.ins).toHaveLength(1)
    expect(toSign.outs).toHaveLength(1)
    expect(Number(toSign.outs[0].value)).toBe(0)
    expect(Buffer.from(toSign.outs[0].script).toString('hex')).toBe('6a' + opReturnNote.length.toString(16) + Buffer.from(opReturnNote).toString('hex'))
    expect(gen2DestinationMessage(D, escrow)).toContain('it cannot be changed')
    const sig = signProof(toSign, 'SELLER')
    expect(verifyGen2Destination(D, sig, escrow)).toBe(true)
    for (const f of [{ ...D, address: 'bcrt1qw508d6qejxtdg4y5r3zarvary0c5xw7kygt080' }, { ...D, funded: { ...D.funded, vout: 0 } }, { ...D, funded: { ...D.funded, txid: 'cd'.repeat(32) } }, { ...D, role: 'BUYER' as const }, { ...D, escrowId: 'other' }]) {
      expect(verifyGen2Destination(f, sig, escrow)).toBe(false)
    }
  })

  test("refuses an operator role, an address of another network, and the escrow paying itself", () => {
    expect(() => gen2DestinationMessage({ ...D, role: 'ARBITER_1' as never }, escrow)).toThrow(/BUYER or SELLER/)
    expect(() => gen2DestinationMessage({ ...D, address: bitcoin.address.fromOutputScript(bitcoin.address.toOutputScript(PAYOUT, bitcoin.networks.regtest), bitcoin.networks.testnet) }, escrow)).toThrow(/network/)
    expect(() => gen2DestinationMessage({ ...D, address: escrow.address }, escrow)).toThrow(/pay itself/)
  })
})

describe("gen2AccountKeyId", () => {
  it("is the key material: the same key with other origin metadata has the same id; another key, another id", () => {
    const k = HDKey.fromExtendedKey(KEYS[1], TPUB)
    const reorigined = new HDKey({ publicKey: k.publicKey!, chainCode: k.chainCode!, versions: TPUB, depth: 0, index: 0, parentFingerprint: 0 }).publicExtendedKey
    expect(reorigined).not.toBe(KEYS[1])
    expect(gen2AccountKeyId(reorigined, 'regtest')).toBe(gen2AccountKeyId(KEYS[1], 'regtest'))
    expect(gen2AccountKeyId(KEYS[1], 'regtest')).toMatch(/^[0-9a-f]{130}$/)
    expect(gen2AccountKeyId(KEYS[2], 'regtest')).not.toBe(gen2AccountKeyId(KEYS[1], 'regtest'))
    expect(() => gen2AccountKeyId('nope', 'regtest')).toThrow()
  })
})

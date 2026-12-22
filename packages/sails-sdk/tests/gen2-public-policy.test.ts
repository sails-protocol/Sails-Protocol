import { HDKey } from '@scure/bip32'
import * as bitcoin from 'bitcoinjs-lib'
import * as ecc from '@bitcoinerlab/secp256k1'
import {
  buildGen2Policy, gen2EscrowFromPolicy, gen2PossessionMessage, gen2PossessionRequest, gen2TapleafHash, gen2DestinationRequest, gen2DestinationMessage,
  verifyGen2KeyPossession, verifyGen2Destination, gen2PublicPolicy, gen2PublicPolicyFromKeys, verifyGen2PublicPolicy, gen2ProofPsbt,
  GEN2_POSSESSION_NOTE, GEN2_PUBLIC_POLICY_V2, gen2PublicPolicyV2, gen2InternalXpubV2, gen2LeafKeysInOrder, gen2KeyProofRequest, verifyGen2KeyProof, type Gen2KeyProofFields, type Gen2PublicPolicy, type Gen2PossessionFields,
} from '../src/modules/gen2-escrow'

const TPUB = { private: 0x04358394, public: 0x043587cf }
// Test keys only: per-escrow accounts m/86'/1'/0' of five fixed test seeds.
const ROLES = ['BUYER', 'SELLER', 'ARBITER_1', 'ARBITER_2', 'ARBITER_3'] as const
const masters = ROLES.map((_, i) => HDKey.fromMasterSeed(new Uint8Array(32).fill(i + 11), TPUB))
const accounts = masters.map((m) => m.derive("m/86'/1'/0'"))
const xpub = (i: number) => accounts[i].publicExtendedKey
const policy = buildGen2Policy({ buyer: xpub(0), seller: xpub(1), arbiters: [xpub(2), xpub(3), xpub(4)] }, 'regtest')
const escrow = gen2EscrowFromPolicy(policy, 'regtest')
const pub = gen2PublicPolicy(policy, 'regtest')
const hex = (b: Uint8Array) => Buffer.from(b).toString('hex')
const origin = (i: number) => ({ fingerprint: masters[i].fingerprint.toString(16).padStart(8, '0'), path: "m/86'/1'/0'" })

/** Signs input 0 of an unsigned proof PSBT with the role's …/0/0 key in the PSBT's own leaf. */
function signPsbt(b64: string, i: number): string {
  const psbt = bitcoin.Psbt.fromBase64(b64, { network: bitcoin.networks.regtest })
  const input = psbt.data.inputs[0]
  const tx = bitcoin.Transaction.fromBuffer(psbt.data.getTransaction())
  const sighash = tx.hashForWitnessV1(0, [input.witnessUtxo!.script], [input.witnessUtxo!.value], bitcoin.Transaction.SIGHASH_DEFAULT, gen2TapleafHash(input.tapLeafScript![0].script))
  return hex(ecc.signSchnorr(sighash, accounts[i].deriveChild(0).deriveChild(0).privateKey!))
}

describe("Generation-2 public policy: what a party receives, with no account key", () => {
  it("follows from the registered policy and carries no extended key but @5", () => {
    expect(pub.address).toBe(escrow.address)
    expect(pub.outputScript).toBe(escrow.outputScript)
    expect(pub.internalKey).toBe(escrow.internalKey)
    expect(pub.leaves).toEqual(escrow.leaves)
    expect(pub.internalXpub).toBe(policy.keys[5])
    expect(pub.policyVersion).toBe(escrow.descriptor.split('#')[1])
    const { internalXpub: _at5, ...rest } = pub
    expect(JSON.stringify(rest)).not.toMatch(/[tx]pub/)
    for (const k of policy.keys.slice(0, 5)) expect(JSON.stringify(pub)).not.toContain(k)
  })

  it("a party accepts it on its own, with its own key at its role", () => {
    expect(verifyGen2PublicPolicy(pub, 'regtest')).toEqual({ ok: true })
    ROLES.forEach((role, i) => expect(verifyGen2PublicPolicy(pub, 'regtest', { role, xpub: xpub(i) })).toEqual({ ok: true }))
    expect(verifyGen2PublicPolicy(pub, 'regtest', { role: 'BUYER', xpub: xpub(1) }).ok).toBe(false)
    expect(verifyGen2PublicPolicy(pub, 'mainnet').ok).toBe(false)
  })

  it("refuses an internal key that a node could spend with, and an @5 that is not H", () => {
    const attacker = HDKey.fromMasterSeed(new Uint8Array(32).fill(99), TPUB)
    const tampered: Gen2PublicPolicy = { ...pub, internalKey: hex(attacker.publicKey!.subarray(1)) }
    expect(verifyGen2PublicPolicy(tampered, 'regtest')).toEqual({ ok: false, reason: 'internalKey does not follow from the keys' })
    const notH = { ...pub, internalXpub: attacker.publicExtendedKey }
    expect(verifyGen2PublicPolicy(notH, 'regtest')).toEqual({ ok: false, reason: 'the internal key is not the unspendable H' })
    const deeper = { ...pub, internalXpub: HDKey.fromExtendedKey(pub.internalXpub, TPUB).deriveChild(0).publicExtendedKey }
    expect(verifyGen2PublicPolicy(deeper, 'regtest').ok).toBe(false)
  })

  it("a changed @5 chain code gives a self-consistent policy with another address: refused for the committed escrow", () => {
    const at5 = HDKey.fromExtendedKey(pub.internalXpub, TPUB)
    const otherCC = new HDKey({ publicKey: at5.publicKey!, chainCode: new Uint8Array(32).fill(7), versions: TPUB }).publicExtendedKey
    const moved = gen2PublicPolicyFromKeys('regtest', pub.policyVersion, otherCC, pub.derivedKeys)
    expect(moved.address).not.toBe(pub.address)
    expect(verifyGen2PublicPolicy(moved, 'regtest')).toEqual({ ok: true }) // unspendable key path, but not this escrow
    expect(verifyGen2PublicPolicy(moved, 'regtest', undefined, { outputScript: escrow.outputScript })).toEqual({ ok: false, reason: 'the escrow output is not the one already committed' })
    expect(verifyGen2PublicPolicy(pub, 'regtest', { role: 'SELLER', xpub: xpub(1) }, { outputScript: escrow.outputScript })).toEqual({ ok: true })
  })

  it("rebuilds from a recovery file's @5 and leaf keys alone", () => {
    expect(gen2PublicPolicyFromKeys('regtest', pub.policyVersion, pub.internalXpub, pub.derivedKeys)).toEqual(pub)
  })

  it.each([
    ["address", (p: Gen2PublicPolicy) => ({ ...p, address: 'bcrt1pw508d6qejxtdg4y5r3zarvary0c5xw7kw508d6qejxtdg4y5r3zarvary0c5xw7kt5nd6y' })],
    ["output script", (p: Gen2PublicPolicy) => ({ ...p, outputScript: '51' + '20' + '00'.repeat(32) })],
    ["leaf", (p: Gen2PublicPolicy) => ({ ...p, leaves: { ...p.leaves, sellerQuorum: p.leaves.buyerQuorum } })],
    ["descriptor", (p: Gen2PublicPolicy) => ({ ...p, descriptor: p.descriptor.replace('multi_a(2,', 'multi_a(1,') })],
    ["checksum", (p: Gen2PublicPolicy) => ({ ...p, publicDescriptorChecksum: 'qqqqqqqq' })],
    ["leaf keys (one repeated)", (p: Gen2PublicPolicy) => ({ ...p, derivedKeys: { ...p.derivedKeys, seller: [p.derivedKeys.buyer[0], p.derivedKeys.seller[1]] as [string, string] } })],
  ])("refuses a policy whose %s was changed", (_what, change) => {
    expect(verifyGen2PublicPolicy(change(pub), 'regtest').ok).toBe(false)
  })
})

describe("Generation-2 proof PSBT from the public policy", () => {
  const F: Gen2PossessionFields = { network: 'regtest', escrowId: 'bd8b6483-5a94-494f-8d48-fc5e951c12ea', role: 'BUYER', challenge: '76'.repeat(32) }

  it.each([['BUYER', 0], ['ARBITER_1', 2]] as const)("is the possession transaction the node verifies, signable by the %s's own key", async (role, i) => {
    const f = { ...F, role }
    const b64 = gen2ProofPsbt(pub, 'regtest', role, { message: gen2PossessionMessage(f, escrow), opReturnNote: GEN2_POSSESSION_NOTE }, origin(i))
    const psbt = bitcoin.Psbt.fromBase64(b64, { network: bitcoin.networks.regtest })
    expect(bitcoin.Transaction.fromBuffer(psbt.data.getTransaction()).getId()).toBe(gen2PossessionRequest(f, escrow).toSign.getId())
    const d = psbt.data.inputs[0].tapBip32Derivation![0]
    expect([hex(d.masterFingerprint), d.path, hex(d.pubkey)]).toEqual([origin(i).fingerprint, "m/86'/1'/0'/0/0", role === 'BUYER' ? escrow.derivedKeys.buyer[0] : escrow.derivedKeys.arbiters[0][0]])
    expect(await verifyGen2KeyPossession(f, signPsbt(b64, i), escrow, () => true)).toBe(true)
  })

  it("is the destination transaction the node verifies", () => {
    const D = { network: 'regtest' as const, escrowId: F.escrowId, role: 'SELLER' as const, funded: { txid: 'ab'.repeat(32), vout: 1 }, address: 'bcrt1qw508d6qejxtdg4y5r3zarvary0c5xw7kygt080' }
    const r = gen2DestinationRequest(D, escrow)
    const b64 = gen2ProofPsbt(pub, 'regtest', 'SELLER', { message: gen2DestinationMessage(D, escrow), opReturnNote: r.opReturnNote }, origin(1))
    expect(verifyGen2Destination(D, signPsbt(b64, 1), escrow)).toBe(true)
  })

  it("refuses to build from a tampered policy or a bad key origin", () => {
    const req = { message: gen2PossessionMessage(F, escrow), opReturnNote: GEN2_POSSESSION_NOTE }
    expect(() => gen2ProofPsbt({ ...pub, internalKey: pub.derivedKeys.buyer[0] }, 'regtest', 'BUYER', req, origin(0))).toThrow(/internalKey does not follow/)
    expect(() => gen2ProofPsbt(pub, 'regtest', 'BUYER', req, { fingerprint: 'zz', path: "m/86'/1'/0'" })).toThrow()
    expect(() => gen2ProofPsbt(pub, 'regtest', 'BUYER', req, { fingerprint: '00000000', path: 'not a path' })).toThrow(/bad key origin/)
  })
})

describe("Generation-2 public policy, version 2: built from the ten leaf keys, no account xpub", () => {
  const { internal: _i, ...keys } = escrow.derivedKeys
  void _i
  const v2 = gen2PublicPolicyV2('regtest', keys)

  it("@5 is H with chain code sha256 of the ten keys in leaf order; the version names the public descriptor", () => {
    const h = HDKey.fromExtendedKey(v2.internalXpub, TPUB)
    expect(hex(h.publicKey!)).toBe('0250929b74c1a04954b78b4b6035e97a5e078a5a0f28ec96d547bfee9ace803ac0')
    expect([h.depth, h.parentFingerprint, h.index]).toEqual([0, 0, 0])
    const cc = require('crypto').createHash('sha256').update(Buffer.from(gen2LeafKeysInOrder(keys).join(''), 'hex')).digest('hex')
    expect(hex(h.chainCode!)).toBe(cc)
    expect(v2.policyVersion).toBe(GEN2_PUBLIC_POLICY_V2 + v2.publicDescriptorChecksum)
    expect(gen2LeafKeysInOrder(keys)).toEqual([keys.buyer[0], keys.seller[0], keys.buyer[1], keys.arbiters[0][0], keys.arbiters[1][0], keys.arbiters[2][0], keys.seller[1], keys.arbiters[0][1], keys.arbiters[1][1], keys.arbiters[2][1]])
  })

  it("same leaves as version 1, another internal key and address: existing version-1 escrows never move", () => {
    expect(v2.leaves).toEqual(pub.leaves)
    expect(v2.internalKey).not.toBe(pub.internalKey)
    expect(v2.outputScript).not.toBe(pub.outputScript)
    expect(verifyGen2PublicPolicy(pub, 'regtest')).toEqual({ ok: true })
  })

  it("a party accepts it with its own account key at its role; any other key, order, @5 or version is refused", () => {
    expect(verifyGen2PublicPolicy(v2, 'regtest', { role: 'SELLER', xpub: xpub(1) })).toEqual({ ok: true })
    expect(verifyGen2PublicPolicy(v2, 'regtest', { role: 'SELLER', xpub: xpub(0) })).toMatchObject({ ok: false })
    // @5 from a version-1 chain code (or any other) is refused for version 2.
    expect(verifyGen2PublicPolicy({ ...v2, internalXpub: pub.internalXpub }, 'regtest')).toMatchObject({ ok: false })
    const swapped = gen2PublicPolicyV2('regtest', { ...keys, buyer: [keys.buyer[1], keys.buyer[0]] })
    expect(swapped.outputScript).not.toBe(v2.outputScript)
    expect(verifyGen2PublicPolicy({ ...swapped, internalXpub: v2.internalXpub }, 'regtest')).toMatchObject({ ok: false })
    // A version-2 policy relabeled as version 1, or version 1 relabeled as version 2: refused.
    expect(verifyGen2PublicPolicy({ ...v2, policyVersion: pub.policyVersion }, 'regtest')).toEqual({ ok: false, reason: 'a version-2 policy is not a version-1 policy' })
    expect(verifyGen2PublicPolicy({ ...pub, policyVersion: GEN2_PUBLIC_POLICY_V2 + pub.publicDescriptorChecksum }, 'regtest')).toEqual({ ok: false, reason: 'the internal key is not the version-2 H for these keys' })
    expect(verifyGen2PublicPolicy({ ...v2, policyVersion: GEN2_PUBLIC_POLICY_V2 + 'aaaaaaaa' }, 'regtest')).toEqual({ ok: false, reason: 'the policy version does not follow from the keys' })
  })

  it("the ten keys must differ, a party's two keys included", () => {
    expect(() => gen2PublicPolicyV2('regtest', { ...keys, seller: [keys.seller[0], keys.seller[0]] })).toThrow('the leaf keys must differ')
    expect(() => gen2PublicPolicyV2('regtest', { ...keys, arbiters: [keys.arbiters[0], keys.arbiters[0], keys.arbiters[2]] })).toThrow('the leaf keys must differ')
    expect(() => gen2InternalXpubV2('regtest', { ...keys, buyer: ['xx', keys.buyer[1]] })).toThrow('ten x-only keys are required')
  })
})

describe("Key registration proof for version-2 policies: one key, one slot, one escrow, before the policy exists", () => {
  const challenge = 'ab'.repeat(32)
  const keyOf = (i: number, slot: 0 | 2) => accounts[i].derive(`m/${slot}/0`)
  const fields = (over: Partial<Gen2KeyProofFields> = {}): Gen2KeyProofFields =>
    ({ network: 'regtest', escrowId: 'esc_v2', role: 'SELLER', slot: 2, key: hex(keyOf(1, 2).publicKey!.subarray(1)), challenge, ...over })
  /** Signs the request's virtual input on its one-key leaf with the account's slot key, as the holder's signer does. */
  const sign = (f: Gen2KeyProofFields, i: number) => {
    const r = gen2KeyProofRequest(f)
    const sighash = r.toSign.hashForWitnessV1(0, [Buffer.from(r.outputScript, 'hex')], [1n], bitcoin.Transaction.SIGHASH_DEFAULT, gen2TapleafHash(Buffer.from(r.leaf, 'hex')))
    return hex(ecc.signSchnorr(sighash, keyOf(i, f.slot).privateKey!))
  }
  const once = () => { const used = new Set<string>(); return (f: Gen2KeyProofFields) => !used.has(f.challenge) && !!used.add(f.challenge) }

  it("verifies from the fields alone, and the challenge is single-use", async () => {
    const f = fields()
    const sig = sign(f, 1)
    const consume = once()
    expect(await verifyGen2KeyProof(f, sig, consume)).toBe(true)
    expect(await verifyGen2KeyProof(f, sig, consume)).toBe(false)
    const r = gen2KeyProofRequest(f)
    expect(r.input.keypathSuffix).toBe('/2/0')
    expect(r.opReturnNote).toBe('Sails key registration proof - moves no funds')
    expect(r.descriptor).toBe(`tr(${r.internalKey},pk(${f.key}))`)
  })

  it("a proof for one slot, role or escrow is refused for any other", async () => {
    const f = fields()
    const sig = sign(f, 1)
    const yes = () => true
    expect(await verifyGen2KeyProof({ ...f, slot: 0 }, sig, yes)).toBe(false)
    expect(await verifyGen2KeyProof({ ...f, role: 'BUYER' }, sig, yes)).toBe(false)
    expect(await verifyGen2KeyProof({ ...f, escrowId: 'esc_other' }, sig, yes)).toBe(false)
    expect(await verifyGen2KeyProof({ ...f, network: 'testnet' }, sig, yes)).toBe(false)
    expect(await verifyGen2KeyProof({ ...f, challenge: 'cd'.repeat(32) }, sig, yes)).toBe(false)
    // Another key's signature, or the right key signing for another slot, is refused.
    expect(await verifyGen2KeyProof(f, sign({ ...f, key: hex(keyOf(0, 2).publicKey!.subarray(1)) }, 0), yes)).toBe(false)
    expect(gen2KeyProofRequest({ ...f, slot: 0 }).outputScript).not.toBe(gen2KeyProofRequest(f).outputScript)
  })

  it("its signature verifies on no real escrow leaf and is no key possession proof", async () => {
    const f = fields({ slot: 0, key: escrow.derivedKeys.seller[0] })
    const sig = sign(f, 1)
    expect(await verifyGen2KeyProof(f, sig, () => true)).toBe(true)
    const { toSign } = gen2KeyProofRequest(f)
    for (const leaf of Object.values(escrow.leaves)) {
      const real = toSign.hashForWitnessV1(0, [Buffer.from(escrow.outputScript, 'hex')], [1n], bitcoin.Transaction.SIGHASH_DEFAULT, gen2TapleafHash(Buffer.from(leaf, 'hex')))
      expect(ecc.verifySchnorr(real, Buffer.from(f.key, 'hex'), Buffer.from(sig, 'hex'))).toBe(false)
    }
    expect(await verifyGen2KeyPossession({ network: 'regtest', escrowId: 'esc_v2', role: 'SELLER', challenge }, sig, escrow, () => true)).toBe(false)
  })

  it("refuses malformed fields without throwing", async () => {
    expect(await verifyGen2KeyProof(fields({ key: 'zz' }), 'aa'.repeat(64), () => true)).toBe(false)
    expect(await verifyGen2KeyProof(fields({ slot: 1 as 0 }), 'aa'.repeat(64), () => true)).toBe(false)
    expect(() => gen2KeyProofRequest(fields({ role: 'NOBODY' as 'BUYER' }))).toThrow('unknown role')
  })
})

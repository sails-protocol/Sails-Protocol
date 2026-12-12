import { HDKey } from '@scure/bip32'
import * as bitcoin from 'bitcoinjs-lib'
import * as ecc from '@bitcoinerlab/secp256k1'
import {
  buildGen2Policy, gen2EscrowFromPolicy, gen2PossessionMessage, gen2PossessionRequest, gen2TapleafHash, gen2DestinationRequest, gen2DestinationMessage,
  verifyGen2KeyPossession, verifyGen2Destination, gen2PublicPolicy, gen2PublicPolicyFromKeys, verifyGen2PublicPolicy, gen2ProofPsbt,
  GEN2_POSSESSION_NOTE, type Gen2PublicPolicy, type Gen2PossessionFields,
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
    ["an address", (p: Gen2PublicPolicy) => ({ ...p, address: 'bcrt1pw508d6qejxtdg4y5r3zarvary0c5xw7kw508d6qejxtdg4y5r3zarvary0c5xw7kt5nd6y' })],
    ["an output script", (p: Gen2PublicPolicy) => ({ ...p, outputScript: '51' + '20' + '00'.repeat(32) })],
    ["a leaf", (p: Gen2PublicPolicy) => ({ ...p, leaves: { ...p.leaves, sellerQuorum: p.leaves.buyerQuorum } })],
    ["the descriptor", (p: Gen2PublicPolicy) => ({ ...p, descriptor: p.descriptor.replace('multi_a(2,', 'multi_a(1,') })],
    ["the checksum", (p: Gen2PublicPolicy) => ({ ...p, publicDescriptorChecksum: 'qqqqqqqq' })],
    ["a repeated key", (p: Gen2PublicPolicy) => ({ ...p, derivedKeys: { ...p.derivedKeys, seller: [p.derivedKeys.buyer[0], p.derivedKeys.seller[1]] as [string, string] } })],
  ])("refuses a policy with a changed %s", (_what, change) => {
    expect(verifyGen2PublicPolicy(change(pub), 'regtest').ok).toBe(false)
  })
})

describe("Generation-2 proof PSBT from the public policy", () => {
  const F: Gen2PossessionFields = { network: 'regtest', escrowId: 'bd8b6483-5a94-494f-8d48-fc5e951c12ea', role: 'BUYER', challenge: '76'.repeat(32) }

  it.each([[0, 'BUYER'], [2, 'ARBITER_1']] as const)("is the possession transaction the node verifies, signable by the %s's own key", async (i, role) => {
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

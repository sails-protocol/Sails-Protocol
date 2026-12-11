import * as fs from 'fs'
import * as path from 'path'
import * as bitcoin from 'bitcoinjs-lib'
import * as ecc from '@bitcoinerlab/secp256k1'
import { HDKey } from '@scure/bip32'
import { buildGen2Policy, deviceAddressMatchesGen2Escrow, gen2EscrowFromPolicy, gen2TapleafHash, type Gen2Role } from '../src/modules/gen2-escrow'
import {
  canonicalJson, checkGen2SignedPsbt, finalizeGen2Psbt, gen2RecoveryFile, gen2SpendPsbt, openGen2RecoveryFile, type Gen2SpendRequest,
} from '../src/modules/gen2-spend'

bitcoin.initEccLib(ecc)
const TEST_VERSIONS = { private: 0x04358394, public: 0x043587cf }
const ROLES: Gen2Role[] = ['BUYER', 'SELLER', 'ARBITER_1', 'ARBITER_2', 'ARBITER_3']
// Test keys only: per-escrow accounts m/86'/1'/0' of five fixed test seeds.
const accounts = ROLES.map((_, i) => HDKey.fromMasterSeed(new Uint8Array(32).fill(i + 1), TEST_VERSIONS).derive("m/86'/1'/0'"))
const policy = buildGen2Policy({ buyer: accounts[0].publicExtendedKey, seller: accounts[1].publicExtendedKey, arbiters: [accounts[2].publicExtendedKey, accounts[3].publicExtendedKey, accounts[4].publicExtendedKey] }, 'regtest')
const escrow = gen2EscrowFromPolicy(policy, 'regtest')
const funded = { txid: 'ab'.repeat(32), vout: 1, amountSats: 100_000n }
const PAYOUT = 'bcrt1q6rz28mcfaxtmd6v789l9rrlrusdprr9pz3cppk' // regtest P2WPKH, test address
const req = (over: Partial<Gen2SpendRequest> = {}): Gen2SpendRequest => ({ funded, path: 'BILATERAL', outputs: [{ address: PAYOUT, valueSats: 99_000n }], maxFeeRateSatPerVb: 10, ...over })

const branchOf = (role: Gen2Role, r: Gen2SpendRequest) => (r.path === 'BILATERAL' ? 0 : role.startsWith('ARBITER') ? (r.path === 'BUYER_WITH_QUORUM' ? 0 : 2) : 2)
const leafScript = (r: Gen2SpendRequest) => Buffer.from(r.path === 'BILATERAL' ? escrow.leaves.buyerSeller : r.path === 'BUYER_WITH_QUORUM' ? escrow.leaves.buyerQuorum : escrow.leaves.sellerQuorum, 'hex')

function sign(b64: string, r: Gen2SpendRequest, roles: Gen2Role[], opts: { badLength?: boolean; leaf?: Uint8Array } = {}): string {
  const psbt = bitcoin.Psbt.fromBase64(b64, { network: bitcoin.networks.regtest })
  const tx = bitcoin.Transaction.fromBuffer(psbt.data.getTransaction())
  const leafHash = gen2TapleafHash(opts.leaf ?? leafScript(r))
  const sighash = tx.hashForWitnessV1(0, [Buffer.from(escrow.outputScript, 'hex')], [r.funded.amountSats], bitcoin.Transaction.SIGHASH_DEFAULT, leafHash)
  const sigs = roles.map((role) => {
    const k = accounts[ROLES.indexOf(role)].deriveChild(branchOf(role, r)).deriveChild(0)
    const sig = ecc.signSchnorr(sighash, k.privateKey!)
    return { pubkey: k.publicKey!.subarray(1), leafHash, signature: opts.badLength ? Uint8Array.from([...sig, 0x01]) : sig }
  })
  psbt.updateInput(0, { tapScriptSig: sigs })
  return psbt.toBase64()
}

describe("gen2 spend PSBT", () => {
  it("one input at the escrow outpoint, fixed locktime and sequence, only the chosen leaf and its derivations", () => {
    const psbt = bitcoin.Psbt.fromBase64(gen2SpendPsbt(policy, 'regtest', req({ path: 'SELLER_WITH_QUORUM' })), { network: bitcoin.networks.regtest })
    expect(psbt.txInputs).toHaveLength(1)
    expect(Buffer.from(psbt.txInputs[0].hash).reverse().toString('hex')).toBe(funded.txid)
    expect(psbt.txInputs[0].index).toBe(1)
    expect(psbt.txInputs[0].sequence).toBe(0xfffffffd)
    expect(psbt.locktime).toBe(0)
    const input = psbt.data.inputs[0]
    expect(input.tapLeafScript).toHaveLength(1)
    expect(Buffer.from(input.tapLeafScript![0].script).toString('hex')).toBe(escrow.leaves.sellerQuorum)
    expect(input.tapBip32Derivation!.map((d) => d.path)).toEqual(['m/2/0', 'm/2/0', 'm/2/0', 'm/2/0'])
    expect(Buffer.from(input.witnessUtxo!.script).toString('hex')).toBe(escrow.outputScript)
  })

  it("refuses: fee above the cap, dust, an address of another network, outputs above the amount, no cap", () => {
    expect(() => gen2SpendPsbt(policy, 'regtest', req({ outputs: [{ address: PAYOUT, valueSats: 50_000n }] }))).toThrow('above the cap')
    expect(() => gen2SpendPsbt(policy, 'regtest', req({ outputs: [{ address: PAYOUT, valueSats: 98_000n }, { address: PAYOUT, valueSats: 100n }] }))).toThrow('dust')
    expect(() => gen2SpendPsbt(policy, 'regtest', req({ outputs: [{ address: 'tb1q6rz28mcfaxtmd6v789l9rrlrusdprr9pz3cppk', valueSats: 99_000n }] }))).toThrow()
    expect(() => gen2SpendPsbt(policy, 'regtest', req({ outputs: [{ address: PAYOUT, valueSats: 100_001n }] }))).toThrow('exceed')
    expect(() => gen2SpendPsbt(policy, 'regtest', req({ maxFeeRateSatPerVb: Infinity }))).toThrow('cap')
  })
})

describe("gen2 signed PSBT check and finalization", () => {
  it("bilateral: both parties, witness sig(seller), sig(buyer), script, control block", () => {
    const r = req()
    const signed = sign(gen2SpendPsbt(policy, 'regtest', r), r, ['BUYER', 'SELLER'])
    expect(checkGen2SignedPsbt(signed, policy, 'regtest', r)).toMatchObject({ ok: true, complete: true, signers: ['BUYER', 'SELLER'], discarded: 0 })
    const tx = bitcoin.Transaction.fromHex(finalizeGen2Psbt(signed, policy, 'regtest', r))
    const w = tx.ins[0].witness
    expect(w).toHaveLength(4)
    const keyOf = (role: Gen2Role) => accounts[ROLES.indexOf(role)].deriveChild(0).deriveChild(0).publicKey!.subarray(1)
    const sighash = tx.hashForWitnessV1(0, [Buffer.from(escrow.outputScript, 'hex')], [funded.amountSats], bitcoin.Transaction.SIGHASH_DEFAULT, gen2TapleafHash(leafScript(r)))
    expect(ecc.verifySchnorr(sighash, keyOf('SELLER'), w[0])).toBe(true)
    expect(ecc.verifySchnorr(sighash, keyOf('BUYER'), w[1])).toBe(true)
    expect(Buffer.from(w[2]).toString('hex')).toBe(escrow.leaves.buyerSeller)
  })

  it("quorum with all 3 operators signed: exactly 2 go in the witness, an empty slot for the third, sig(party) on top", () => {
    const r = req({ path: 'BUYER_WITH_QUORUM' })
    const signed = sign(gen2SpendPsbt(policy, 'regtest', r), r, ['BUYER', 'ARBITER_1', 'ARBITER_2', 'ARBITER_3'])
    const w = bitcoin.Transaction.fromHex(finalizeGen2Psbt(signed, policy, 'regtest', r)).ins[0].witness
    expect(w.map((x) => x.length)).toEqual([0, 64, 64, 64, leafScript(r).length, 33 + 32 * 2]) // control block: version+internal key, 2 hashes deep
  })

  it("one operator is not enough; parties without the quorum leaf key are not enough", () => {
    const r = req({ path: 'SELLER_WITH_QUORUM' })
    const one = sign(gen2SpendPsbt(policy, 'regtest', r), r, ['SELLER', 'ARBITER_2'])
    expect(checkGen2SignedPsbt(one, policy, 'regtest', r)).toMatchObject({ ok: true, complete: false, signers: ['SELLER', 'ARBITER_2'] })
    expect(() => finalizeGen2Psbt(one, policy, 'regtest', r)).toThrow('not enough signatures')
    const opsOnly = sign(gen2SpendPsbt(policy, 'regtest', r), r, ['ARBITER_1', 'ARBITER_2', 'ARBITER_3'])
    expect(checkGen2SignedPsbt(opsOnly, policy, 'regtest', r)).toMatchObject({ ok: true, complete: false })
  })

  it("refuses a 65-byte signature, a signature for another leaf, and a different transaction", () => {
    const r = req()
    const base = gen2SpendPsbt(policy, 'regtest', r)
    expect(checkGen2SignedPsbt(sign(base, r, ['BUYER'], { badLength: true }), policy, 'regtest', r)).toEqual({ ok: false, reason: 'only 64-byte signatures (SIGHASH_DEFAULT) are accepted' })
    // BUYER's /0/0 key is not in the buyerQuorum leaf (that leaf uses BUYER /2/0): a key outside its leaf.
    expect(checkGen2SignedPsbt(sign(base, r, ['BUYER'], { leaf: Buffer.from(escrow.leaves.buyerQuorum, 'hex') }), policy, 'regtest', r)).toEqual({ ok: false, reason: 'a signature from a key outside its leaf' })
    const other = req({ outputs: [{ address: PAYOUT, valueSats: 98_999n }] })
    expect(checkGen2SignedPsbt(sign(gen2SpendPsbt(policy, 'regtest', other), other, ['BUYER', 'SELLER']), policy, 'regtest', r)).toEqual({ ok: false, reason: 'not the transaction of this decision' })
  })
})

describe("gen2 signatures for another leaf of the same escrow", () => {
  // A wallet that knows the whole policy signs every leaf it is in. Valid ones for another leaf are dropped (X1-X3).
  const r = req({ path: 'SELLER_WITH_QUORUM' })
  const other = req({ path: 'BUYER_WITH_QUORUM' })
  const addSigs = (b64: string, from: string) => {
    const p = bitcoin.Psbt.fromBase64(b64, { network: bitcoin.networks.regtest })
    const extra = bitcoin.Psbt.fromBase64(from, { network: bitcoin.networks.regtest }).data.inputs[0].tapScriptSig!
    p.updateInput(0, { tapScriptSig: extra }) // updateInput appends
    return p.toBase64()
  }
  // Same transaction for both paths: same outputs, so the BUYER_WITH_QUORUM signatures sign this very tx via another leaf.
  const sameTx = (path: Gen2SpendRequest['path']) => sign(gen2SpendPsbt(policy, 'regtest', req({ path })), req({ path }), path === 'SELLER_WITH_QUORUM' ? ['SELLER', 'ARBITER_1', 'ARBITER_3'] : ['ARBITER_1', 'ARBITER_2'])

  it("valid extra signatures are dropped from the clean PSBT and the spend still finalizes", () => {
    const mixed = addSigs(sameTx('SELLER_WITH_QUORUM'), sameTx('BUYER_WITH_QUORUM'))
    const c = checkGen2SignedPsbt(mixed, policy, 'regtest', r)
    expect(c).toMatchObject({ ok: true, complete: true, signers: ['SELLER', 'ARBITER_1', 'ARBITER_3'], discarded: 2 })
    if (!c.ok) throw new Error('unreachable')
    const clean = bitcoin.Psbt.fromBase64(c.psbt, { network: bitcoin.networks.regtest }).data.inputs[0]
    expect(clean.tapScriptSig).toHaveLength(3)
    expect(clean.tapScriptSig!.every((s) => Buffer.from(s.leafHash).equals(Buffer.from(gen2TapleafHash(leafScript(r)))))).toBe(true)
    expect(clean.tapLeafScript).toHaveLength(1)
    expect(bitcoin.Transaction.fromHex(finalizeGen2Psbt(mixed, policy, 'regtest', r)).ins[0].witness).toHaveLength(6)
  })

  it("extra signatures that are invalid, 65 bytes, of another transaction or from a key outside their leaf are refused", () => {
    const good = sameTx('SELLER_WITH_QUORUM')
    const tamper = (f: (s: { pubkey: Uint8Array; leafHash: Uint8Array; signature: Uint8Array }) => void, src = sameTx('BUYER_WITH_QUORUM')) => {
      const p = bitcoin.Psbt.fromBase64(src, { network: bitcoin.networks.regtest })
      const sigs = p.data.inputs[0].tapScriptSig!.map((s) => ({ ...s, signature: Uint8Array.from(s.signature) }))
      f(sigs[0])
      const q = bitcoin.Psbt.fromBase64(good, { network: bitcoin.networks.regtest })
      q.updateInput(0, { tapScriptSig: [sigs[0]] }) // updateInput appends
      return q.toBase64()
    }
    expect(checkGen2SignedPsbt(tamper((s) => { s.signature[5] ^= 1 }), policy, 'regtest', r)).toEqual({ ok: false, reason: 'an invalid signature' })
    expect(checkGen2SignedPsbt(tamper((s) => { s.signature = Uint8Array.from([...s.signature, 1]) }), policy, 'regtest', r)).toEqual({ ok: false, reason: 'only 64-byte signatures (SIGHASH_DEFAULT) are accepted' })
    const otherTx = req({ path: 'BUYER_WITH_QUORUM', outputs: [{ address: PAYOUT, valueSats: 98_999n }] })
    const fromOtherTx = sign(gen2SpendPsbt(policy, 'regtest', otherTx), otherTx, ['ARBITER_1'])
    expect(checkGen2SignedPsbt(tamper(() => undefined, fromOtherTx), policy, 'regtest', r)).toEqual({ ok: false, reason: 'an invalid signature' })
    const outsider = accounts[0].deriveChild(0).deriveChild(0).publicKey!.subarray(1) // BUYER bilateral key, not in buyerQuorum
    expect(checkGen2SignedPsbt(tamper((s) => { s.pubkey = outsider }), policy, 'regtest', r)).toEqual({ ok: false, reason: 'a signature from a key outside its leaf' })
    expect(checkGen2SignedPsbt(tamper((s) => { s.leafHash = new Uint8Array(32).fill(7) }), policy, 'regtest', r)).toEqual({ ok: false, reason: 'a signature for a leaf outside this escrow' })
    void other
  })
})

describe("gen2 device address check bound to the escrow's network", () => {
  it("a testnet escrow accepts only tb1; a regtest escrow bcrt1 or tb1", () => {
    const script = Buffer.from(escrow.outputScript, 'hex')
    const tb = bitcoin.address.fromOutputScript(script, bitcoin.networks.testnet)
    const bcrt = bitcoin.address.fromOutputScript(script, bitcoin.networks.regtest)
    expect(deviceAddressMatchesGen2Escrow(tb, escrow, 'testnet')).toBe(true)
    expect(deviceAddressMatchesGen2Escrow(bcrt, escrow, 'testnet')).toBe(false)
    expect(deviceAddressMatchesGen2Escrow(bcrt, escrow, 'regtest')).toBe(true)
  })
})

describe("gen2 escrow recovery file", () => {
  const text = gen2RecoveryFile(policy, 'regtest', 'SELLER', funded)
  const own = accounts[1].publicExtendedKey
  const chain = (over: Partial<{ scriptHex: string; valueSats: bigint; spent: boolean }> | null = {}) => async () =>
    over === null ? null : { scriptHex: escrow.outputScript, valueSats: funded.amountSats, spent: false, ...over }

  it("canonical JSON digest excludes itself (fixed vector)", () => {
    expect(canonicalJson({ b: 1, a: [{ d: 'x', c: true }] })).toBe('{"a":[{"c":true,"d":"x"}],"b":1}')
    const parsed = JSON.parse(text)
    expect(Object.keys(parsed)).toEqual([...Object.keys(parsed)].sort())
    expect(text).not.toMatch(/prv/)
  })

  it("opens with the person's own key and an unspent funded output from their own source", async () => {
    const r = await openGen2RecoveryFile(text, { network: 'regtest', ownXpub: own, readOutput: chain() })
    expect(r).toMatchObject({ ok: true, role: 'SELLER', funded })
  })

  it("refuses corrupted, another network, another escrow, already spent, not found, and someone else's key", async () => {
    const env = { network: 'regtest' as const, ownXpub: own }
    const corrupted = text.replace('"vout":1', '"vout":2')
    expect(await openGen2RecoveryFile(corrupted, { ...env, readOutput: chain() })).toEqual({ ok: false, reason: 'the file is corrupted' })
    expect(await openGen2RecoveryFile(text, { ...env, network: 'testnet', readOutput: chain() })).toMatchObject({ ok: false, reason: 'the file is for regtest, not testnet' })
    expect(await openGen2RecoveryFile(text, { ...env, readOutput: chain({ scriptHex: '5120' + '00'.repeat(32) }) })).toEqual({ ok: false, reason: 'the file is for another escrow' })
    expect(await openGen2RecoveryFile(text, { ...env, readOutput: chain({ spent: true }) })).toEqual({ ok: false, reason: 'this escrow was already spent' })
    expect(await openGen2RecoveryFile(text, { ...env, readOutput: chain(null) })).toEqual({ ok: false, reason: 'the escrow output was not found' })
    expect(await openGen2RecoveryFile(text, { ...env, ownXpub: accounts[0].publicExtendedKey, readOutput: chain() })).toEqual({ ok: false, reason: 'your key is not at your role in this policy' })
    expect(await openGen2RecoveryFile('{"hello":1}', { ...env, readOutput: chain() })).toEqual({ ok: false, reason: 'this is not an escrow recovery file' })
  })
})

describe("SDK public entry", () => {
  it("exposes nothing of the Gen-2 escrow (an integrating wallet never builds policies or PSBTs)", () => {
    const index = fs.readFileSync(path.join(__dirname, '../src/index.ts'), 'utf8')
    const exported = index.split('\n').filter((l) => !l.trim().startsWith('//')).join('\n')
    expect(exported).not.toMatch(/gen2|Gen2|GEN2/)
  })
})

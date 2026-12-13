import * as fs from 'fs'
import * as path from 'path'
import * as bitcoin from 'bitcoinjs-lib'
import * as ecc from '@bitcoinerlab/secp256k1'
import { HDKey } from '@scure/bip32'
import { buildGen2Policy, deviceAddressMatchesGen2Escrow, gen2DestinationRequest, gen2EscrowFromPolicy, gen2PossessionRequest, gen2PublicPolicy, gen2PublicPolicyV2, gen2TapleafHash, type Gen2Role } from '../src/modules/gen2-escrow'
import {
  canonicalJson, gen2PublicSpendSummary, gen2RecoveryFile, openGen2RecoveryFile, gen2RecoveryFileV3, openGen2RecoveryFileV3, checkGen2SignedPsbt, finalizeGen2Psbt, gen2SpendFee, gen2SpendPsbt, gen2SpendSummary, GEN2_MAX_FEE_PROPORTION_BPS, GEN2_MAX_FEE_RATE_SAT_PER_VB, type Gen2SpendRequest,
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

  it("the fee at the cap is accepted exactly; one sat more is refused; the quorum leaf costs more than the bilateral one", () => {
    for (const path of ['BILATERAL', 'BUYER_WITH_QUORUM', 'SELLER_WITH_QUORUM'] as const) {
      const fee = gen2SpendFee(policy, 'regtest', { funded, path, address: PAYOUT, maxFeeRateSatPerVb: 10, feeRateSatPerVb: 10 })
      expect(() => gen2SpendPsbt(policy, 'regtest', req({ path, outputs: [{ address: PAYOUT, valueSats: funded.amountSats - fee }] }))).not.toThrow()
      expect(() => gen2SpendPsbt(policy, 'regtest', req({ path, outputs: [{ address: PAYOUT, valueSats: funded.amountSats - fee - 1n }] }))).toThrow('above the cap')
    }
    const at = (path: 'BILATERAL' | 'SELLER_WITH_QUORUM') => gen2SpendFee(policy, 'regtest', { funded, path, address: PAYOUT, maxFeeRateSatPerVb: 10, feeRateSatPerVb: 10 })
    expect(at('SELLER_WITH_QUORUM')).toBeGreaterThan(at('BILATERAL'))
  })
})

describe("gen2 pilot fee rule: the estimate proposes, the receiver pays, the smaller of 25 sat/vB and 5% limits", () => {
  const limits = { maxFeeRateSatPerVb: GEN2_MAX_FEE_RATE_SAT_PER_VB, maxFeeProportionBps: GEN2_MAX_FEE_PROPORTION_BPS }
  const fee = (rate: number, amountSats = 100_000n, path: 'BILATERAL' | 'SELLER_WITH_QUORUM' = 'BILATERAL') =>
    gen2SpendFee(policy, 'regtest', { funded: { ...funded, amountSats }, path, address: PAYOUT, ...limits, feeRateSatPerVb: rate })

  it("uses the estimate, not the cap: ceil(rate x size); a fractional estimate rounds up", () => {
    expect(GEN2_MAX_FEE_RATE_SAT_PER_VB).toBe(25)
    expect(GEN2_MAX_FEE_PROPORTION_BPS).toBe(500)
    const f2 = fee(2)
    expect(fee(4)).toBe(f2 * 2n)
    expect(fee(1.5)).toBe(BigInt(Math.ceil(Number(f2) * 0.75)))
    expect(fee(GEN2_MAX_FEE_RATE_SAT_PER_VB)).toBeGreaterThan(fee(2))
  })

  it("refuses no estimate or one above 25 sat/vB; nothing is proposed and the cap is never raised", () => {
    for (const bad of [0, -1, NaN, Infinity]) expect(() => fee(bad)).toThrow('no usable fee estimate')
    expect(() => fee(25.01)).toThrow('above the cap of 25 sat/vB')
  })

  it("the limit is the smaller one: 5% of a small escrow refuses a rate that 25 sat/vB would allow", () => {
    const f = fee(10, 100_000n)
    expect(f * 20n).toBeLessThanOrEqual(100_000n) // within 5% at 100k
    const small = (f * 20n) - 1n // 5% of this amount is just under the fee
    expect(() => fee(10, small)).toThrow('above 5% of the escrow amount')
    expect(() => gen2SpendPsbt(policy, 'regtest', { ...req({ funded: { ...funded, amountSats: small }, outputs: [{ address: PAYOUT, valueSats: small - f }] }), ...limits })).toThrow('above 5%')
  })

  it("net = gross - fee, below dust is refused", () => {
    const f = fee(3)
    const r: Gen2SpendRequest = { funded, path: 'BILATERAL', outputs: [{ address: PAYOUT, valueSats: funded.amountSats - f }], ...limits }
    expect(gen2SpendSummary(gen2SpendPsbt(policy, 'regtest', r), policy, 'regtest', r)).toMatchObject({ grossSats: 100_000n, feeSats: f, netSats: 100_000n - f, address: PAYOUT })
    expect(() => gen2SpendFee(policy, 'regtest', { funded: { ...funded, amountSats: 300n }, path: 'BILATERAL', address: PAYOUT, maxFeeRateSatPerVb: 25, feeRateSatPerVb: 1 })).toThrow('dust')
  })

  it("the signer's summary comes from the PSBT: another transaction, or a fee over the pilot limit whatever the request says, is refused", () => {
    const f = fee(3)
    const r: Gen2SpendRequest = { funded, path: 'BILATERAL', outputs: [{ address: PAYOUT, valueSats: funded.amountSats - f }], ...limits }
    const s = gen2SpendSummary(gen2SpendPsbt(policy, 'regtest', r), policy, 'regtest', r)
    expect(s.feeRateSatPerVb).toBeGreaterThan(2.9)
    expect(s.feeRateSatPerVb).toBeLessThanOrEqual(3)
    const other = gen2SpendPsbt(policy, 'regtest', { ...r, outputs: [{ address: PAYOUT, valueSats: funded.amountSats - f - 1n }] })
    expect(() => gen2SpendSummary(other, policy, 'regtest', r)).toThrow('not the transaction of this decision')
    const loose: Gen2SpendRequest = { funded, path: 'BILATERAL', outputs: [{ address: PAYOUT, valueSats: 90_000n }], maxFeeRateSatPerVb: 200 }
    expect(() => gen2SpendSummary(gen2SpendPsbt(policy, 'regtest', loose), policy, 'regtest', loose)).toThrow(/above/)
    expect(() => gen2SpendSummary('not a psbt', policy, 'regtest', r)).toThrow('not a PSBT')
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

describe("a proof signature never serves a real spend", () => {
  it("possession and destination signatures of the same key and leaf are invalid in the escrow's spend", () => {
    const r = req()
    const leafHash = gen2TapleafHash(leafScript(r))
    const key = accounts[0].deriveChild(0).deriveChild(0)
    const proofs = [
      gen2PossessionRequest({ network: 'regtest', escrowId: 'esc_test_1', role: 'BUYER', challenge: '11'.repeat(32) }, escrow).toSign,
      gen2DestinationRequest({ network: 'regtest', escrowId: 'esc_test_1', role: 'BUYER', funded, address: PAYOUT }, escrow).toSign,
    ]
    for (const toSign of proofs) {
      const sighash = toSign.hashForWitnessV1(0, [Buffer.from(escrow.outputScript, 'hex')], [1n], bitcoin.Transaction.SIGHASH_DEFAULT, leafHash)
      const psbt = bitcoin.Psbt.fromBase64(gen2SpendPsbt(policy, 'regtest', r), { network: bitcoin.networks.regtest })
      psbt.updateInput(0, { tapScriptSig: [{ pubkey: key.publicKey!.subarray(1), leafHash, signature: ecc.signSchnorr(sighash, key.privateKey!) }] })
      expect(checkGen2SignedPsbt(psbt.toBase64(), policy, 'regtest', r)).toEqual({ ok: false, reason: 'an invalid signature' })
    }
  })
})

describe("gen2 escrow recovery file", () => {
  const text = gen2RecoveryFile(policy, 'regtest', 'SELLER', funded, 'esc_test_1')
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
    expect(r).toMatchObject({ ok: true, escrowId: 'esc_test_1', role: 'SELLER', funded })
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

  // Rewrites the file's content and recomputes its digest, as someone editing it on purpose would.
  const rewrite = (f: (c: Record<string, unknown>) => void) => {
    const { digest, ...c } = JSON.parse(text)
    void digest
    f(c)
    return canonicalJson({ ...c, digest: require('crypto').createHash('sha256').update(canonicalJson(c)).digest('hex') })
  }

  it("is version 2 with the escrow's address; a version 1 file is refused, never read as 2", async () => {
    expect(JSON.parse(text)).toMatchObject({ version: 2, address: escrow.address })
    expect(escrow.address).toMatch(/^bcrt1p/)
    const v1 = rewrite((c) => { c.version = 1; delete c.address })
    expect(await openGen2RecoveryFile(v1, { network: 'regtest', ownXpub: own, readOutput: chain() })).toEqual({ ok: false, reason: 'this recovery file version is not supported' })
  })

  it("compares the address by script and checks the network apart: another escrow's address or another network's prefix is refused", async () => {
    const env = { network: 'regtest' as const, ownXpub: own, readOutput: chain() }
    const otherScript = Buffer.from('5120' + '79be667ef9dcbbac55a06295ce870b07029bfcdb2dce28d959f2815b16f81798', 'hex') // a valid key that is not this escrow's
    const otherEscrow = rewrite((c) => { c.address = bitcoin.address.fromOutputScript(otherScript, bitcoin.networks.regtest) })
    expect(await openGen2RecoveryFile(otherEscrow, env)).toEqual({ ok: false, reason: 'the address in the file does not match the policy' })
    // Same script, mainnet prefix: one script does not prove the network.
    const mainnetPrefix = rewrite((c) => { c.address = bitcoin.address.fromOutputScript(Buffer.from(escrow.outputScript, 'hex'), bitcoin.networks.bitcoin) })
    expect(await openGen2RecoveryFile(mainnetPrefix, env)).toEqual({ ok: false, reason: 'the address in the file does not match the policy' })
    // The network field itself is checked on its own, before the address.
    const otherNetwork = rewrite((c) => { c.network = 'testnet' })
    expect(await openGen2RecoveryFile(otherNetwork, env)).toMatchObject({ ok: false, reason: 'the file is for testnet, not regtest' })
    // A hardware signer shows a regtest escrow as tb1: same script, accepted for regtest only.
    const tb1 = rewrite((c) => { c.address = bitcoin.address.fromOutputScript(Buffer.from(escrow.outputScript, 'hex'), bitcoin.networks.testnet) })
    expect(await openGen2RecoveryFile(tb1, env)).toMatchObject({ ok: true })
  })
})

describe("gen2 spend under a version-2 public policy (ten leaf keys, no xpub)", () => {
  const { internal: _i, ...keys } = escrow.derivedKeys
  void _i
  const v2 = gen2PublicPolicyV2('regtest', keys)
  const signV2 = (b64: string, r: Gen2SpendRequest, roles: Gen2Role[]) => {
    const psbt = bitcoin.Psbt.fromBase64(b64, { network: bitcoin.networks.regtest })
    const tx = bitcoin.Transaction.fromBuffer(psbt.data.getTransaction())
    const leafHash = gen2TapleafHash(leafScript(r))
    const sighash = tx.hashForWitnessV1(0, [Buffer.from(v2.outputScript, 'hex')], [r.funded.amountSats], bitcoin.Transaction.SIGHASH_DEFAULT, leafHash)
    psbt.updateInput(0, { tapScriptSig: roles.map((role) => {
      const k = accounts[ROLES.indexOf(role)].deriveChild(branchOf(role, r)).deriveChild(0)
      return { pubkey: k.publicKey!.subarray(1), leafHash, signature: ecc.signSchnorr(sighash, k.privateKey!) }
    }) })
    return psbt.toBase64()
  }

  it("builds, checks and finalizes a cooperative release and a quorum spend on the version-2 output", () => {
    for (const r of [req(), req({ path: 'BUYER_WITH_QUORUM' })]) {
      const b64 = gen2SpendPsbt(v2, 'regtest', r)
      const input = bitcoin.Psbt.fromBase64(b64).data.inputs[0]
      expect(Buffer.from(input.witnessUtxo!.script).toString('hex')).toBe(v2.outputScript)
      expect(input.tapBip32Derivation!.every((d) => Buffer.from(d.masterFingerprint).toString('hex') === '00000000')).toBe(true)
      const roles: Gen2Role[] = r.path === 'BILATERAL' ? ['BUYER', 'SELLER'] : ['BUYER', 'ARBITER_1', 'ARBITER_3']
      const signed = signV2(b64, r, roles)
      expect(checkGen2SignedPsbt(signed, v2, 'regtest', r)).toMatchObject({ ok: true, complete: true, signers: roles })
      const tx = bitcoin.Transaction.fromHex(finalizeGen2Psbt(signed, v2, 'regtest', r))
      expect(tx.ins[0].witness.length).toBeGreaterThan(2)
      expect(gen2PublicSpendSummary(b64, v2, 'regtest', r.path, funded).txid).toBe(tx.getId())
    }
    expect(gen2SpendFee(v2, 'regtest', { funded, path: 'BILATERAL', maxFeeRateSatPerVb: 10, address: PAYOUT, feeRateSatPerVb: 2 })).toBeGreaterThan(0n)
  })

  it("a signature made for the version-1 output of the same keys is refused; a version-1 public policy does not spend here", () => {
    const r = req()
    const b64 = gen2SpendPsbt(v2, 'regtest', r)
    expect(checkGen2SignedPsbt(sign(b64, r, ['BUYER']), v2, 'regtest', r)).toEqual({ ok: false, reason: 'an invalid signature' })
    expect(() => gen2SpendPsbt(gen2PublicPolicy(policy, 'regtest'), 'regtest', r)).toThrow('a public policy spends here only in version 2')
    expect(() => gen2SpendPsbt({ ...v2, internalXpub: gen2PublicPolicy(policy, 'regtest').internalXpub }, 'regtest', r)).toThrow('the internal key is not the version-2 H')
  })
})

describe("gen2 escrow recovery file, version 3 (version-2 public policy, no xpub)", () => {
  const { internal: _i, ...keys } = escrow.derivedKeys
  void _i
  const v2 = gen2PublicPolicyV2('regtest', keys)
  const v2funded = { txid: 'ef'.repeat(32), vout: 0, amountSats: 50_000n }
  const text = gen2RecoveryFileV3(v2, 'regtest', 'SELLER', v2funded, 'esc_test_3')
  const chain = (over: Partial<{ scriptHex: string; valueSats: bigint; spent: boolean }> | null = {}) => async () =>
    over === null ? null : { scriptHex: v2.outputScript, valueSats: v2funded.amountSats, spent: false, ...over }
  const env = { network: 'regtest' as const, ownKeys: keys.seller, readOutput: chain() }

  it("carries the public policy whole and no extended key; opens with the person's own two keys alone", async () => {
    expect(text).not.toMatch(/tprv|xprv/)
    // The only extended key is @5, which is nobody's key.
    expect(text.match(/tpub[1-9A-HJ-NP-Za-km-z]+/g)).toEqual([v2.internalXpub])
    const parsed = JSON.parse(text)
    expect(parsed).toMatchObject({ version: 3, role: 'SELLER', address: v2.address, outputScript: v2.outputScript })
    expect(parsed.publicPolicy.derivedKeys).toEqual(keys)
    expect(JSON.stringify(parsed)).not.toContain(accounts[1].publicExtendedKey)
    await expect(openGen2RecoveryFileV3(text, env)).resolves.toMatchObject({ ok: true, escrowId: 'esc_test_3', role: 'SELLER', funded: v2funded })
  })

  it("refuses another version, a corrupted file, someone else's keys, another output, a spent or missing output", async () => {
    expect(await openGen2RecoveryFileV3(gen2RecoveryFile(policy, 'regtest', 'SELLER', funded, 'esc_test_1'), env)).toEqual({ ok: false, reason: 'this recovery file version is not supported' })
    expect(await openGen2RecoveryFile(text, { network: 'regtest', ownXpub: accounts[1].publicExtendedKey, readOutput: chain() })).toEqual({ ok: false, reason: 'this recovery file version is not supported' })
    expect(await openGen2RecoveryFileV3(text.replace('"vout":0', '"vout":1'), env)).toEqual({ ok: false, reason: 'the file is corrupted' })
    expect(await openGen2RecoveryFileV3(text, { ...env, ownKeys: keys.buyer })).toEqual({ ok: false, reason: 'your key is not at your role in this policy' })
    expect(await openGen2RecoveryFileV3(text, { ...env, readOutput: chain({ scriptHex: '5120' + '00'.repeat(32) }) })).toEqual({ ok: false, reason: 'the file is for another escrow' })
    expect(await openGen2RecoveryFileV3(text, { ...env, readOutput: chain({ spent: true }) })).toEqual({ ok: false, reason: 'this escrow was already spent' })
    expect(await openGen2RecoveryFileV3(text, { ...env, readOutput: chain(null) })).toEqual({ ok: false, reason: 'the escrow output was not found' })
  })

  it("is written only for a version-2 policy", () => {
    expect(() => gen2RecoveryFileV3(gen2PublicPolicy(policy, 'regtest'), 'regtest', 'SELLER', v2funded, 'esc_test_3')).toThrow('a version-3 file is for a version-2 policy')
  })
})

describe("SDK public entry", () => {
  it("exposes nothing of the Gen-2 escrow (an integrating wallet never builds policies or PSBTs)", () => {
    const index = fs.readFileSync(path.join(__dirname, '../src/index.ts'), 'utf8')
    const exported = index.split('\n').filter((l) => !l.trim().startsWith('//')).join('\n')
    expect(exported).not.toMatch(/gen2|Gen2|GEN2/)
  })
})

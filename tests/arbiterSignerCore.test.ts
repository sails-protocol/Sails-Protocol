// External arbiter signer (scripts/arbiter-signer/core.ts): every refusal, the resumption of the same round and the
// refusal of a different spend of an outpoint already signed. Fake chain view and in-memory ledger; no network.
import nacl from 'tweetnacl'
import * as ecc from 'tiny-secp256k1'
import * as bitcoin from 'bitcoinjs-lib'
import { ECPairFactory } from 'ecpair'
import { signAuthorityDecision, type AuthorityDecisionPayload } from '../src/modules/open-settlement/arbitration-authority'
import { arbiterKey, checkAndSign, SignerRefusal, type Ledger, type SignRequest, type SignerDeps } from '../scripts/arbiter-signer/core'

const network = bitcoin.networks.regtest
const ECPair = ECPairFactory(ecc)
const authority = nacl.sign.keyPair()
const ARBITER = 'arbiter-1'
const FUNDING_TXID = 'aa'.repeat(32)
const VALUE = 100_000
const FEE = 500

function memoryLedger(): Ledger {
  const spends: Record<string, string> = {}
  const decisions: Record<string, string> = {}
  return {
    spendFor: (o) => spends[o],
    outpointFor: (d) => decisions[d],
    record: (o, t, d) => { spends[o] = t; decisions[d] = o },
  }
}

const buyer = ECPair.makeRandom({ network })
const seller = ECPair.makeRandom({ network })
const otherKey = ECPair.makeRandom({ network })

function makeDeps(over: Partial<SignerDeps> = {}): SignerDeps & { spent: { spent: boolean; txid?: string } } {
  const base = { seed: 'signer-seed', network: 'regtest' as const }
  const p2wsh = escrowScript(base)
  const spent: { spent: boolean; txid?: string } = { spent: false }
  return {
    ...base,
    authorities: { [ARBITER]: Buffer.from(authority.publicKey).toString('hex') },
    maxFeeSats: 5_000,
    ledger: memoryLedger(),
    spent,
    explorer: async (path: string) => {
      if (path === `/tx/${FUNDING_TXID}`) return { vout: [{ scriptpubkey: Buffer.from(p2wsh.output!).toString('hex'), value: VALUE }] }
      if (path === `/tx/${FUNDING_TXID}/outspend/0`) return spent
      throw new Error(`unexpected ${path}`)
    },
    ...over,
  }
}

function escrowScript(deps: Pick<SignerDeps, 'seed' | 'network'>, arbiterPub = Buffer.from(arbiterKey(deps, ARBITER).publicKey), m = 2) {
  const pubkeys = [Buffer.from(buyer.publicKey), Buffer.from(seller.publicKey), arbiterPub].sort(Buffer.compare)
  return bitcoin.payments.p2wsh({ redeem: bitcoin.payments.p2ms({ m, pubkeys, network }), network })
}

function decision(over: Partial<AuthorityDecisionPayload> = {}): SignRequest['decision'] {
  const payload: AuthorityDecisionPayload = {
    disputeId: 'dispute-1', escrowId: 'escrow-1', appealRound: 0, authorityId: ARBITER,
    outcome: 'RELEASE', buyerBps: null, issuedAt: '2026-12-05T00:00:00.000Z', ...over,
  }
  return { ...payload, signature: signAuthorityDecision(payload, authority.secretKey) }
}

function round(opts: { p2wsh?: ReturnType<typeof escrowScript>; fee?: number; outputs?: number; extraInput?: boolean; vout?: number; to?: string } = {}): string {
  const p2wsh = opts.p2wsh ?? escrowScript({ seed: 'signer-seed', network: 'regtest' })
  const psbt = new bitcoin.Psbt({ network })
  psbt.addInput({ hash: FUNDING_TXID, index: opts.vout ?? 0, witnessUtxo: { script: p2wsh.output!, value: BigInt(VALUE) }, witnessScript: p2wsh.redeem!.output! })
  if (opts.extraInput) psbt.addInput({ hash: 'bb'.repeat(32), index: 0, witnessUtxo: { script: p2wsh.output!, value: 1000n }, witnessScript: p2wsh.redeem!.output! })
  const to = opts.to ?? bitcoin.payments.p2wpkh({ pubkey: Buffer.from(buyer.publicKey), network }).address!
  const outputs = opts.outputs ?? 1
  const total = VALUE - (opts.fee ?? FEE)
  for (let i = 0; i < outputs; i++) psbt.addOutput({ address: to, value: BigInt(Math.floor(total / outputs)) })
  return psbt.toBase64()
}

const request = (over: Partial<SignRequest> = {}): SignRequest => ({
  psbtBase64: round(), outpoint: { txid: FUNDING_TXID, vout: 0 }, arbiterId: ARBITER, decision: decision(), ...over,
})

async function refusal(req: SignRequest, deps: SignerDeps): Promise<string> {
  const err = await checkAndSign(req, deps).then(() => null, (e: unknown) => e)
  expect(err).toBeInstanceOf(SignerRefusal)
  return (err as SignerRefusal).code
}

describe("arbiter signer: a valid ruling round is co-signed once, by the committed arbiter key", () => {
  it("signs input 0 with the arbiter key in the script and records the outpoint", async () => {
    const deps = makeDeps()
    const { signedPsbtBase64, txid } = await checkAndSign(request(), deps)
    const signed = bitcoin.Psbt.fromBase64(signedPsbtBase64, { network })
    const sig = signed.data.inputs[0].partialSig!
    expect(sig).toHaveLength(1)
    expect(Buffer.from(sig[0].pubkey).equals(Buffer.from(arbiterKey(deps, ARBITER).publicKey))).toBe(true)
    expect(signed.validateSignaturesOfInput(0, (pub, msg, s) => ecc.verify(msg, pub, s))).toBe(true)
    expect(deps.ledger.spendFor(`${FUNDING_TXID}:0`)).toBe(txid)
    expect(deps.ledger.outpointFor('dispute-1')).toBe(`${FUNDING_TXID}:0`)
  })

  it("resumption: the same round is signed again, also after it was broadcast", async () => {
    const deps = makeDeps()
    const first = await checkAndSign(request(), deps)
    deps.spent.spent = true
    deps.spent.txid = first.txid
    const again = await checkAndSign(request(), deps)
    expect(again.txid).toBe(first.txid)
  })

  it("a different spend of an outpoint already signed is refused (ALREADY_SIGNED_OTHER_SPEND)", async () => {
    const deps = makeDeps()
    await checkAndSign(request(), deps)
    const other = bitcoin.payments.p2wpkh({ pubkey: Buffer.from(otherKey.publicKey), network }).address!
    expect(await refusal(request({ psbtBase64: round({ to: other }) }), deps)).toBe('ALREADY_SIGNED_OTHER_SPEND')
  })

  it("a decision already used on one outpoint is refused on another (DECISION_ALREADY_USED)", async () => {
    const deps = makeDeps()
    deps.ledger.record('cc'.repeat(32) + ':0', 'dd'.repeat(32), 'dispute-1')
    expect(await refusal(request(), deps)).toBe('DECISION_ALREADY_USED')
    expect(deps.ledger.spendFor(`${FUNDING_TXID}:0`)).toBeUndefined()
  })
})

describe("arbiter signer: each check refuses before anything is recorded or signed", () => {
  const cases: [string, (deps: ReturnType<typeof makeDeps>) => SignRequest][] = [
    ['AUTHORITY_UNKNOWN', () => request({ decision: decision({ authorityId: 'stranger' }) })],
    ['DECISION_SIGNATURE_INVALID', () => request({ decision: { ...decision(), outcome: 'REFUND' } })],
    ['ARBITER_MISMATCH', () => request({ arbiterId: 'arbiter-2' })],
    ['INPUT_COUNT', () => request({ psbtBase64: round({ extraInput: true }) })],
    ['OUTPOINT_MISMATCH', () => request({ psbtBase64: round({ vout: 1 }) })],
    ['SCRIPT_NOT_2_OF_3', (d) => request({ psbtBase64: round({ p2wsh: escrowScript(d, undefined, 1) }) })],
    ['ARBITER_KEY_NOT_IN_SCRIPT', (d) => request({ psbtBase64: round({ p2wsh: escrowScript(d, Buffer.from(otherKey.publicKey)) }) })],
    ['FEE_ABOVE_CAP', () => request({ psbtBase64: round({ fee: 6_000 }) })],
    ['FEE_ABOVE_CAP', () => request({ psbtBase64: round({ fee: 0 }) })],
    ['SPLIT_OUTPUTS', () => request({ decision: decision({ outcome: 'SPLIT', buyerBps: 5000 }) })],
  ]
  it.each(cases)("%s", async (code, build) => {
    const deps = makeDeps()
    expect(await refusal(build(deps), deps)).toBe(code)
    expect(deps.ledger.spendFor(`${FUNDING_TXID}:0`)).toBeUndefined()
  })

  it("SCRIPT_MISSING: a round without its witness script", async () => {
    const psbt = new bitcoin.Psbt({ network })
    psbt.addInput({ hash: FUNDING_TXID, index: 0, witnessUtxo: { script: escrowScript(makeDeps()).output!, value: BigInt(VALUE) } })
    psbt.addOutput({ address: bitcoin.payments.p2wpkh({ pubkey: Buffer.from(buyer.publicKey), network }).address!, value: BigInt(VALUE - FEE) })
    expect(await refusal(request({ psbtBase64: psbt.toBase64() }), makeDeps())).toBe('SCRIPT_MISSING')
  })

  it("SCRIPT_MISMATCH: the witness UTXO does not pay the witness script", async () => {
    const deps = makeDeps()
    const good = escrowScript(deps)
    const psbt = new bitcoin.Psbt({ network })
    psbt.addInput({ hash: FUNDING_TXID, index: 0, witnessUtxo: { script: escrowScript(deps, undefined, 3).output!, value: BigInt(VALUE) }, witnessScript: good.redeem!.output! })
    psbt.addOutput({ address: bitcoin.payments.p2wpkh({ pubkey: Buffer.from(buyer.publicKey), network }).address!, value: BigInt(VALUE - FEE) })
    expect(await refusal(request({ psbtBase64: psbt.toBase64() }), deps)).toBe('SCRIPT_MISMATCH')
  })

  it("CHAIN_MISMATCH: the signer's own chain view shows another amount at that outpoint", async () => {
    const deps = makeDeps()
    const p2wsh = escrowScript(deps)
    deps.explorer = async (path) => (path.includes('outspend') ? { spent: false } : { vout: [{ scriptpubkey: Buffer.from(p2wsh.output!).toString('hex'), value: VALUE + 1 }] })
    expect(await refusal(request(), deps)).toBe('CHAIN_MISMATCH')
  })

  it("OUTPOINT_ALREADY_SPENT: the chain shows the outpoint spent by another transaction", async () => {
    const deps = makeDeps()
    deps.spent.spent = true
    deps.spent.txid = 'ee'.repeat(32)
    expect(await refusal(request(), deps)).toBe('OUTPOINT_ALREADY_SPENT')
  })

  it("a signer with another seed does not hold the committed key (ARBITER_KEY_NOT_IN_SCRIPT)", async () => {
    const deps = makeDeps({ seed: 'another-seed' })
    expect(await refusal(request(), deps)).toBe('ARBITER_KEY_NOT_IN_SCRIPT')
  })
})

// External arbiter signer (scripts/arbiter-signer/core.ts): every refusal, the resumption of the same round and the
// refusal of a different spend of an outpoint already signed. What authorizes a signature is the decision v2 (bound to
// the funding outpoint) plus both parties' signed payout destination records. Fake chain view, in-memory ledger.
import { createHash } from 'crypto'
import nacl from 'tweetnacl'
import * as ecc from 'tiny-secp256k1'
import * as bitcoin from 'bitcoinjs-lib'
import { ECPairFactory } from 'ecpair'
import { signAuthorityDecision, type AuthorityDecisionPayload } from '../src/modules/open-settlement/arbitration-authority'
import { payoutDestinationDigest, type PayoutDestinationFields, type SignedPayoutDestination } from '../src/modules/open-settlement/payout-destination'
import { splitPool } from '../src/modules/open-settlement/split-allocation'
import { feePolicyDigest, hashTradeCommitment, type FeePolicyV1, type TradeCommitmentV1 } from '../src/modules/open-p2p/trade-commitment'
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
const OUTPOINT = `${FUNDING_TXID}:0`
// The committed fee terms: a trade commitment for VALUE sats and its fee policy (zero rate unless a test says otherwise).
const ZERO_POLICY: FeePolicyV1 = { protocolFeeRate: '0', payerModel: 'SELLER_PAYS', economicBasis: 'SELLER_DELIVERED_VALUE', requiredConfirmations: 1, smallTradeRule: null }
function commitmentFor(feePolicy: SignRequest['feePolicy'], amount = '0.00100000'): TradeCommitmentV1 {
  return {
    anchorRef: '11111111-1111-4111-8111-111111111111', offerEnvelopeDigest: 'cd'.repeat(32), offerLogicalId: 'offer-1', offerRevision: 0,
    makerPublicKey: '01'.repeat(32), takerPublicKey: '02'.repeat(32), side: 'SELL', asset: 'BTC', rail: 'MULTISIG', network: 'regtest',
    amount, priceUsd: '65000.00000000', paymentMethod: 'PIX', feePolicyVersionId: '22222222-2222-4222-8222-222222222222',
    feePolicyDigest: feePolicyDigest(feePolicy)!, proposedAt: '2026-12-05T00:00:00.000Z', expiresAt: '2026-12-06T00:00:00.000Z',
  }
}
const COMMITMENT = hashTradeCommitment(commitmentFor(ZERO_POLICY))
const addressOf = (key: { publicKey: Uint8Array }) => bitcoin.payments.p2wpkh({ pubkey: Buffer.from(key.publicKey), network }).address!
const BUYER_DEST = addressOf(ECPair.makeRandom({ network }))
const SELLER_DEST = addressOf(ECPair.makeRandom({ network }))
const hex = (b: Uint8Array) => Buffer.from(b).toString('hex')

type Signer = { publicKey: Uint8Array; privateKey?: Uint8Array }
function record(key: Signer, role: 'BUYER' | 'SELLER', over: Partial<PayoutDestinationFields> = {}): SignedPayoutDestination {
  const fields: PayoutDestinationFields = {
    commitmentDigest: COMMITMENT, escrowId: 'escrow-1', role, destination: role === 'BUYER' ? BUYER_DEST : SELLER_DEST, network: 'regtest', ...over,
  }
  return { ...fields, signerPubkey: hex(key.publicKey), signature: hex(ecc.sign(payoutDestinationDigest(fields), key.privateKey!)) }
}
const records = (commitmentDigest = COMMITMENT) => [record(buyer, 'BUYER', { commitmentDigest }), record(seller, 'SELLER', { commitmentDigest })]

function makeDeps(over: Partial<SignerDeps> = {}, value = VALUE): SignerDeps & { spent: { spent: boolean; txid?: string } } {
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
      if (path === `/tx/${FUNDING_TXID}`) return { vout: [{ scriptpubkey: Buffer.from(p2wsh.output!).toString('hex'), value }] }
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
    outcome: 'RELEASE', buyerBps: null, issuedAt: '2026-12-05T00:00:00.000Z', version: 2, outpoint: OUTPOINT, ...over,
  }
  return { ...payload, signature: signAuthorityDecision(payload, authority.secretKey) }
}

type Out = { address: string; value: number }
function round(opts: { p2wsh?: ReturnType<typeof escrowScript>; fee?: number; extraInput?: boolean; vout?: number; to?: string; outs?: Out[]; value?: number } = {}): string {
  const p2wsh = opts.p2wsh ?? escrowScript({ seed: 'signer-seed', network: 'regtest' })
  const psbt = new bitcoin.Psbt({ network })
  psbt.addInput({ hash: FUNDING_TXID, index: opts.vout ?? 0, witnessUtxo: { script: p2wsh.output!, value: BigInt(opts.value ?? VALUE) }, witnessScript: p2wsh.redeem!.output! })
  if (opts.extraInput) psbt.addInput({ hash: 'bb'.repeat(32), index: 0, witnessUtxo: { script: p2wsh.output!, value: 1000n }, witnessScript: p2wsh.redeem!.output! })
  for (const o of opts.outs ?? [{ address: opts.to ?? BUYER_DEST, value: VALUE - (opts.fee ?? FEE) }]) psbt.addOutput({ address: o.address, value: BigInt(o.value) })
  return psbt.toBase64()
}

function splitRound(buyerBps: number, swap = false): string {
  const { buyer: b, seller: s } = splitPool(BigInt(VALUE - FEE), buyerBps)
  const outs = [{ address: BUYER_DEST, value: Number(b) }, { address: SELLER_DEST, value: Number(s) }]
  return round({ outs: swap ? [outs[1], outs[0]] : outs })
}

const request = (over: Partial<SignRequest> = {}): SignRequest => ({
  psbtBase64: round(), outpoint: { txid: FUNDING_TXID, vout: 0 }, arbiterId: ARBITER, decision: decision(), payoutRecords: records(),
  commitment: commitmentFor(ZERO_POLICY), feePolicy: ZERO_POLICY, ...over,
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
    expect(await refusal(request({ psbtBase64: round({ fee: FEE + 100 }) }), deps)).toBe('ALREADY_SIGNED_OTHER_SPEND')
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
  ]
  it.each(cases)("%s", async (code, build) => {
    const deps = makeDeps()
    expect(await refusal(build(deps), deps)).toBe(code)
    expect(deps.ledger.spendFor(`${FUNDING_TXID}:0`)).toBeUndefined()
  })

  it("SCRIPT_MISSING: a round without its witness script", async () => {
    const psbt = new bitcoin.Psbt({ network })
    psbt.addInput({ hash: FUNDING_TXID, index: 0, witnessUtxo: { script: escrowScript(makeDeps()).output!, value: BigInt(VALUE) } })
    psbt.addOutput({ address: BUYER_DEST, value: BigInt(VALUE - FEE) })
    expect(await refusal(request({ psbtBase64: psbt.toBase64() }), makeDeps())).toBe('SCRIPT_MISSING')
  })

  it("SCRIPT_MISMATCH: the witness UTXO does not pay the witness script", async () => {
    const deps = makeDeps()
    const good = escrowScript(deps)
    const psbt = new bitcoin.Psbt({ network })
    psbt.addInput({ hash: FUNDING_TXID, index: 0, witnessUtxo: { script: escrowScript(deps, undefined, 3).output!, value: BigInt(VALUE) }, witnessScript: good.redeem!.output! })
    psbt.addOutput({ address: BUYER_DEST, value: BigInt(VALUE - FEE) })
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

describe("arbiter signer: only a decision v2 bound to the signed outpoint authorizes (CTO: reuse on another escrow or outpoint fails)", () => {
  it("DECISION_VERSION: a version 1 decision (no outpoint) is refused, with no fallback", async () => {
    const deps = makeDeps()
    const v1 = { disputeId: 'dispute-1', escrowId: 'escrow-1', appealRound: 0, authorityId: ARBITER, outcome: 'RELEASE' as const, buyerBps: null, issuedAt: '2026-12-05T00:00:00.000Z' }
    expect(await refusal(request({ decision: { ...v1, signature: signAuthorityDecision(v1, authority.secretKey) } }), deps)).toBe('DECISION_VERSION')
    expect(deps.ledger.spendFor(OUTPOINT)).toBeUndefined()
  })

  it("OUTPOINT_NOT_DECIDED: a valid decision for another escrow's outpoint does not spend this deposit", async () => {
    const deps = makeDeps()
    expect(await refusal(request({ decision: decision({ outpoint: `${'cc'.repeat(32)}:0` }) }), deps)).toBe('OUTPOINT_NOT_DECIDED')
    expect(deps.ledger.spendFor(OUTPOINT)).toBeUndefined()
  })

  it("a v2 decision with its outpoint swapped after signing does not verify (DECISION_SIGNATURE_INVALID)", async () => {
    const deps = makeDeps()
    const other = decision({ outpoint: `${'cc'.repeat(32)}:0` })
    expect(await refusal(request({ decision: { ...other, outpoint: OUTPOINT } }), deps)).toBe('DECISION_SIGNATURE_INVALID')
  })
})

describe("arbiter signer: both party-signed destination records are required and checked (D2, D4)", () => {
  const arbiterSigner = () => arbiterKey({ seed: 'signer-seed', network: 'regtest' }, ARBITER)
  const p2wshAddress = () => escrowScript({ seed: 'signer-seed', network: 'regtest' }).address!
  const cases: [string, () => SignedPayoutDestination[]][] = [
    ["no records", () => []],
    ["only the buyer's record", () => [record(buyer, 'BUYER')]],
    ["two BUYER records", () => [record(buyer, 'BUYER'), record(seller, 'BUYER')]],
    ["both records by the same key", () => [record(buyer, 'BUYER'), record(buyer, 'SELLER')]],
    ["records binding different commitments", () => [record(buyer, 'BUYER'), record(seller, 'SELLER', { commitmentDigest: 'cd'.repeat(32) })]],
    ["a record for another escrow", () => [record(buyer, 'BUYER', { escrowId: 'escrow-2' }), record(seller, 'SELLER')]],
    // A base58 test address is payable on regtest too: only the record's own network field tells them apart.
    ["a record for another network", () => [record(buyer, 'BUYER', { network: 'testnet', destination: 'mipcBbFg9gMiCh81Kj8tqqdgoZub1ZJRfn' }), record(seller, 'SELLER')]],
    ["a record by a key outside the script", () => [record(otherKey, 'BUYER'), record(seller, 'SELLER')]],
    ["a record by the arbiter key", () => [record(arbiterSigner(), 'BUYER'), record(seller, 'SELLER')]],
    ["a record whose destination was changed after signing", () => [{ ...record(buyer, 'BUYER'), destination: SELLER_DEST }, record(seller, 'SELLER')]],
    ["a destination that is the escrow itself", () => [record(buyer, 'BUYER', { destination: p2wshAddress() }), record(seller, 'SELLER')]],
  ]
  it.each(cases)("RECORD_INVALID: %s", async (_name, build) => {
    const deps = makeDeps()
    expect(await refusal(request({ payoutRecords: build() }), deps)).toBe('RECORD_INVALID')
    expect(deps.ledger.spendFor(OUTPOINT)).toBeUndefined()
  })
})

describe("arbiter signer: outputs must be exactly the authorized destinations (D3; CTO: a destination swap fails)", () => {
  const cases: [string, () => SignRequest][] = [
    ["RELEASE paying the seller", () => request({ psbtBase64: round({ to: SELLER_DEST }) })],
    ["RELEASE paying a destination the node chose", () => request({ psbtBase64: round({ to: addressOf(otherKey) }) })],
    ["RELEASE with an extra output", () => request({ psbtBase64: round({ outs: [{ address: BUYER_DEST, value: VALUE - FEE - 1000 }, { address: addressOf(otherKey), value: 1000 }] }) })],
    ["REFUND paying the buyer", () => request({ decision: decision({ outcome: 'REFUND' }) })],
    ["SPLIT with the destinations swapped", () => request({ decision: decision({ outcome: 'SPLIT', buyerBps: 3000 }), psbtBase64: splitRound(3000, true) })],
    ["SPLIT with other amounts", () => request({ decision: decision({ outcome: 'SPLIT', buyerBps: 3000 }), psbtBase64: splitRound(7000) })],
    ["SPLIT with a single output", () => request({ decision: decision({ outcome: 'SPLIT', buyerBps: 3000 }) })],
  ]
  it.each(cases)("DESTINATION_MISMATCH: %s", async (_name, build) => {
    const deps = makeDeps()
    expect(await refusal(build(), deps)).toBe('DESTINATION_MISMATCH')
    expect(deps.ledger.spendFor(OUTPOINT)).toBeUndefined()
  })

  it("REFUND paying exactly the seller's destination is signed", async () => {
    await expect(checkAndSign(request({ decision: decision({ outcome: 'REFUND' }), psbtBase64: round({ to: SELLER_DEST }) }), makeDeps())).resolves.toHaveProperty('txid')
  })

  it("SPLIT paying the buyer and the seller the shared split is signed", async () => {
    await expect(checkAndSign(request({ decision: decision({ outcome: 'SPLIT', buyerBps: 3000 }), psbtBase64: splitRound(3000) }), makeDeps())).resolves.toHaveProperty('txid')
  })

  // splitPool is arithmetic only: the signer's buyerBps range comes from the decision check. These decisions carry a
  // VALID authority signature over hand-built v2 bytes (the server's helpers refuse to sign them), so only the range
  // check can refuse them.
  const handSigned = (buyerBps: number): SignRequest['decision'] => {
    const p: AuthorityDecisionPayload = {
      disputeId: 'dispute-1', escrowId: 'escrow-1', appealRound: 0, authorityId: ARBITER,
      outcome: 'SPLIT', buyerBps, issuedAt: '2026-12-05T00:00:00.000Z', version: 2, outpoint: OUTPOINT,
    }
    const bytes = ['SAILS_AUTHORITY_DECISION_V2', '2', p.disputeId, p.escrowId, String(p.appealRound), p.authorityId, p.outcome, String(buyerBps), p.issuedAt, p.outpoint].join('|')
    const digest = createHash('sha256').update(bytes).digest()
    return { ...p, signature: Buffer.from(nacl.sign.detached(new Uint8Array(digest), authority.secretKey)).toString('hex') }
  }

  it("control: the hand-built v2 bytes sign exactly as signAuthorityDecision (buyerBps 3000)", () => {
    const { signature, ...payload } = handSigned(3000)
    expect(signature).toBe(signAuthorityDecision(payload, authority.secretKey))
  })

  it.each([0, 10000])("a SPLIT decision validly signed with buyerBps %i is refused before any split is computed", async (buyerBps) => {
    const deps = makeDeps()
    const req = request({ decision: handSigned(buyerBps), psbtBase64: round({ to: buyerBps === 0 ? SELLER_DEST : BUYER_DEST }) })
    expect(await refusal(req, deps)).toBe('DECISION_SIGNATURE_INVALID')
    expect(deps.ledger.spendFor(`${FUNDING_TXID}:0`)).toBeUndefined()
  })
})

// Protocol fee (seller-funded reserve), checked apart from the miner fee, from the committed terms only. T = VALUE,
// rate 1% => Fmax = 1000, deposit T + Fmax. The amounts below are the node's construction (multisig.provider.ts) worked
// by hand; the regtest harness checks the node's own rounds.
describe("arbiter signer: the protocol fee is checked against the committed fee terms (CTO: collect only when committed)", () => {
  const FMAX = 1000
  const DEPOSIT = VALUE + FMAX
  const COLLECT = addressOf(ECPair.makeRandom({ network }))
  const BE = { fMaxSatPerVb: 10, vBytes: 43, dMaxSats: 294, collectionDustSats: 294, allowedPayoutTypes: ['P2WPKH'] }
  const policy = (over: Partial<FeePolicyV1> = {}): FeePolicyV1 => ({ ...ZERO_POLICY, protocolFeeRate: '0.01', ...over })
  const BREAK_EVEN = policy({ smallTradeRule: { breakEven: BE } })
  const vb = (n: number) => 11 + 110 + 43 * n
  const minerAt = (r: number, n: number) => Math.ceil(r * vb(n))
  type Terms = { feePolicy: SignRequest['feePolicy']; value?: number; outs: Out[]; outcome?: 'RELEASE' | 'REFUND' | 'SPLIT'; bps?: number; commitment?: TradeCommitmentV1 }
  const feeRequest = (t: Terms): SignRequest => {
    const commitment = t.commitment ?? commitmentFor(t.feePolicy)
    return request({
      psbtBase64: round({ value: t.value ?? DEPOSIT, outs: t.outs }), commitment, feePolicy: t.feePolicy,
      payoutRecords: records(hashTradeCommitment(commitment)),
      decision: decision(t.outcome === 'SPLIT' ? { outcome: 'SPLIT', buyerBps: t.bps } : { outcome: t.outcome ?? 'RELEASE' }),
    })
  }
  const deps = (over: Partial<SignerDeps> = {}, value = DEPOSIT) => makeDeps({ feeCollectionAddress: COLLECT, ...over }, value)
  const signs = (t: Terms, d = deps()) => expect(checkAndSign(feeRequest(t), d)).resolves.toHaveProperty('txid')
  const refuses = async (t: Terms, code: string, d = deps()) => {
    expect(await refusal(feeRequest(t), d)).toBe(code)
    expect(d.ledger.spendFor(OUTPOINT)).toBeUndefined()
  }

  // Without break-even: RELEASE collects Fmax; SPLIT collects the fee on the seller's share (70000 * 1% = 700).
  const releaseFlat = (collected = FMAX, to = COLLECT): Out[] => [{ address: BUYER_DEST, value: DEPOSIT - FEE - collected }, { address: to, value: collected }]
  const splitFlat = (collect: boolean): Out[] => {
    const { buyer: b, seller: s } = splitPool(BigInt(DEPOSIT - FEE - FMAX), 3000)
    const fee = collect ? 700 : 0
    return [{ address: BUYER_DEST, value: Number(b) }, { address: SELLER_DEST, value: Number(s) + FMAX - fee }, ...(collect ? [{ address: COLLECT, value: fee }] : [])]
  }

  it("RELEASE with the committed collection (Fmax to the configured destination) is signed", () => signs({ feePolicy: policy(), outs: releaseFlat() }))
  it("SPLIT with the committed collection on the seller's share is signed", () => signs({ feePolicy: policy(), outcome: 'SPLIT', bps: 3000, outs: splitFlat(true) }))
  it("REFUND returns the whole reserve to the seller, no collection, and is signed", () => signs({ feePolicy: policy(), outcome: 'REFUND', outs: [{ address: SELLER_DEST, value: DEPOSIT - FEE }] }))
  it("FEE_OUTPUT_MISSING: a RELEASE that drops a committed collection", () => refuses({ feePolicy: policy(), outs: [{ address: BUYER_DEST, value: DEPOSIT - FEE }] }, 'FEE_OUTPUT_MISSING'))
  it("FEE_OUTPUT_MISSING: a SPLIT that drops a collectible committed fee", () => refuses({ feePolicy: policy(), outcome: 'SPLIT', bps: 3000, outs: splitFlat(false) }, 'FEE_OUTPUT_MISSING'))
  it("FEE_AMOUNT_MISMATCH: a collection one sat short of the committed fee", () => refuses({ feePolicy: policy(), outs: releaseFlat(FMAX - 1) }, 'FEE_AMOUNT_MISMATCH'))
  it("FEE_AMOUNT_MISMATCH: a collection one sat above the committed fee", () => refuses({ feePolicy: policy(), outs: releaseFlat(FMAX + 1) }, 'FEE_AMOUNT_MISMATCH'))
  it("DESTINATION_MISMATCH: the fee paid to a destination the node chose", () => refuses({ feePolicy: policy(), outs: releaseFlat(FMAX, addressOf(otherKey)) }, 'DESTINATION_MISMATCH'))
  it("FEE_NOT_AUTHORIZED: a REFUND carrying a collection output", () => refuses({ feePolicy: policy(), outcome: 'REFUND', outs: [{ address: SELLER_DEST, value: DEPOSIT - FEE - FMAX }, { address: COLLECT, value: FMAX }] }, 'FEE_NOT_AUTHORIZED'))

  it("FEE_NOT_AUTHORIZED: under a zero-rate policy no collection may exist", async () => {
    const outs = [{ address: BUYER_DEST, value: VALUE - FEE - 500 }, { address: COLLECT, value: 500 }]
    expect(await refusal(feeRequest({ feePolicy: ZERO_POLICY, value: VALUE, outs }), deps({}, VALUE))).toBe('FEE_NOT_AUTHORIZED')
  })

  it("an escrow funded without a reserve (fee waived before funding) settles with no collection", async () => {
    await expect(checkAndSign(feeRequest({ feePolicy: policy(), value: VALUE, outs: [{ address: BUYER_DEST, value: VALUE - FEE }] }), deps({}, VALUE))).resolves.toHaveProperty('txid')
    const withFee = [{ address: BUYER_DEST, value: VALUE - FEE - FMAX }, { address: COLLECT, value: FMAX }]
    expect(await refusal(feeRequest({ feePolicy: policy(), value: VALUE, outs: withFee }), deps({}, VALUE))).toBe('FEE_NOT_AUTHORIZED')
  })

  it("FEE_POLICY_MISMATCH: a deposit that is neither T nor T + Fmax", async () => {
    const d = deps({}, DEPOSIT + 1)
    expect(await refusal(feeRequest({ feePolicy: policy(), value: DEPOSIT + 1, outs: [{ address: BUYER_DEST, value: DEPOSIT + 1 - FEE - FMAX }, { address: COLLECT, value: FMAX }] }), d)).toBe('FEE_POLICY_MISMATCH')
  })

  describe("FEE_POLICY_UNVERIFIABLE: terms the parties did not sign, or the signer cannot compute, are refused", () => {
    const cases: [string, () => SignRequest, Partial<SignerDeps>][] = [
      ["no committed terms in the request", () => ({ ...feeRequest({ feePolicy: policy(), outs: releaseFlat() }), commitment: undefined as unknown as TradeCommitmentV1 }), {}],
      ["a commitment other than the one the records bind", () => ({ ...feeRequest({ feePolicy: policy(), outs: releaseFlat() }), commitment: commitmentFor(policy(), '0.00090000') }), {}],
      ["a fee policy other than the one the commitment holds (lower rate)", () => ({ ...feeRequest({ feePolicy: policy(), outs: releaseFlat() }), feePolicy: policy({ protocolFeeRate: '0.005' }) }), {}],
      ["a payer model the signer does not compute", () => feeRequest({ feePolicy: policy({ payerModel: 'BUYER_PAYS' }), outs: releaseFlat() }), {}],
      ["a committed collection with no destination the signer can verify", () => feeRequest({ feePolicy: policy(), outs: releaseFlat() }), { feeCollectionAddress: undefined }],
    ]
    it.each(cases)("%s", async (_name, build, over) => {
      const d = deps(over)
      expect(await refusal(build(), d)).toBe('FEE_POLICY_UNVERIFIABLE')
      expect(d.ledger.spendFor(OUTPOINT)).toBeUndefined()
    })
  })

  describe("a V2 fee policy names its own destination, inside the digest the parties signed", () => {
    const V2 = { ...policy(), version: 2, rail: 'MULTISIG', network: 'regtest', destination: { kind: 'address', value: COLLECT }, validFrom: '2026-12-01T00:00:00.000Z', validUntil: null }
    it("the collection to the committed V2 destination is signed without any configured destination", () => signs({ feePolicy: V2, outs: releaseFlat() }, deps({ feeCollectionAddress: undefined })))
    it("DESTINATION_MISMATCH: the configured destination does not override the committed one", () => refuses({ feePolicy: V2, outs: releaseFlat(FMAX, addressOf(otherKey)) }, 'DESTINATION_MISMATCH', deps({ feeCollectionAddress: addressOf(otherKey) })))
  })

  describe("break-even (committed cap 10 sat/vB): the buyer gets the no-fee spend, the collection pays its own vbytes", () => {
    // RELEASE at r: buyer T - M(1 output), collection Fmax - (M(2) - M(1)), miner M(2).
    const releaseAt = (r: number, shift = 0): Out[] => [
      { address: BUYER_DEST, value: VALUE - minerAt(r, 1) + shift },
      { address: COLLECT, value: FMAX - (minerAt(r, 2) - minerAt(r, 1)) - shift },
    ]
    // SPLIT 3000 at r=2: gross 700, cost 86, collected 614; buyer = split of T - M(2).
    const splitAt2: Out[] = (() => {
      const pool = BigInt(VALUE - minerAt(2, 2))
      const { buyer: b, seller: s } = splitPool(pool, 3000)
      return [{ address: BUYER_DEST, value: Number(b) }, { address: SELLER_DEST, value: Number(s) + FMAX - 614 - 86 }, { address: COLLECT, value: 614 }]
    })()
    // SPLIT 9990 at r=2: the seller's share is 100 sats, gross 1, below the collection dust: returned to the seller.
    const splitWaived = (bps: number): Out[] => {
      const { buyer: b } = splitPool(BigInt(VALUE - minerAt(2, 2)), bps)
      return [{ address: BUYER_DEST, value: Number(b) }, { address: SELLER_DEST, value: DEPOSIT - minerAt(2, 2) - Number(b) }]
    }

    it.each([1, 2, 10])("RELEASE built at %s sat/vB is signed", (r) => signs({ feePolicy: BREAK_EVEN, outs: releaseAt(r) }))
    it("FEE_AMOUNT_MISMATCH: a RELEASE built at a fractional rate (the node builds at a whole rate)", () => refuses({ feePolicy: BREAK_EVEN, outs: releaseAt(7.5) }, 'FEE_AMOUNT_MISMATCH'))
    it("SPLIT collecting the net fee is signed", () => signs({ feePolicy: BREAK_EVEN, outcome: 'SPLIT', bps: 3000, outs: splitAt2 }))
    it("SPLIT whose fee is below the collection dust returns it to the seller and is signed", () => signs({ feePolicy: BREAK_EVEN, outcome: 'SPLIT', bps: 9990, outs: splitWaived(9990) }))
    it("FEE_AMOUNT_MISMATCH: a RELEASE built above the committed rate cap", () => refuses({ feePolicy: BREAK_EVEN, outs: releaseAt(11) }, 'FEE_AMOUNT_MISMATCH'))
    it("FEE_AMOUNT_MISMATCH: one sat moved from the collection to the buyer", () => refuses({ feePolicy: BREAK_EVEN, outs: releaseAt(2, 1) }, 'FEE_AMOUNT_MISMATCH'))
    it("FEE_AMOUNT_MISMATCH: one sat moved from the buyer to the collection", () => refuses({ feePolicy: BREAK_EVEN, outs: releaseAt(2, -1) }, 'FEE_AMOUNT_MISMATCH'))
    it("FEE_OUTPUT_MISSING: a SPLIT returning a collectible fee to the seller", () => refuses({ feePolicy: BREAK_EVEN, outcome: 'SPLIT', bps: 3000, outs: splitWaived(3000) }, 'FEE_OUTPUT_MISSING'))
    it("FEE_POLICY_MISMATCH: a reserve the committed rule did not require", async () => {
      const strict = policy({ smallTradeRule: { breakEven: { ...BE, dMaxSats: 900, collectionDustSats: 294 } } }) // needs Fmax >= 900 + 430
      expect(await refusal(feeRequest({ feePolicy: strict, outs: releaseAt(2) }), deps())).toBe('FEE_POLICY_MISMATCH')
    })
  })
})

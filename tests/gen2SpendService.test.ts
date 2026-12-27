// Gen-2 escrow spend: cooperative (both parties) and after a ruling (favoured party + 2 of 3 operators), rebuilt from
// recorded facts only. In-memory tables; test keys only (software accounts of fixed test seeds).
import * as bitcoin from 'bitcoinjs-lib'
import * as ecc from '@bitcoinerlab/secp256k1'
import { HDKey } from '@scure/bip32'
import nacl from 'tweetnacl'
import { Prisma } from '@prisma/client'
import { buildGen2Policy, gen2DestinationRequest, gen2EscrowFromPolicy, gen2SpendFee, gen2TapleafHash, registerBitcoinEscrowChain } from '../src/modules/open-settlement/gen2-btc'
import { checkEscrowSigningRequest, verifyEscrowSigningResponse, type EscrowSigningRequest, type EscrowSigningResponse } from '../packages/sails-sdk/src/modules/escrow-signing'
import { Gen2Signer, gen2AccountPath, type Gen2RegistryStore } from '../packages/sails-sdk/src/modules/gen2-signer'
import { BroadcastRejected } from '../src/modules/open-settlement/broadcast-outcome'
import { errorMessage } from '../packages/sails-ui/src/lib/errors'
import { signAuthorityDecision, type AuthorityDecisionPayload } from '../src/modules/open-settlement/arbitration-authority'

bitcoin.initEccLib(ecc)
const ESCROW_ID = 'bd8b6483-5a94-494f-8d48-fc5e951c12ea'
const ROLES = ['BUYER', 'SELLER', 'ARBITER_1', 'ARBITER_2', 'ARBITER_3'] as const
const IDS: Record<string, string> = { BUYER: 'buyer-1', SELLER: 'seller-1', ARBITER_1: 'arb-1', ARBITER_2: 'arb-2', ARBITER_3: 'arb-3' }
const TPUB = { private: 0x04358394, public: 0x043587cf }
// Each role's account is the one a signer of the same test seed derives for this escrow, so a real signer can sign the requests.
const SOFT = ROLES.map((role, i) => HDKey.fromMasterSeed(new Uint8Array(32).fill(i + 1), TPUB).derive(gen2AccountPath('regtest', role, ESCROW_ID)))
const policy = buildGen2Policy({ buyer: SOFT[0].publicExtendedKey, seller: SOFT[1].publicExtendedKey, arbiters: [SOFT[2].publicExtendedKey, SOFT[3].publicExtendedKey, SOFT[4].publicExtendedKey] }, 'regtest')
const escrow = gen2EscrowFromPolicy(policy, 'regtest')
const FUNDED = 'ab'.repeat(32)
const BUYER_ADDR = 'bcrt1q6rz28mcfaxtmd6v789l9rrlrusdprr9pz3cppk'
const SELLER_ADDR = 'bcrt1qw508d6qejxtdg4y5r3zarvary0c5xw7kygt080'
const ruler = nacl.sign.keyPair.fromSeed(new Uint8Array(32).fill(9))
const RULING_KEY = Buffer.from(ruler.publicKey).toString('hex')

let mockConfig: any
jest.mock('../src/common/logger', () => ({ childLogger: () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn() }) }))
jest.mock('../src/config', () => ({ get config() { return mockConfig } }))
jest.mock('../src/common/redis', () => ({ redis: {} }))
jest.mock('../src/common/redis/atomic-consume', () => ({ atomicConsume: async () => null }))

type Row = Record<string, any>
let escrowRow: Row
let disputeRow: Row | null
let destinations: Row[]
let signatures: Row[]
let plans: Row[]
let spends: Row[]
// What happens between the caller's checks and the escrow's lock (a concurrent request); nothing by default.
let mockBeforeLock: () => void = () => undefined
const mockDb: any = {
  escrow: {
    findUnique: async () => escrowRow,
    update: async ({ data }: { data: Row }) => Object.assign(escrowRow, data),
  },
  commitmentPair: { findUnique: async () => ({ arbitration: { arbiterRef: RULING_KEY }, policy: { policyVersion: 'sails-arbitration-gen2-quorum-v1/x' } }) },
  gen2OperatorSet: { findUnique: async () => ({ operatorIds: ['arb-1', 'arb-2', 'arb-3'] }) },
  gen2EscrowPolicy: {
    findUnique: async () => ({ escrowId: ESCROW_ID, network: 'regtest', template: policy.template, keys: policy.keys, outputScript: escrow.outputScript, descriptorChecksum: escrow.descriptor.slice(-8) }),
  },
  dispute: {
    findFirst: async ({ where }: any = {}) => {
      if (!disputeRow) return null
      if (where?.status === 'RESOLVED' && disputeRow.status !== 'RESOLVED') return null
      if (where?.status?.not === 'RESOLVED' && disputeRow.status === 'RESOLVED') return null
      return disputeRow
    },
    updateMany: async ({ data }: { data: Row }) => (disputeRow && disputeRow.status !== 'RESOLVED' ? (Object.assign(disputeRow, data), { count: 1 }) : { count: 0 }),
  },
  gen2DestinationAuthorization: { findUnique: async ({ where }: any) => destinations.find((d) => d.role === where.escrowId_role.role) ?? null },
  gen2SpendSignature: {
    createMany: async ({ data }: { data: Row[] }) => {
      // UNIQUE(escrowId, txid, path, role)
      for (const d of data) if (!signatures.some((s) => s.txid === d.txid && s.path === d.path && s.role === d.role)) signatures.push(d)
      return { count: data.length }
    },
    findMany: async ({ where }: any) => signatures.filter((s) => s.txid === where.txid && (where.path === undefined || s.path === where.path)),
    count: async ({ where }: any) => signatures.filter((s) => s.txid === where.txid && s.role === where.role && (where.path === undefined || s.path === where.path)).length,
  },
  gen2SpendPlan: {
    findUnique: async ({ where }: any) => plans.find((p) => p.path === where.escrowId_path_kind.path && p.kind === where.escrowId_path_kind.kind) ?? null,
    createMany: async ({ data }: { data: Row[] }) => {
      let count = 0
      for (const d of data) if (!plans.some((p) => p.path === d.path && p.kind === d.kind)) { plans.push({ id: `plan-${plans.length + 1}`, ...d }); count++ }
      return { count }
    },
  },
  gen2SpendBroadcast: {
    findUnique: async () => (spends[0] ? { ...spends[0], plan: plans.find((p) => p.id === spends[0].planId) } : null),
    createMany: async ({ data }: { data: Row[] }) => {
      if (spends.length) return { count: 0 } // UNIQUE(escrowId): one spend per outpoint
      spends.push(...data.slice(0, 1)); return { count: 1 }
    },
  },
}
jest.mock('../src/common/database', () => ({ get prisma() { return mockDb } }))
jest.mock('../src/modules/open-settlement/gen2-gate', () => ({
  ...jest.requireActual('../src/modules/open-settlement/gen2-gate'),
  gen2OperatorsOfPair: async () => ['arb-1', 'arb-2', 'arb-3'],
}))

let tip: number
let onTip: () => void
let mined: boolean
let spendHeight: number // the block the spend is mined in
let feeEstimate: number | null // the network's 3-block estimate, sat/vB; null = unavailable
const broadcasts: string[] = []
let spentBy: string | null
let outspendDown = false // the explorer's outspend read fails
let network: 'accept' | 'unknown' | 'rejected' | 'unseen'
const transitions: string[] = []
const published: Row[] = []
jest.mock('../src/modules/open-settlement/multisig.provider', () => ({
  // The funding is mined at 100; the spend is mined only when the test says so.
  fetchTransactionConfirmationStatus: async (txid: string) => (txid === FUNDED ? { confirmed: true, blockHeight: 100 } : mined ? { confirmed: true, blockHeight: spendHeight } : { confirmed: false, blockHeight: null }),
  fetchChainTipHeight: async () => { onTip(); return tip },
  fetchFeeRateSatsPerVByte: async () => { if (feeEstimate === null) throw new Error('fee-estimate endpoint returned no usable rate'); return feeEstimate },
  broadcastRawTransaction: async (hex: string) => {
    if (network === 'unknown') throw new Error('explorer timeout')
    if (network === 'rejected') throw new BroadcastRejected('bad-txns')
    broadcasts.push(hex)
    if (network === 'accept') spentBy = bitcoin.Transaction.fromHex(hex).getId()
  },
  fetchOutpointSpendStatus: async () => { if (outspendDown) throw new Error('explorer API returned 503'); return { spent: spentBy !== null, spendingTxid: spentBy } },
  fetchAddressUtxos: async () => [], fetchTransactionOutput: async () => null, outpointsClaimedByOtherEscrows: async () => new Set(),
}))
// The payment window (gen2-window.ts): none unless a test opens one.
let mockWindow: { minutes: number; startsAt: Date; endsAt: Date; open: boolean } | null = null
jest.mock('../src/modules/open-settlement/gen2-window', () => ({ gen2PaymentWindow: async () => mockWindow }))
jest.mock('../src/modules/open-settlement/escrow-lifecycle', () => ({
  claimEscrowTransition: async (id: string, from: string, to: string) => {
    if (escrowRow.status !== from) throw new Error(`already transitioned (${escrowRow.status})`)
    transitions.push(`${from}->${to}`); escrowRow.status = to
  },
  revertEscrowStatus: async () => undefined,
  withEscrowFundingLock: async (_id: string, fn: (tx: any) => Promise<unknown>) => { mockBeforeLock(); return fn(mockDb) },
  recordEscrowTransition: async (_tx: any, _id: string, from: string, to: string, by: string, event: string, extra: Row) => { published.push({ from, to, by, event, ...extra }); return `t-${published.length}` },
  publishEscrowTransition: async () => undefined,
  // The states this test reaches, as in escrow-lifecycle.ts (the real module loads the logger at import).
  VALID_TRANSITIONS: { FUNDS_LOCKED: ['PAYMENT_PENDING', 'DISPUTED', 'REFUNDED', 'EXPIRED'], PAYMENT_PENDING: ['COMPLETED', 'DISPUTED'], DISPUTED: ['COMPLETED', 'REFUNDED', 'SPLIT'], EXPIRED: ['DISPUTED', 'REFUNDED'] },
}))

import { gen2FeeHeld, gen2SpendSeen, gen2SpendFeeView, gen2SpendRequestFor, gen2SpendSigningView, submitGen2SpendSignature } from '../src/modules/open-settlement/gen2-spend.service'
import { resetGen2FeeEstimateCache } from '../src/modules/open-settlement/gen2-floor'
import { Gen2FeeRefusal, GEN2_MAX_FEE_PROPORTION_BPS, GEN2_MAX_FEE_RATE_SAT_PER_VB } from '../src/modules/open-settlement/gen2-btc'
import { GEN2_NETWORKS } from '../src/modules/open-settlement/gen2-gate'

const BRANCH: Record<string, Record<string, number>> = {
  BILATERAL: { BUYER: 0, SELLER: 0 },
  BUYER_WITH_QUORUM: { BUYER: 2, ARBITER_1: 0, ARBITER_2: 0, ARBITER_3: 0 },
  SELLER_WITH_QUORUM: { SELLER: 2, ARBITER_1: 2, ARBITER_2: 2, ARBITER_3: 2 },
}
/** A signer's answer: signs the node's PSBT with the role's key for the offered leaf. */
function sign(psbtB64: string, path: string, role: string): string {
  const psbt = bitcoin.Psbt.fromBase64(psbtB64, { network: bitcoin.networks.regtest })
  const input = psbt.data.inputs[0]
  const leafHash = input.tapBip32Derivation![0].leafHashes[0]
  const tx = bitcoin.Transaction.fromBuffer(psbt.data.getTransaction())
  const sighash = tx.hashForWitnessV1(0, [input.witnessUtxo!.script], [input.witnessUtxo!.value], bitcoin.Transaction.SIGHASH_DEFAULT, leafHash)
  const key = SOFT[ROLES.indexOf(role as never)].deriveChild(BRANCH[path][role]).deriveChild(0)
  psbt.updateInput(0, { tapScriptSig: [{ pubkey: key.publicKey!.subarray(1), leafHash, signature: ecc.signSchnorr(sighash, key.privateKey!) }] })
  return psbt.toBase64()
}

/** A party's destination authorization, signed with its escrow key (…/0/0) on the bilateral leaf, as its device does. */
function destinationSignature(role: 'BUYER' | 'SELLER', address: string): string {
  const req = gen2DestinationRequest({ network: 'regtest', escrowId: ESCROW_ID, role, funded: { txid: FUNDED, vout: 1 }, address }, escrow)
  const sighash = req.toSign.hashForWitnessV1(0, [Buffer.from(escrow.outputScript, 'hex')], [1n], bitcoin.Transaction.SIGHASH_DEFAULT, gen2TapleafHash(Buffer.from(escrow.leaves.buyerSeller, 'hex')))
  const key = SOFT[ROLES.indexOf(role)].deriveChild(0).deriveChild(0)
  return Buffer.from(ecc.signSchnorr(sighash, key.privateKey!)).toString('hex')
}
function ruling(outcome: 'RELEASE' | 'REFUND', outpoint = `${FUNDED}:1`) {
  const issued = new Date('2026-12-12T10:00:00.000Z')
  const payload: AuthorityDecisionPayload = { disputeId: 'd-1', escrowId: ESCROW_ID, appealRound: 0, authorityId: 'ruler-1', outcome, buyerBps: null, issuedAt: issued.toISOString(), version: 2, outpoint }
  return { id: 'd-1', status: 'RESOLVED', ruling: outcome, appealRound: 0, arbiterId: 'ruler-1', authorityDecisionVersion: 2, authorityIssuedAt: issued, authoritySignature: signAuthorityDecision(payload, ruler.secretKey) }
}

beforeEach(() => {
  mockBeforeLock = () => undefined
  mockConfig = { features: { gen2TaprootEscrow: true, fundingOpen: true }, multisig: { network: 'regtest', requiredConfirmations: 2 }, settlement: { trustedArbitrators: [] } }
  escrowRow = { id: ESCROW_ID, type: 'MULTISIG_TAPROOT', status: 'PAYMENT_PENDING', commitmentPairId: 'pair-1', txLockId: FUNDED, txLockVout: 1, lockedAmount: new Prisma.Decimal('0.001'), fundedAmount: new Prisma.Decimal('0.001'), trade: { buyerId: 'buyer-1', sellerId: 'seller-1' } }
  disputeRow = null
  destinations = [
    { role: 'BUYER', fundingTxid: FUNDED, fundingVout: 1, address: BUYER_ADDR, signature: destinationSignature('BUYER', BUYER_ADDR) },
    { role: 'SELLER', fundingTxid: FUNDED, fundingVout: 1, address: SELLER_ADDR, signature: destinationSignature('SELLER', SELLER_ADDR) },
  ]
  signatures = []
  plans = []
  spends = []
  spentBy = null
  outspendDown = false
  network = 'accept'
  broadcasts.length = 0
  transitions.length = 0
  tip = 101
  onTip = () => undefined
  mined = true
  spendHeight = 99 // three confirmations at tip 101
  feeEstimate = 10
  published.length = 0
  mockWindow = null
})

describe("gen-2 cooperative spend (both parties)", () => {
  it("RELEASE pays the buyer's authorized destination, input minus the estimated fee (the receiver pays it), no change; broadcast only when both signed", async () => {
    const r = await gen2SpendRequestFor(ESCROW_ID, 'seller-1', 'RELEASE')
    const fee = gen2SpendFee(policy, 'regtest', { funded: { txid: FUNDED, vout: 1, amountSats: 100_000n }, path: 'BILATERAL', address: BUYER_ADDR, maxFeeRateSatPerVb: 25, feeRateSatPerVb: 10 })
    expect(fee).toBeLessThan(25n * 100n) // the estimate (10 sat/vB) over the leaf's size bound, not the cap
    expect(r).toMatchObject({ kind: 'RELEASE', path: 'BILATERAL', destination: { role: 'BUYER', address: BUYER_ADDR, amountSats: (100_000n - fee).toString(), signature: destinations.find((d) => d.role === 'BUYER')!.signature }, feeSats: fee.toString(), maxFeeRateSatPerVb: 25, maxFeeProportionBps: 500, decision: null })
    const tx = bitcoin.Psbt.fromBase64(r.psbt).txOutputs
    expect(tx).toHaveLength(1)
    // The same spend as a request for the signer page: the recorded PSBT and the payee's signed address, no return address.
    registerBitcoinEscrowChain()
    expect(checkEscrowSigningRequest(r.request!)).toEqual({ ok: true })
    expect(r.request).toMatchObject({ escrowId: ESCROW_ID, operation: 'RELEASE', roundId: r.txid, payload: { psbt: r.psbt, path: 'BILATERAL', payee: { role: 'BUYER', address: BUYER_ADDR, signature: r.destination.signature } } })
    expect(r.request).not.toHaveProperty('returnTo')
    expect(await submitGen2SpendSignature(ESCROW_ID, 'buyer-1', sign(r.psbt, 'BILATERAL', 'BUYER'), 'RELEASE')).toMatchObject({ complete: false, signers: ['BUYER'] })
    expect(broadcasts).toHaveLength(0)
    const done = await submitGen2SpendSignature(ESCROW_ID, 'seller-1', sign(r.psbt, 'BILATERAL', 'SELLER'), 'RELEASE')
    expect(done).toMatchObject({ complete: true, status: 'COMPLETED' })
    expect(transitions).toEqual(['PAYMENT_PENDING->COMPLETED'])
    expect(broadcasts).toHaveLength(1)
    expect(bitcoin.Transaction.fromHex(broadcasts[0]).getId()).toBe(done.txid)
    expect(escrowRow.txReleaseId).toBe(done.txid)
  })

  it("with real signers: the spend request reaches each party's signer, and an answer counts only for its own operation, network, escrow and round", async () => {
    const store = (): Gen2RegistryStore => { const m = new Map<string, any>(); return { get: async (id) => m.get(id), update: async (id, f) => { const x = f(m.get(id)); m.set(id, x); return x }, list: async () => [...m.values()] } }
    const signerOf = (role: 'BUYER' | 'SELLER') => new Gen2Signer(new Uint8Array(32).fill(ROLES.indexOf(role) + 1), store(), { maxFeeRateSatPerVb: 25 })
    registerBitcoinEscrowChain()
    const r = await gen2SpendRequestFor(ESCROW_ID, 'seller-1', 'RELEASE')
    const request = r.request!
    const swapped = (change: Partial<EscrowSigningRequest>) => ({ ...request, ...change }) as EscrowSigningRequest
    const answers: EscrowSigningResponse[] = []
    for (const role of ['BUYER', 'SELLER'] as const) {
      const signer = signerOf(role)
      expect(await signer.reviewRequest(request)).toMatchObject({ escrowId: ESCROW_ID, role, path: 'BILATERAL', operation: 'RELEASE', payee: { role: 'BUYER', address: BUYER_ADDR } })
      const answer = await signer.signRequest(request)
      expect(verifyEscrowSigningResponse(request, answer)).toEqual({ ok: true })
      for (const other of [swapped({ escrowId: '0b5f2c1e-7d3a-4c9b-8e21-5a6f0d4c3b2a' }), swapped({ network: 'signet' }), swapped({ roundId: 'cd'.repeat(32) }), swapped({ operation: 'REFUND' })]) {
        expect(verifyEscrowSigningResponse(other, answer).ok).toBe(false)
      }
      await expect(signer.reviewRequest(swapped({ network: 'signet' }) as any)).rejects.toThrow()
      answers.push(answer)
    }
    // The node: an answer to this RELEASE never counts as another spend, then both complete it.
    const psbtOf = (a: EscrowSigningResponse) => (a.payload as { psbt: string }).psbt
    await expect(submitGen2SpendSignature(ESCROW_ID, 'buyer-1', psbtOf(answers[0]), 'REFUND')).rejects.toThrow()
    expect(await submitGen2SpendSignature(ESCROW_ID, 'buyer-1', psbtOf(answers[0]), 'RELEASE')).toMatchObject({ complete: false, signers: ['BUYER'] })
    expect(broadcasts).toHaveLength(0)
    expect(await submitGen2SpendSignature(ESCROW_ID, 'seller-1', psbtOf(answers[1]), 'RELEASE')).toMatchObject({ complete: true, status: 'COMPLETED' })
    expect(broadcasts).toHaveLength(1)
    expect(bitcoin.Transaction.fromHex(broadcasts[0]).getId()).toBe(r.txid)
  })

  it("a payment marked between the buyer's refund checks and the lock: 409 GEN2_REFUND_SIGNATURE_NOT_RECORDED, the signature is not recorded and nothing moves", async () => {
    escrowRow.status = 'FUNDS_LOCKED'
    const r = await gen2SpendRequestFor(ESCROW_ID, 'seller-1', 'REFUND')
    mockBeforeLock = () => { escrowRow.status = 'PAYMENT_PENDING' } // the mark wins the lock
    await expect(submitGen2SpendSignature(ESCROW_ID, 'buyer-1', sign(r.psbt, 'BILATERAL', 'BUYER'), 'REFUND')).rejects.toMatchObject({ statusCode: 409, code: 'GEN2_REFUND_SIGNATURE_NOT_RECORDED' })
    expect(signatures).toHaveLength(0)
    expect(broadcasts).toHaveLength(0)
    expect(escrowRow.status).toBe('PAYMENT_PENDING')
  })

  it("refuses a PSBT paying another address, a signature for a role the caller does not hold, and a REFUND from PAYMENT_PENDING", async () => {
    const r = await gen2SpendRequestFor(ESCROW_ID, 'buyer-1', 'RELEASE')
    const swapped = bitcoin.Psbt.fromBase64(r.psbt, { network: bitcoin.networks.regtest })
    ;(swapped as any).__CACHE.__TX.outs[0].script = bitcoin.address.toOutputScript(SELLER_ADDR, bitcoin.networks.regtest)
    await expect(submitGen2SpendSignature(ESCROW_ID, 'buyer-1', sign(swapped.toBase64(), 'BILATERAL', 'BUYER'), 'RELEASE')).rejects.toThrow(/not the transaction of this decision/)
    expect(signatures).toHaveLength(0) // a refused signature records no row: only checked signatures count as signed
    await expect(submitGen2SpendSignature(ESCROW_ID, 'buyer-1', sign(r.psbt, 'BILATERAL', 'SELLER'), 'RELEASE')).rejects.toThrow(/SELLER, a role you do not hold/)
    await expect(gen2SpendRequestFor(ESCROW_ID, 'arb-1', 'RELEASE')).rejects.toThrow(/Not a signer/)
    await expect(gen2SpendRequestFor(ESCROW_ID, 'seller-1', 'REFUND')).rejects.toThrow(/needs escrow .* in FUNDS_LOCKED or EXPIRED/)
    // The refund is no longer possible: the same stable code for the request and for a signature, before or under the lock.
    await expect(gen2SpendRequestFor(ESCROW_ID, 'seller-1', 'REFUND')).rejects.toMatchObject({ statusCode: 409, code: 'GEN2_REFUND_SIGNATURE_NOT_RECORDED' })
    await expect(submitGen2SpendSignature(ESCROW_ID, 'buyer-1', 'cHNidP8', 'REFUND')).rejects.toMatchObject({ statusCode: 409, code: 'GEN2_REFUND_SIGNATURE_NOT_RECORDED' })
    await expect(gen2SpendRequestFor(ESCROW_ID, 'seller-1', 'RELEASE').then(() => null, (e) => e.code)).resolves.not.toBe('GEN2_REFUND_SIGNATURE_NOT_RECORDED')
    destinations = destinations.filter((d) => d.role !== 'BUYER')
    await expect(gen2SpendRequestFor(ESCROW_ID, 'seller-1', 'RELEASE')).rejects.toThrow(/BUYER has not authorized a payout destination/)
    destinations.push({ role: 'BUYER', fundingTxid: FUNDED, fundingVout: 0, address: BUYER_ADDR }) // for another outpoint
    await expect(gen2SpendRequestFor(ESCROW_ID, 'seller-1', 'RELEASE')).rejects.toThrow(/BUYER has not authorized a payout destination/)
  })
})

describe("gen-2 spend networks: only the listed ones, no fallback", () => {
  it("a node on another, unknown or unset network prepares and signs nothing; regtest is the only listed network", async () => {
    expect(GEN2_NETWORKS).toEqual(['regtest'])
    for (const n of ['testnet', 'mainnet', 'signet', 'Regtest', '', undefined]) {
      mockConfig.multisig.network = n
      await expect(gen2SpendRequestFor(ESCROW_ID, 'seller-1', 'RELEASE')).rejects.toThrow(/do not run on/)
      await expect(submitGen2SpendSignature(ESCROW_ID, 'buyer-1', 'cHNidP8=', 'RELEASE')).rejects.toThrow(/do not run on/)
    }
    expect(broadcasts).toHaveLength(0)
  })
})

describe("gen-2 pilot fee rule: the estimate proposes, within the smaller of 25 sat/vB and 5%", () => {
  it("no estimate, or one above 25 sat/vB, records no plan and signs nothing; a later usable estimate proposes it", async () => {
    feeEstimate = null
    await expect(gen2SpendRequestFor(ESCROW_ID, 'seller-1', 'RELEASE')).rejects.toMatchObject({ statusCode: 503, code: 'GEN2_FEE_ESTIMATE_UNAVAILABLE', message: expect.stringMatching(/no usable fee estimate/) })
    feeEstimate = 26
    await expect(gen2SpendRequestFor(ESCROW_ID, 'seller-1', 'RELEASE')).rejects.toThrow(/Gen-2 spend refused: the estimated fee rate 26 sat\/vB is above the cap of 25 sat\/vB/)
    // The rate refusal names both limits, as the proportional one does.
    await expect(gen2SpendRequestFor(ESCROW_ID, 'seller-1', 'RELEASE')).rejects.toMatchObject({ statusCode: 409, code: 'GEN2_FEE_RATE_ABOVE_CAP', details: [expect.objectContaining({ feeRateSatPerVb: 26, maxFeeRateSatPerVb: 25, maxFeeProportionBps: 500, nothingSent: true })] })
    expect(plans).toHaveLength(0)
    expect(broadcasts).toHaveLength(0)
    feeEstimate = 25
    const r = await gen2SpendRequestFor(ESCROW_ID, 'seller-1', 'RELEASE')
    expect(BigInt(r.destination.amountSats) + BigInt(r.feeSats)).toBe(100_000n) // net = gross - fee
    expect(plans).toHaveLength(1)
  })

  it("5% of a small escrow limits before 25 sat/vB does; an output below dust is refused", async () => {
    escrowRow.fundedAmount = escrowRow.lockedAmount = new Prisma.Decimal('0.00010000') // 10,000 sats: 5% = 500 sats, under 10 sat/vB x the leaf size
    await expect(gen2SpendRequestFor(ESCROW_ID, 'seller-1', 'RELEASE')).rejects.toThrow(/above 5% of the escrow amount/)
    escrowRow.fundedAmount = escrowRow.lockedAmount = new Prisma.Decimal('0.00000300')
    feeEstimate = 1
    await expect(gen2SpendRequestFor(ESCROW_ID, 'seller-1', 'RELEASE')).rejects.toThrow(/dust|above 5%/)
    expect(plans).toHaveLength(0)
  })
})

describe("gen-2 deposit of another amount: it goes back to the seller only", () => {
  const outcome = (p: Promise<unknown>) => p.then(() => 'spend built', (e) => e.code) // never the spend itself: printing one takes gigabytes
  it.each([['more', '0.01'], ['less', '0.0005']])("%s than agreed: no release, asked for or ruled; a refund spends the whole output", async (_label, funded) => {
    escrowRow.fundedAmount = new Prisma.Decimal(funded)
    expect(await outcome(gen2SpendRequestFor(ESCROW_ID, 'seller-1', 'RELEASE'))).toBe('DEPOSIT_REFUND_ONLY')
    escrowRow.status = 'DISPUTED'
    disputeRow = ruling('RELEASE')
    expect(await outcome(gen2SpendRequestFor(ESCROW_ID, 'arb-1'))).toBe('DEPOSIT_REFUND_ONLY')
    expect(plans).toHaveLength(0)
    disputeRow = ruling('REFUND')
    const r = await gen2SpendRequestFor(ESCROW_ID, 'arb-1')
    expect(BigInt(r.destination.amountSats) + BigInt(r.feeSats)).toBe(BigInt(escrowRow.fundedAmount.mul(1e8).toFixed(0)))
  })
})

describe("gen-2 fee refusals: the node's own code, the figures, and nothingSent only when the node confirms it", () => {
  it("5,000 sats at 2 sat/vB is GEN2_FEE_TOO_HIGH_FOR_AMOUNT (409) with no plan; at its break-even rate the plan is recorded", async () => {
    escrowRow.fundedAmount = escrowRow.lockedAmount = new Prisma.Decimal('0.00005000')
    feeEstimate = 2
    const err = await gen2SpendRequestFor(ESCROW_ID, 'seller-1', 'RELEASE').catch((e) => e)
    expect(err).toMatchObject({ statusCode: 409, code: 'GEN2_FEE_TOO_HIGH_FOR_AMOUNT', message: expect.stringMatching(/^Gen-2 spend refused: miner fee \d+ is above 5% of the escrow amount$/) })
    const d = err.details[0]
    expect(d).toMatchObject({ feeRateSatPerVb: 2, maxFeeRateSatPerVb: 25, maxFeeProportionBps: 500, amountSats: '5000', neverFits: false, nothingSent: true })
    expect(plans).toHaveLength(0)
    expect(broadcasts).toHaveLength(0)
    feeEstimate = d.breakEvenFeeRateSatPerVb
    const r = await gen2SpendRequestFor(ESCROW_ID, 'seller-1', 'RELEASE')
    expect(BigInt(r.feeSats) * 10_000n).toBeLessThanOrEqual(5000n * 500n)
    expect(plans).toHaveLength(1)
  })

  it("the same caps on every path: a ruling's spend is refused with the same code and caps", async () => {
    escrowRow.status = 'DISPUTED'
    disputeRow = ruling('REFUND')
    escrowRow.fundedAmount = escrowRow.lockedAmount = new Prisma.Decimal('0.00005000')
    feeEstimate = 2
    const err = await gen2SpendRequestFor(ESCROW_ID, 'arb-1').catch((e) => e)
    expect(err).toMatchObject({ statusCode: 409, code: 'GEN2_FEE_TOO_HIGH_FOR_AMOUNT', details: [expect.objectContaining({ maxFeeRateSatPerVb: 25, maxFeeProportionBps: 500, nothingSent: true })] })
    expect(plans).toHaveLength(0)
  })

  it("nothingSent is absent when a complete spend of the escrow is recorded", async () => {
    const refusal = new Gen2FeeRefusal('GEN2_FEE_TOO_HIGH_FOR_AMOUNT', 'gen2 spend: miner fee 300 is above 5% of the escrow amount', { feeRateSatPerVb: 2, maxFeeRateSatPerVb: 25 })
    await expect(gen2FeeHeld(ESCROW_ID, refusal)).rejects.toMatchObject({ code: 'GEN2_FEE_TOO_HIGH_FOR_AMOUNT', details: [expect.objectContaining({ nothingSent: true })] })
    spends.push({ escrowId: ESCROW_ID, txid: 'cd'.repeat(32), planId: 'plan-x' })
    const held = await gen2FeeHeld(ESCROW_ID, refusal).catch((e) => e)
    expect(held.details[0]).not.toHaveProperty('nothingSent')
  })

  it("the caps do not move: 25 sat/vB and 5%", () => {
    expect(GEN2_MAX_FEE_RATE_SAT_PER_VB).toBe(25)
    expect(GEN2_MAX_FEE_PROPORTION_BPS).toBe(500)
  })
})

describe("gen-2 spend fee for the steps (before the plan)", () => {
  beforeEach(() => {
    resetGen2FeeEstimateCache()
  })

  it("reports the due release's fee state from the shared reading; null once its plan exists, and off the due states", async () => {
    expect(await gen2SpendFeeView(ESCROW_ID)).toMatchObject({ kind: 'RELEASE', path: 'BILATERAL', state: 'ok', chain: { feeRateSatPerVb: 10 } })
    await gen2SpendRequestFor(ESCROW_ID, 'seller-1', 'RELEASE')
    expect(await gen2SpendFeeView(ESCROW_ID)).toBeNull()
    plans.length = 0
    escrowRow.status = 'FUNDS_LOCKED'
    expect(await gen2SpendFeeView(ESCROW_ID)).toBeNull()
  })

  it("a fee that does not fit is reported by its code, with nothingSent", async () => {
    escrowRow.fundedAmount = escrowRow.lockedAmount = new Prisma.Decimal('0.00005000')
    feeEstimate = 2
    expect(await gen2SpendFeeView(ESCROW_ID)).toMatchObject({ kind: 'RELEASE', state: 'GEN2_FEE_TOO_HIGH_FOR_AMOUNT', nothingSent: true, chain: { amountSats: '5000' } })
    expect(plans).toHaveLength(0)
  })
})

describe("gen-2 spend signing view for the steps: who still signs the due spend", () => {
  beforeEach(() => { resetGen2FeeEstimateCache() })

  it("cooperative release: due before the plan; then the parties still to sign, from the node's checked signatures only; null once sent", async () => {
    expect(await gen2SpendSigningView(ESCROW_ID)).toEqual({ due: { kind: 'RELEASE', path: 'BILATERAL', payee: 'BUYER' }, plan: null })
    const r = await gen2SpendRequestFor(ESCROW_ID, 'seller-1', 'RELEASE')
    const plan = { kind: 'RELEASE', path: 'BILATERAL', txid: r.txid }
    expect((await gen2SpendSigningView(ESCROW_ID))!.plan).toEqual({ ...plan, signedBy: [], awaitingParties: ['BUYER', 'SELLER'], operatorsNeeded: 0 })
    // A refused signature (the seller's key offered by the buyer) records nothing and counts for nobody.
    await expect(submitGen2SpendSignature(ESCROW_ID, 'buyer-1', sign(r.psbt, 'BILATERAL', 'SELLER'), 'RELEASE')).rejects.toThrow(/role you do not hold/)
    expect((await gen2SpendSigningView(ESCROW_ID))!.plan).toMatchObject({ signedBy: [], awaitingParties: ['BUYER', 'SELLER'] })
    await submitGen2SpendSignature(ESCROW_ID, 'buyer-1', sign(r.psbt, 'BILATERAL', 'BUYER'), 'RELEASE')
    expect((await gen2SpendSigningView(ESCROW_ID))!.plan).toEqual({ ...plan, signedBy: ['BUYER'], awaitingParties: ['SELLER'], operatorsNeeded: 0 })
    await submitGen2SpendSignature(ESCROW_ID, 'seller-1', sign(r.psbt, 'BILATERAL', 'SELLER'), 'RELEASE')
    expect(broadcasts).toHaveLength(1)
    expect(await gen2SpendSigningView(ESCROW_ID)).toBeNull()
  })

  it("after a ruling: the favoured party is due; operators needed 2 -> 1 after the party and the first operator; off the due states, null", async () => {
    escrowRow.status = 'DISPUTED'
    disputeRow = ruling('REFUND')
    expect(await gen2SpendSigningView(ESCROW_ID)).toEqual({ due: { kind: 'REFUND', path: 'SELLER_WITH_QUORUM', payee: 'SELLER' }, plan: null })
    const r = await gen2SpendRequestFor(ESCROW_ID, 'arb-2')
    await submitGen2SpendSignature(ESCROW_ID, 'seller-1', sign(r.psbt, 'SELLER_WITH_QUORUM', 'SELLER'))
    expect((await gen2SpendSigningView(ESCROW_ID))!.plan).toEqual({ kind: 'REFUND', path: 'SELLER_WITH_QUORUM', txid: r.txid, signedBy: ['SELLER'], awaitingParties: [], operatorsNeeded: 2 })
    await submitGen2SpendSignature(ESCROW_ID, 'arb-1', sign(r.psbt, 'SELLER_WITH_QUORUM', 'ARBITER_1'))
    expect((await gen2SpendSigningView(ESCROW_ID))!.plan).toMatchObject({ signedBy: ['SELLER', 'ARBITER_1'], operatorsNeeded: 1 })
    // A signature row of another transaction (an older plan) counts for nobody.
    signatures.push({ escrowId: ESCROW_ID, txid: 'ab'.repeat(32), role: 'ARBITER_2', path: 'SELLER_WITH_QUORUM' })
    expect((await gen2SpendSigningView(ESCROW_ID))!.plan).toMatchObject({ signedBy: ['SELLER', 'ARBITER_1'], operatorsNeeded: 1 })
    disputeRow = null
    expect(await gen2SpendSigningView(ESCROW_ID)).toBeNull() // disputed without a ruling: nothing due
    for (const status of ['FUNDS_LOCKED', 'EXPIRED']) {
      escrowRow.status = status
      expect(await gen2SpendSigningView(ESCROW_ID)).toBeNull()
    }
  })
})

describe("gen-2 spend after a ruling (favoured party + 2 of 3 operators)", () => {
  beforeEach(() => { escrowRow.status = 'DISPUTED' })

  it("REFUND: the seller and two operators sign the seller's destination; one operator is not enough; the decision is shown", async () => {
    disputeRow = ruling('REFUND')
    const r = await gen2SpendRequestFor(ESCROW_ID, 'arb-2')
    expect(r).toMatchObject({ kind: 'REFUND', path: 'SELLER_WITH_QUORUM', destination: { role: 'SELLER', address: SELLER_ADDR }, decision: { arbiterRef: RULING_KEY, payload: { outpoint: `${FUNDED}:1`, outcome: 'REFUND', version: 2 } } })
    await submitGen2SpendSignature(ESCROW_ID, 'seller-1', sign(r.psbt, 'SELLER_WITH_QUORUM', 'SELLER'))
    expect(await submitGen2SpendSignature(ESCROW_ID, 'arb-1', sign(r.psbt, 'SELLER_WITH_QUORUM', 'ARBITER_1'))).toMatchObject({ complete: false, signers: ['SELLER', 'ARBITER_1'] })
    expect(broadcasts).toHaveLength(0)
    // Two operators without the favoured party are not enough either.
    const done = await submitGen2SpendSignature(ESCROW_ID, 'arb-3', sign(r.psbt, 'SELLER_WITH_QUORUM', 'ARBITER_3'))
    expect(done).toMatchObject({ complete: true, status: 'REFUNDED', signers: expect.arrayContaining(['SELLER', 'ARBITER_1', 'ARBITER_3']) })
    expect(transitions).toEqual(['DISPUTED->REFUNDED'])
    expect(broadcasts).toHaveLength(1)
    expect(published).toEqual([expect.objectContaining({ from: 'DISPUTED', to: 'REFUNDED', event: 'settlement.escrow.refunded', disputeId: 'd-1', txId: done.txid })])
  })

  it.each([
    ['RELEASE', 'buyer-1', 'BUYER', 'SELLER', 'BUYER_WITH_QUORUM', 'COMPLETED'],
    ['REFUND', 'seller-1', 'SELLER', 'BUYER', 'SELLER_WITH_QUORUM', 'REFUNDED'],
  ] as const)("%s by ruling through the Market request: the favoured party's real signer answers the node's own request (no kind, as the screen asks), the loser's signer refuses, two operators complete it", async (kind, favoured, role, loser, path, terminal) => {
    disputeRow = ruling(kind)
    const store = (): Gen2RegistryStore => { const m = new Map<string, any>(); return { get: async (id) => m.get(id), update: async (id, f) => { const x = f(m.get(id)); m.set(id, x); return x }, list: async () => [...m.values()] } }
    const signerOf = (r: 'BUYER' | 'SELLER') => new Gen2Signer(new Uint8Array(32).fill(ROLES.indexOf(r) + 1), store(), { maxFeeRateSatPerVb: 25 })
    registerBitcoinEscrowChain()
    const r = await gen2SpendRequestFor(ESCROW_ID, favoured)
    expect(r.request).toMatchObject({ operation: kind, payload: { path, payee: { role } } })
    expect(checkEscrowSigningRequest(r.request!)).toEqual({ ok: true })
    await expect(signerOf(loser).signRequest(r.request!)).rejects.toThrow("your role does not sign this decision's way out")
    const answer = await signerOf(role).signRequest(r.request!)
    expect(verifyEscrowSigningResponse(r.request!, answer)).toEqual({ ok: true })
    await submitGen2SpendSignature(ESCROW_ID, favoured, (answer.payload as { psbt: string }).psbt)
    await submitGen2SpendSignature(ESCROW_ID, 'arb-1', sign(r.psbt, path, 'ARBITER_1'))
    const done = await submitGen2SpendSignature(ESCROW_ID, 'arb-2', sign(r.psbt, path, 'ARBITER_2'))
    expect(done).toMatchObject({ complete: true, status: terminal, signers: expect.arrayContaining([role, 'ARBITER_1', 'ARBITER_2']) })
    expect((done as { signers: string[] }).signers).not.toContain(loser)
    expect(broadcasts).toHaveLength(1)
  })

  it("a refund asked for after the payment was marked: the node refuses with its code, and the trade page explains why in its own words (not the node's English text)", async () => {
    escrowRow.status = 'PAYMENT_PENDING'
    disputeRow = null
    const err = await gen2SpendRequestFor(ESCROW_ID, 'seller-1', 'REFUND').then(() => null, (e: unknown) => e)
    expect(err).toMatchObject({ statusCode: 409, code: 'GEN2_REFUND_SIGNATURE_NOT_RECORDED' })
    expect(errorMessage(err, 'fallback')).toBe('O estado do escrow mudou e esta assinatura de devolução não foi registrada. Depois que o comprador marca o pagamento, a devolução por acordo não está mais disponível. Atualize a página para ver o estado atual. Se houver desacordo ou se você já pagou, abra uma disputa neste trade.')
  })

  it("two operators alone never complete it", async () => {
    disputeRow = ruling('RELEASE')
    const r = await gen2SpendRequestFor(ESCROW_ID, 'arb-1')
    await submitGen2SpendSignature(ESCROW_ID, 'arb-1', sign(r.psbt, 'BUYER_WITH_QUORUM', 'ARBITER_1'))
    expect(await submitGen2SpendSignature(ESCROW_ID, 'arb-2', sign(r.psbt, 'BUYER_WITH_QUORUM', 'ARBITER_2'))).toMatchObject({ complete: false })
    expect(broadcasts).toHaveLength(0)
  })

  it("refuses a decision for another deposit, a decision not signed by the pair's ruling key, a split, the loser's leaf key, and another kind", async () => {
    disputeRow = ruling('RELEASE', `${FUNDED}:0`)
    await expect(gen2SpendRequestFor(ESCROW_ID, 'arb-1')).rejects.toThrow(/does not verify against the ruling key/)
    disputeRow = { ...ruling('RELEASE'), authoritySignature: '00'.repeat(64) }
    await expect(gen2SpendRequestFor(ESCROW_ID, 'arb-1')).rejects.toThrow(/does not verify against the ruling key/)
    disputeRow = { ...ruling('RELEASE'), ruling: 'SPLIT' }
    await expect(gen2SpendRequestFor(ESCROW_ID, 'arb-1')).rejects.toThrow(/without a RELEASE or REFUND ruling/)
    disputeRow = ruling('RELEASE')
    await expect(gen2SpendRequestFor(ESCROW_ID, 'arb-1', 'REFUND')).rejects.toThrow(/is RELEASE, not REFUND/)
    await expect(gen2SpendRequestFor(ESCROW_ID, 'seller-1')).rejects.toThrow(/Not a signer/) // the losing party has no key in this leaf
    const r = await gen2SpendRequestFor(ESCROW_ID, 'buyer-1')
    await expect(submitGen2SpendSignature(ESCROW_ID, 'arb-1', sign(r.psbt, 'BILATERAL', 'BUYER'))).rejects.toThrow(/Signature refused/)
  })

  it("a funding that lost its confirmations is never finalized or broadcast", async () => {
    disputeRow = ruling('RELEASE')
    const r = await gen2SpendRequestFor(ESCROW_ID, 'buyer-1')
    await submitGen2SpendSignature(ESCROW_ID, 'buyer-1', sign(r.psbt, 'BUYER_WITH_QUORUM', 'BUYER'))
    await submitGen2SpendSignature(ESCROW_ID, 'arb-1', sign(r.psbt, 'BUYER_WITH_QUORUM', 'ARBITER_1'))
    tip = 100
    await expect(submitGen2SpendSignature(ESCROW_ID, 'arb-2', sign(r.psbt, 'BUYER_WITH_QUORUM', 'ARBITER_2'))).rejects.toThrow(/1 of the required 2 confirmation\(s\) now: nothing finalized or broadcast/)
    expect(broadcasts).toHaveLength(0)
    expect(transitions).toHaveLength(0)
    tip = 101 // the third signature is already recorded: a retry completes it once
    expect(await submitGen2SpendSignature(ESCROW_ID, 'arb-2', sign(r.psbt, 'BUYER_WITH_QUORUM', 'ARBITER_2'))).toMatchObject({ complete: true, status: 'COMPLETED' })
  })
})

describe("the recorded plan, one spend per outpoint, and the recorded broadcast", () => {
  it("the plan is recorded once before the first signature; a later estimate never rebuilds it", async () => {
    const r = await gen2SpendRequestFor(ESCROW_ID, 'seller-1', 'RELEASE')
    expect(plans).toHaveLength(1)
    expect(plans[0]).toMatchObject({ kind: 'RELEASE', path: 'BILATERAL', payee: 'BUYER', txid: r.txid, psbt: r.psbt, maxFeeRateSatPerVb: 25 })
    await submitGen2SpendSignature(ESCROW_ID, 'buyer-1', sign(r.psbt, 'BILATERAL', 'BUYER'), 'RELEASE')
    feeEstimate = 2
    const again = await gen2SpendRequestFor(ESCROW_ID, 'buyer-1', 'RELEASE')
    expect(again).toMatchObject({ txid: r.txid, psbt: r.psbt, feeSats: r.feeSats, maxFeeRateSatPerVb: 25 })
    expect(plans).toHaveLength(1)
    expect(await submitGen2SpendSignature(ESCROW_ID, 'seller-1', sign(r.psbt, 'BILATERAL', 'SELLER'), 'RELEASE')).toMatchObject({ complete: true, txid: r.txid })
    plans[0] = { ...plans[0], txid: '00'.repeat(32) } // a record that does not rebuild to its own transaction
    spends = []; escrowRow.status = 'PAYMENT_PENDING'
    await expect(gen2SpendRequestFor(ESCROW_ID, 'buyer-1', 'RELEASE')).rejects.toThrow(/does not rebuild to its own transaction/)
  })

  it("during a dispute no cooperative spend is prepared; without a ruling nothing is spent", async () => {
    escrowRow.status = 'DISPUTED'
    disputeRow = { id: 'd-1', status: 'OPEN', ruling: null }
    await expect(gen2SpendRequestFor(ESCROW_ID, 'arb-1')).rejects.toThrow(/nothing can be spent before the ruling/)
    for (const kind of ['RELEASE', 'REFUND']) {
      await expect(gen2SpendRequestFor(ESCROW_ID, 'buyer-1', kind, true)).rejects.toMatchObject({ statusCode: 409, code: 'GEN2_COOPERATIVE_SPEND_DISPUTED' })
    }
    expect(plans).toHaveLength(0)
  })

  it("a complete cooperative spend recorded before the dispute stays the outpoint's only spend: the ruling's spend is refused", async () => {
    network = 'unknown' // recorded, its send's outcome unknown: not seen yet, so a dispute can still open
    const r = await gen2SpendRequestFor(ESCROW_ID, 'seller-1', 'RELEASE')
    await submitGen2SpendSignature(ESCROW_ID, 'buyer-1', sign(r.psbt, 'BILATERAL', 'BUYER'), 'RELEASE')
    await expect(submitGen2SpendSignature(ESCROW_ID, 'seller-1', sign(r.psbt, 'BILATERAL', 'SELLER'), 'RELEASE')).rejects.toThrow(/timeout/)
    expect(spends).toHaveLength(1)
    escrowRow.status = 'DISPUTED'
    disputeRow = ruling('REFUND')
    await expect(gen2SpendRequestFor(ESCROW_ID, 'seller-1')).rejects.toThrow(/no other spend is accepted/)
    expect(broadcasts).toHaveLength(0)
  })

  it('a complete cooperative spend recorded before the dispute, re-driven while the dispute is open, closes it as an agreement: no ruling, no new signature', async () => {
    network = 'unknown' // recorded, its send's outcome unknown: not seen yet, so a dispute can still open
    const r = await gen2SpendRequestFor(ESCROW_ID, 'seller-1', 'RELEASE')
    await submitGen2SpendSignature(ESCROW_ID, 'buyer-1', sign(r.psbt, 'BILATERAL', 'BUYER'), 'RELEASE')
    await expect(submitGen2SpendSignature(ESCROW_ID, 'seller-1', sign(r.psbt, 'BILATERAL', 'SELLER'), 'RELEASE')).rejects.toThrow(/timeout/)
    escrowRow.status = 'DISPUTED'
    disputeRow = { id: 'd-1', status: 'OPEN', ruling: null }
    network = 'accept'
    expect(await submitGen2SpendSignature(ESCROW_ID, 'buyer-1', sign(r.psbt, 'BILATERAL', 'BUYER'))).toMatchObject({ complete: true, status: 'COMPLETED', txid: r.txid })
    expect(transitions).toEqual(['DISPUTED->COMPLETED'])
    expect(disputeRow).toMatchObject({ status: 'RESOLVED', ruling: null, resolution: 'AGREEMENT' })
    expect(spends).toHaveLength(1)
  })

  it("the spend is recorded before it is sent: an unknown outcome moves nothing, a retry re-sends the same transaction and moves the escrow once seen", async () => {
    const r = await gen2SpendRequestFor(ESCROW_ID, 'seller-1', 'RELEASE')
    await submitGen2SpendSignature(ESCROW_ID, 'buyer-1', sign(r.psbt, 'BILATERAL', 'BUYER'), 'RELEASE')
    network = 'unknown'
    await expect(submitGen2SpendSignature(ESCROW_ID, 'seller-1', sign(r.psbt, 'BILATERAL', 'SELLER'), 'RELEASE')).rejects.toThrow(/explorer timeout/)
    expect(spends).toHaveLength(1)
    expect(spends[0].txid).toBe(r.txid)
    expect(transitions).toHaveLength(0)
    network = 'unseen' // accepted, but the explorer does not show the outpoint spent yet: nothing moves
    expect(await submitGen2SpendSignature(ESCROW_ID, 'buyer-1', sign(r.psbt, 'BILATERAL', 'BUYER'), 'RELEASE')).toMatchObject({ complete: false, sent: true, status: 'PAYMENT_PENDING' })
    expect(transitions).toHaveLength(0)
    network = 'accept'
    expect(await submitGen2SpendSignature(ESCROW_ID, 'buyer-1', sign(r.psbt, 'BILATERAL', 'BUYER'), 'RELEASE')).toMatchObject({ complete: true, status: 'COMPLETED', txid: r.txid })
    expect(new Set(broadcasts.map((h) => bitcoin.Transaction.fromHex(h).getId()))).toEqual(new Set([r.txid]))
    expect(transitions).toEqual(['PAYMENT_PENDING->COMPLETED'])
    // Seen and moved: another call changes nothing and sends nothing.
    const sent = broadcasts.length
    expect(await submitGen2SpendSignature(ESCROW_ID, 'seller-1', sign(r.psbt, 'BILATERAL', 'SELLER'), 'RELEASE').catch((e) => e.message)).toMatch(/needs escrow .* in PAYMENT_PENDING, not COMPLETED/)
    expect(broadcasts).toHaveLength(sent)
  })

  it("a refusal by the network or an outpoint spent by another transaction moves nothing", async () => {
    const r = await gen2SpendRequestFor(ESCROW_ID, 'seller-1', 'RELEASE')
    await submitGen2SpendSignature(ESCROW_ID, 'buyer-1', sign(r.psbt, 'BILATERAL', 'BUYER'), 'RELEASE')
    network = 'rejected'
    await expect(submitGen2SpendSignature(ESCROW_ID, 'seller-1', sign(r.psbt, 'BILATERAL', 'SELLER'), 'RELEASE')).rejects.toThrow(/network refused .* nothing moved/)
    spentBy = 'cd'.repeat(32)
    await expect(submitGen2SpendSignature(ESCROW_ID, 'seller-1', sign(r.psbt, 'BILATERAL', 'SELLER'), 'RELEASE')).rejects.toThrow(/spent by (cd)+, not by its recorded spend [0-9a-f]{64}: nothing moved/)
    expect(transitions).toHaveLength(0)
    expect(escrowRow.txReleaseId).toBeUndefined()
  })

  it("a spend seen but not yet mined, or mined with fewer than 3 confirmations, moves nothing; at 3 the escrow moves and the trade's event is recorded once", async () => {
    const r = await gen2SpendRequestFor(ESCROW_ID, 'seller-1', 'RELEASE')
    await submitGen2SpendSignature(ESCROW_ID, 'buyer-1', sign(r.psbt, 'BILATERAL', 'BUYER'), 'RELEASE')
    mined = false
    expect(await submitGen2SpendSignature(ESCROW_ID, 'seller-1', sign(r.psbt, 'BILATERAL', 'SELLER'), 'RELEASE')).toMatchObject({ complete: false, sent: true, seen: true, status: 'PAYMENT_PENDING' })
    expect(transitions).toHaveLength(0)
    expect(published).toHaveLength(0)
    mined = true
    spendHeight = 101
    for (const [t, n] of [[101, 1], [102, 2]]) {
      tip = t
      expect(await submitGen2SpendSignature(ESCROW_ID, 'buyer-1', 'any')).toMatchObject({ complete: false, seen: true, confirmations: n, status: 'PAYMENT_PENDING' })
    }
    expect(transitions).toHaveLength(0)
    tip = 103
    await expect(submitGen2SpendSignature(ESCROW_ID, 'arb-1', 'any')).rejects.toThrow(/Not a signer/) // not a signer of this spend
    expect(await submitGen2SpendSignature(ESCROW_ID, 'buyer-1', 'any')).toMatchObject({ complete: true, status: 'COMPLETED' }) // no kind needed
    expect(published).toEqual([expect.objectContaining({ from: 'PAYMENT_PENDING', to: 'COMPLETED', by: 'buyer-1', event: 'settlement.escrow.released', txId: r.txid })])
    expect(escrowRow).toMatchObject({ txReleaseId: r.txid, releasedAt: expect.any(Date) })
  })

  it("a REFUND whose escrow moved to PAYMENT_PENDING before it completed is never recorded or broadcast", async () => {
    escrowRow.status = 'FUNDS_LOCKED'
    const r = await gen2SpendRequestFor(ESCROW_ID, 'buyer-1', 'REFUND')
    await submitGen2SpendSignature(ESCROW_ID, 'buyer-1', sign(r.psbt, 'BILATERAL', 'BUYER'), 'REFUND')
    onTip = () => { escrowRow.status = 'PAYMENT_PENDING' } // the buyer confirms payment while the last signature is in flight
    await expect(submitGen2SpendSignature(ESCROW_ID, 'seller-1', sign(r.psbt, 'BILATERAL', 'SELLER'), 'REFUND')).rejects.toThrow(/is PAYMENT_PENDING now and cannot become REFUNDED: the REFUND spend is not recorded or broadcast/)
    expect(spends).toHaveLength(0)
    expect(broadcasts).toHaveLength(0)
    expect(transitions).toHaveLength(0)
  })
})

describe("choosing the cooperative spend grants nothing: the server authorizes the send", () => {
  beforeEach(() => {
    escrowRow.status = 'FUNDS_LOCKED'
    broadcasts.length = 0
  })

  it("one party alone prepares and signs but never finalizes or sends: zero broadcast, nothing recorded", async () => {
    const r = await gen2SpendRequestFor(ESCROW_ID, 'buyer-1', 'REFUND', true)
    expect(await submitGen2SpendSignature(ESCROW_ID, 'buyer-1', sign(r.psbt, 'BILATERAL', 'BUYER'), 'REFUND', true)).toMatchObject({ complete: false, signers: ['BUYER'] })
    expect(await submitGen2SpendSignature(ESCROW_ID, 'buyer-1', sign(r.psbt, 'BILATERAL', 'BUYER'), 'REFUND', true)).toMatchObject({ complete: false }) // again: still one party
    await expect(submitGen2SpendSignature(ESCROW_ID, 'buyer-1', sign(sign(r.psbt, 'BILATERAL', 'BUYER'), 'BILATERAL', 'SELLER'), 'REFUND', true)).rejects.toThrow(/a role you do not hold/)
    expect(broadcasts).toHaveLength(0)
    expect(spends).toHaveLength(0)
    expect(escrowRow.status).toBe('FUNDS_LOCKED')
  })

  it("both signatures but a payee destination that no longer verifies is never finalized or sent: zero broadcast", async () => {
    const r = await gen2SpendRequestFor(ESCROW_ID, 'buyer-1', 'REFUND', true)
    destinations[1].signature = destinationSignature('SELLER', BUYER_ADDR) // a signature for another address
    await submitGen2SpendSignature(ESCROW_ID, 'buyer-1', sign(r.psbt, 'BILATERAL', 'BUYER'), 'REFUND', true)
    await expect(submitGen2SpendSignature(ESCROW_ID, 'seller-1', sign(r.psbt, 'BILATERAL', 'SELLER'), 'REFUND', true)).rejects.toThrow(/signed destination for this funding outpoint: nothing finalized or broadcast/)
    expect(broadcasts).toHaveLength(0)
    expect(spends).toHaveLength(0)
    expect(escrowRow.status).toBe('FUNDS_LOCKED')
  })
})

describe("during a dispute only the ruling's spend: a cooperative signature given before it never completes against the ruling", () => {
  const refusedAsDisputed = { statusCode: 409, code: 'GEN2_COOPERATIVE_SPEND_DISPUTED' }
  const operators = async (psbt: string, path: string) => {
    await submitGen2SpendSignature(ESCROW_ID, 'arb-1', sign(psbt, path, 'ARBITER_1'))
    return submitGen2SpendSignature(ESCROW_ID, 'arb-2', sign(psbt, path, 'ARBITER_2'))
  }

  it("(a) the buyer signs the refund in FUNDS_LOCKED, pays, disputes, the ruling is RELEASE: the seller cannot complete the refund; the ruling's release completes", async () => {
    escrowRow.status = 'FUNDS_LOCKED'
    const coop = await gen2SpendRequestFor(ESCROW_ID, 'buyer-1', 'REFUND')
    await submitGen2SpendSignature(ESCROW_ID, 'buyer-1', sign(coop.psbt, 'BILATERAL', 'BUYER'), 'REFUND')
    escrowRow.status = 'DISPUTED'
    disputeRow = ruling('RELEASE')
    await expect(gen2SpendRequestFor(ESCROW_ID, 'seller-1', 'REFUND', true)).rejects.toMatchObject(refusedAsDisputed)
    await expect(submitGen2SpendSignature(ESCROW_ID, 'seller-1', sign(coop.psbt, 'BILATERAL', 'SELLER'), 'REFUND', true)).rejects.toMatchObject(refusedAsDisputed)
    await expect(submitGen2SpendSignature(ESCROW_ID, 'seller-1', sign(coop.psbt, 'BILATERAL', 'SELLER'), 'REFUND')).rejects.toThrow(/is RELEASE, not REFUND/)
    expect(signatures.map((x) => `${x.path}:${x.role}`)).toEqual(['BILATERAL:BUYER'])
    expect(broadcasts).toHaveLength(0)
    const r = await gen2SpendRequestFor(ESCROW_ID, 'buyer-1')
    expect(r).toMatchObject({ kind: 'RELEASE', path: 'BUYER_WITH_QUORUM' })
    await submitGen2SpendSignature(ESCROW_ID, 'buyer-1', sign(r.psbt, 'BUYER_WITH_QUORUM', 'BUYER'))
    expect(await operators(r.psbt, 'BUYER_WITH_QUORUM')).toMatchObject({ complete: true, status: 'COMPLETED' })
    expect(transitions).toEqual(['DISPUTED->COMPLETED'])
    expect(broadcasts).toHaveLength(1)
  })

  it("(b) the seller signs the release in PAYMENT_PENDING, the payment is reversed, a dispute, the ruling is REFUND: the buyer cannot complete the release; the ruling's refund completes", async () => {
    const coop = await gen2SpendRequestFor(ESCROW_ID, 'seller-1', 'RELEASE')
    await submitGen2SpendSignature(ESCROW_ID, 'seller-1', sign(coop.psbt, 'BILATERAL', 'SELLER'), 'RELEASE')
    escrowRow.status = 'DISPUTED'
    disputeRow = ruling('REFUND')
    await expect(gen2SpendRequestFor(ESCROW_ID, 'buyer-1', 'RELEASE', true)).rejects.toMatchObject(refusedAsDisputed)
    await expect(submitGen2SpendSignature(ESCROW_ID, 'buyer-1', sign(coop.psbt, 'BILATERAL', 'BUYER'), 'RELEASE', true)).rejects.toMatchObject(refusedAsDisputed)
    expect(broadcasts).toHaveLength(0)
    const r = await gen2SpendRequestFor(ESCROW_ID, 'seller-1')
    expect(r).toMatchObject({ kind: 'REFUND', path: 'SELLER_WITH_QUORUM' })
    await submitGen2SpendSignature(ESCROW_ID, 'seller-1', sign(r.psbt, 'SELLER_WITH_QUORUM', 'SELLER'))
    expect(await operators(r.psbt, 'SELLER_WITH_QUORUM')).toMatchObject({ complete: true, status: 'REFUNDED' })
    expect(transitions).toEqual(['DISPUTED->REFUNDED'])
    expect(broadcasts).toHaveLength(1)
  })

  it.each([
    ['RELEASE', 'PAYMENT_PENDING', 'seller-1', 'SELLER'],
    ['REFUND', 'FUNDS_LOCKED', 'buyer-1', 'BUYER'],
  ] as const)("a dispute opened between the checks and the lock: the cooperative %s signature is not recorded", async (kind, status, id, role) => {
    escrowRow.status = status
    const coop = await gen2SpendRequestFor(ESCROW_ID, id, kind)
    mockBeforeLock = () => { escrowRow.status = 'DISPUTED' }
    await expect(submitGen2SpendSignature(ESCROW_ID, id, sign(coop.psbt, 'BILATERAL', role), kind)).rejects.toMatchObject(refusedAsDisputed)
    expect(signatures).toHaveLength(0)
  })

  it.each([
    ['RELEASE', 'PAYMENT_PENDING'],
    ['REFUND', 'FUNDS_LOCKED'],
  ] as const)("a dispute opened while the last cooperative %s signature completes: nothing is recorded or sent", async (kind, status) => {
    escrowRow.status = status
    const coop = await gen2SpendRequestFor(ESCROW_ID, 'seller-1', kind)
    await submitGen2SpendSignature(ESCROW_ID, 'buyer-1', sign(coop.psbt, 'BILATERAL', 'BUYER'), kind)
    onTip = () => { escrowRow.status = 'DISPUTED' } // the funding depth is read after the last signature is recorded
    await expect(submitGen2SpendSignature(ESCROW_ID, 'seller-1', sign(coop.psbt, 'BILATERAL', 'SELLER'), kind)).rejects.toMatchObject(refusedAsDisputed)
    expect(spends).toHaveLength(0)
    expect(broadcasts).toHaveLength(0)
    expect(transitions).toHaveLength(0)
  })

  it.each([
    ['RELEASE', 'PAYMENT_PENDING', 'BUYER_WITH_QUORUM', BUYER_ADDR, 'buyer-1', 'BUYER', 'COMPLETED', 'BUYER'],
    ['RELEASE', 'PAYMENT_PENDING', 'BUYER_WITH_QUORUM', BUYER_ADDR, 'buyer-1', 'BUYER', 'COMPLETED', 'SELLER'],
    ['REFUND', 'FUNDS_LOCKED', 'SELLER_WITH_QUORUM', SELLER_ADDR, 'seller-1', 'SELLER', 'REFUNDED', 'SELLER'],
    ['REFUND', 'FUNDS_LOCKED', 'SELLER_WITH_QUORUM', SELLER_ADDR, 'seller-1', 'SELLER', 'REFUNDED', 'BUYER'],
  ] as const)("the ruling's %s stays executable when its plan has the same txid as an old cooperative plan the %s's party signed (%s, old signer %s)", async (kind, status, path, address, favouredId, favoured, terminal, oldSigner) => {
    escrowRow.status = status
    const coop = await gen2SpendRequestFor(ESCROW_ID, IDS[oldSigner], kind)
    await submitGen2SpendSignature(ESCROW_ID, IDS[oldSigner], sign(coop.psbt, 'BILATERAL', oldSigner), kind)
    // Another estimate whose fee on the ruling's leaf rounds to the same sats gives the same transaction (no witness in the txid).
    const feeAt = (rate: number) => gen2SpendFee(policy, 'regtest', { funded: { txid: FUNDED, vout: 1, amountSats: 100_000n }, path, address, maxFeeRateSatPerVb: 25, maxFeeProportionBps: GEN2_MAX_FEE_PROPORTION_BPS, feeRateSatPerVb: rate })
    const rate = Array.from({ length: 2400 }, (_, i) => (i + 100) / 100).find((r) => feeAt(r) === BigInt(coop.feeSats))
    expect(rate).toBeDefined()
    feeEstimate = rate!
    escrowRow.status = 'DISPUTED'
    disputeRow = ruling(kind)
    const r = await gen2SpendRequestFor(ESCROW_ID, favouredId)
    expect(r).toMatchObject({ kind, path, txid: coop.txid })
    await submitGen2SpendSignature(ESCROW_ID, favouredId, sign(r.psbt, path, favoured))
    expect(await operators(r.psbt, path)).toMatchObject({ complete: true, status: terminal, signers: expect.arrayContaining([favoured, 'ARBITER_1', 'ARBITER_2']) })
    expect(broadcasts).toHaveLength(1)
  })

  it("outside a dispute the agreement still completes: the release in PAYMENT_PENDING and the refund in FUNDS_LOCKED", async () => {
    for (const [status, kind, terminal] of [['PAYMENT_PENDING', 'RELEASE', 'COMPLETED'], ['FUNDS_LOCKED', 'REFUND', 'REFUNDED']] as const) {
      escrowRow.status = status; plans = []; signatures = []; spends = []; spentBy = null; broadcasts.length = 0
      const r = await gen2SpendRequestFor(ESCROW_ID, 'seller-1', kind, true)
      await submitGen2SpendSignature(ESCROW_ID, 'buyer-1', sign(r.psbt, 'BILATERAL', 'BUYER'), kind, true)
      expect(await submitGen2SpendSignature(ESCROW_ID, 'seller-1', sign(r.psbt, 'BILATERAL', 'SELLER'), kind, true)).toMatchObject({ complete: true, status: terminal })
      expect(broadcasts).toHaveLength(1)
    }
  })
})

describe("gen2SpendSeen: the one rule for \"sent\" (prazos v6 4.1-16 a-c)", () => {
  const recordedTxid = 'cd'.repeat(32)
  beforeEach(() => { spends = [{ escrowId: ESCROW_ID, txid: recordedTxid, planId: 'plan-1', rawHex: '00' }] })

  it("null when no complete spend is recorded (nothing to say)", async () => {
    spends = []
    expect(await gen2SpendSeen(ESCROW_ID)).toBeNull()
  })
  it("recorded, outpoint unspent: not seen (state 2, never \"sent\")", async () => {
    expect(await gen2SpendSeen(ESCROW_ID)).toEqual({ txid: recordedTxid, seen: false, unavailable: false })
  })
  it("outpoint spent by exactly the recorded txid: seen (state 3)", async () => {
    spentBy = recordedTxid
    expect(await gen2SpendSeen(ESCROW_ID)).toEqual({ txid: recordedTxid, seen: true, unavailable: false })
  })
  it("outpoint spent by another transaction: not seen", async () => {
    spentBy = 'ef'.repeat(32)
    expect(await gen2SpendSeen(ESCROW_ID)).toEqual({ txid: recordedTxid, seen: false, unavailable: false })
  })
  it("explorer down: not seen, and unavailable (proves neither sent nor unsent)", async () => {
    spentBy = recordedTxid
    outspendDown = true
    expect(await gen2SpendSeen(ESCROW_ID)).toEqual({ txid: recordedTxid, seen: false, unavailable: true })
  })
})

describe("the payment window guards the seller's refund signature (prazos v6 §1.5; 4.1-1, 5, 6, 8)", () => {
  const open = () => ({ minutes: 30, startsAt: new Date('2026-12-19T10:00:00.000Z'), endsAt: new Date('2026-12-19T10:30:00.000Z'), open: true })
  beforeEach(() => { escrowRow.status = 'FUNDS_LOCKED' })

  it("window open, the buyer has not signed the refund: the seller's signature is refused 409 GEN2_PAYMENT_WINDOW_OPEN, nothing recorded or sent", async () => {
    mockWindow = open()
    const r = await gen2SpendRequestFor(ESCROW_ID, 'seller-1', 'REFUND') // the request itself is not guarded (v6 §1.5)
    await expect(submitGen2SpendSignature(ESCROW_ID, 'seller-1', sign(r.psbt, 'BILATERAL', 'SELLER'), 'REFUND')).rejects.toMatchObject({ statusCode: 409, code: 'GEN2_PAYMENT_WINDOW_OPEN', details: { endsAt: '2026-12-19T10:30:00.000Z' } })
    expect(signatures).toHaveLength(0)
    expect(broadcasts).toHaveLength(0)
    expect(escrowRow.status).toBe('FUNDS_LOCKED')
  })

  it("window open but the buyer signed the refund first (the buyer gave up): the seller's signature is accepted and the refund is sent (4.1-6)", async () => {
    mockWindow = open()
    const r = await gen2SpendRequestFor(ESCROW_ID, 'buyer-1', 'REFUND')
    await submitGen2SpendSignature(ESCROW_ID, 'buyer-1', sign(r.psbt, 'BILATERAL', 'BUYER'), 'REFUND')
    await submitGen2SpendSignature(ESCROW_ID, 'seller-1', sign(r.psbt, 'BILATERAL', 'SELLER'), 'REFUND')
    expect(signatures.map((x) => x.role).sort()).toEqual(['BUYER', 'SELLER'])
    expect(broadcasts).toHaveLength(1)
  })

  it.each<[string, unknown]>([['no window (V2 terms, an authorization missing: today\'s behaviour, 4.1-1/2)', null], ['the window ended (4.1-5 at the end, 4.1-8)', { minutes: 30, startsAt: new Date(0), endsAt: new Date(1800000), open: false }]])("%s: the seller's signature is recorded", async (_n, w) => {
    mockWindow = w as typeof mockWindow
    const r = await gen2SpendRequestFor(ESCROW_ID, 'seller-1', 'REFUND')
    await submitGen2SpendSignature(ESCROW_ID, 'seller-1', sign(r.psbt, 'BILATERAL', 'SELLER'), 'REFUND')
    expect(signatures.map((x) => x.role)).toEqual(['SELLER'])
    expect(broadcasts).toHaveLength(0) // a seller signature alone never completes the cooperative refund
  })

  it("the buyer's own refund signature is never guarded by the window (giving up is always possible)", async () => {
    mockWindow = open()
    const r = await gen2SpendRequestFor(ESCROW_ID, 'buyer-1', 'REFUND')
    await submitGen2SpendSignature(ESCROW_ID, 'buyer-1', sign(r.psbt, 'BILATERAL', 'BUYER'), 'REFUND')
    expect(signatures.map((x) => x.role)).toEqual(['BUYER'])
  })

  it("the cooperative release is never guarded by the window", async () => {
    mockWindow = open()
    escrowRow.status = 'PAYMENT_PENDING'
    const r = await gen2SpendRequestFor(ESCROW_ID, 'seller-1', 'RELEASE')
    await submitGen2SpendSignature(ESCROW_ID, 'seller-1', sign(r.psbt, 'BILATERAL', 'SELLER'), 'RELEASE')
    expect(signatures.map((x) => x.role)).toEqual(['SELLER'])
  })
})

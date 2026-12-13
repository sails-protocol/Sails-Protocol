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
      for (const d of data) if (!signatures.some((s) => s.txid === d.txid && s.role === d.role)) signatures.push(d)
      return { count: data.length }
    },
    findMany: async ({ where }: any) => signatures.filter((s) => s.txid === where.txid),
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
  fetchOutpointSpendStatus: async () => ({ spent: spentBy !== null, spendingTxid: spentBy }),
  fetchAddressUtxos: async () => [], fetchTransactionOutput: async () => null, outpointsClaimedByOtherEscrows: async () => new Set(),
}))
jest.mock('../src/modules/open-settlement/escrow-lifecycle', () => ({
  claimEscrowTransition: async (id: string, from: string, to: string) => {
    if (escrowRow.status !== from) throw new Error(`already transitioned (${escrowRow.status})`)
    transitions.push(`${from}->${to}`); escrowRow.status = to
  },
  revertEscrowStatus: async () => undefined,
  withEscrowFundingLock: async (_id: string, fn: (tx: any) => Promise<unknown>) => fn(mockDb),
  recordEscrowTransition: async (_tx: any, _id: string, from: string, to: string, by: string, event: string, extra: Row) => { published.push({ from, to, by, event, ...extra }); return `t-${published.length}` },
  publishEscrowTransition: async () => undefined,
  // The states this test reaches, as in escrow-lifecycle.ts (the real module loads the logger at import).
  VALID_TRANSITIONS: { FUNDS_LOCKED: ['PAYMENT_PENDING', 'DISPUTED', 'REFUNDED', 'EXPIRED'], PAYMENT_PENDING: ['COMPLETED', 'DISPUTED'], DISPUTED: ['COMPLETED', 'REFUNDED', 'SPLIT'], EXPIRED: ['DISPUTED', 'REFUNDED'] },
}))

import { gen2SpendRequestFor, submitGen2SpendSignature } from '../src/modules/open-settlement/gen2-spend.service'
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
  mockConfig = { features: { gen2TaprootEscrow: true, fundingOpen: true }, multisig: { network: 'regtest', requiredConfirmations: 2 }, settlement: { trustedArbitrators: [] } }
  escrowRow = { id: ESCROW_ID, type: 'MULTISIG_TAPROOT', status: 'PAYMENT_PENDING', commitmentPairId: 'pair-1', txLockId: FUNDED, txLockVout: 1, fundedAmount: new Prisma.Decimal('0.001'), trade: { buyerId: 'buyer-1', sellerId: 'seller-1' } }
  disputeRow = null
  destinations = [
    { role: 'BUYER', fundingTxid: FUNDED, fundingVout: 1, address: BUYER_ADDR, signature: destinationSignature('BUYER', BUYER_ADDR) },
    { role: 'SELLER', fundingTxid: FUNDED, fundingVout: 1, address: SELLER_ADDR, signature: destinationSignature('SELLER', SELLER_ADDR) },
  ]
  signatures = []
  plans = []
  spends = []
  spentBy = null
  network = 'accept'
  broadcasts.length = 0
  transitions.length = 0
  tip = 101
  onTip = () => undefined
  mined = true
  spendHeight = 99 // three confirmations at tip 101
  feeEstimate = 10
  published.length = 0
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
    const store = (): Gen2RegistryStore => { const m = new Map<string, any>(); return { get: async (id) => m.get(id), put: async (x) => { m.set(x.escrowId, x) }, list: async () => [...m.values()] } }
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

  it("refuses a PSBT paying another address, a signature for a role the caller does not hold, and a REFUND from PAYMENT_PENDING", async () => {
    const r = await gen2SpendRequestFor(ESCROW_ID, 'buyer-1', 'RELEASE')
    const swapped = bitcoin.Psbt.fromBase64(r.psbt, { network: bitcoin.networks.regtest })
    ;(swapped as any).__CACHE.__TX.outs[0].script = bitcoin.address.toOutputScript(SELLER_ADDR, bitcoin.networks.regtest)
    await expect(submitGen2SpendSignature(ESCROW_ID, 'buyer-1', sign(swapped.toBase64(), 'BILATERAL', 'BUYER'), 'RELEASE')).rejects.toThrow(/not the transaction of this decision/)
    await expect(submitGen2SpendSignature(ESCROW_ID, 'buyer-1', sign(r.psbt, 'BILATERAL', 'SELLER'), 'RELEASE')).rejects.toThrow(/SELLER, a role you do not hold/)
    await expect(gen2SpendRequestFor(ESCROW_ID, 'arb-1', 'RELEASE')).rejects.toThrow(/Not a signer/)
    await expect(gen2SpendRequestFor(ESCROW_ID, 'seller-1', 'REFUND')).rejects.toThrow(/needs escrow .* in FUNDS_LOCKED or EXPIRED/)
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
    await expect(gen2SpendRequestFor(ESCROW_ID, 'seller-1', 'RELEASE')).rejects.toThrow(/no usable rate/)
    feeEstimate = 26
    await expect(gen2SpendRequestFor(ESCROW_ID, 'seller-1', 'RELEASE')).rejects.toThrow(/Gen-2 spend refused: the estimated fee rate 26 sat\/vB is above the cap of 25 sat\/vB/)
    expect(plans).toHaveLength(0)
    expect(broadcasts).toHaveLength(0)
    feeEstimate = 25
    const r = await gen2SpendRequestFor(ESCROW_ID, 'seller-1', 'RELEASE')
    expect(BigInt(r.destination.amountSats) + BigInt(r.feeSats)).toBe(100_000n) // net = gross - fee
    expect(plans).toHaveLength(1)
  })

  it("5% of a small escrow limits before 25 sat/vB does; an output below dust is refused", async () => {
    escrowRow.fundedAmount = new Prisma.Decimal('0.00010000') // 10,000 sats: 5% = 500 sats, under 10 sat/vB x the leaf size
    await expect(gen2SpendRequestFor(ESCROW_ID, 'seller-1', 'RELEASE')).rejects.toThrow(/above 5% of the escrow amount/)
    escrowRow.fundedAmount = new Prisma.Decimal('0.00000300')
    feeEstimate = 1
    await expect(gen2SpendRequestFor(ESCROW_ID, 'seller-1', 'RELEASE')).rejects.toThrow(/dust|above 5%/)
    expect(plans).toHaveLength(0)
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

  it("during a dispute both parties may still agree (before a ruling); a ruling path is not offered without a ruling", async () => {
    escrowRow.status = 'DISPUTED'
    disputeRow = { id: 'd-1', status: 'OPEN', ruling: null }
    await expect(gen2SpendRequestFor(ESCROW_ID, 'arb-1')).rejects.toThrow(/only a cooperative spend of both parties/)
    const r = await gen2SpendRequestFor(ESCROW_ID, 'buyer-1', 'REFUND', true)
    expect(r).toMatchObject({ kind: 'REFUND', path: 'BILATERAL', destination: { role: 'SELLER', address: SELLER_ADDR, signature: destinations.find((d) => d.role === 'SELLER')!.signature } }) // only the payee's proof
    await submitGen2SpendSignature(ESCROW_ID, 'buyer-1', sign(r.psbt, 'BILATERAL', 'BUYER'), 'REFUND', true)
    expect(await submitGen2SpendSignature(ESCROW_ID, 'seller-1', sign(r.psbt, 'BILATERAL', 'SELLER'), 'REFUND', true)).toMatchObject({ complete: true, status: 'REFUNDED' })
    expect(broadcasts).toHaveLength(1) // the valid agreement is sent, once
    expect(transitions).toEqual(['DISPUTED->REFUNDED'])
    // The agreement ends the dispute without a ruling; its event carries no dispute (it is no ruling against anyone).
    expect(disputeRow).toMatchObject({ status: 'RESOLVED', ruling: null, resolvedAt: expect.any(Date), resolution: 'AGREEMENT' })
    expect(published).toEqual([expect.objectContaining({ from: 'DISPUTED', to: 'REFUNDED', by: 'seller-1', event: 'settlement.escrow.refunded' })])
    expect(published[0].disputeId).toBeUndefined()
  })

  it("race: a cooperative RELEASE and the ruling's REFUND both complete at once; exactly one is recorded and sent, the other is refused", async () => {
    escrowRow.status = 'DISPUTED'
    disputeRow = ruling('REFUND')
    const coop = await gen2SpendRequestFor(ESCROW_ID, 'buyer-1', 'RELEASE', true)
    const ruled = await gen2SpendRequestFor(ESCROW_ID, 'seller-1')
    await submitGen2SpendSignature(ESCROW_ID, 'buyer-1', sign(coop.psbt, 'BILATERAL', 'BUYER'), 'RELEASE', true)
    await submitGen2SpendSignature(ESCROW_ID, 'seller-1', sign(ruled.psbt, 'SELLER_WITH_QUORUM', 'SELLER'))
    await submitGen2SpendSignature(ESCROW_ID, 'arb-1', sign(ruled.psbt, 'SELLER_WITH_QUORUM', 'ARBITER_1'))
    const outcomes = await Promise.allSettled([
      submitGen2SpendSignature(ESCROW_ID, 'seller-1', sign(coop.psbt, 'BILATERAL', 'SELLER'), 'RELEASE', true),
      submitGen2SpendSignature(ESCROW_ID, 'arb-2', sign(ruled.psbt, 'SELLER_WITH_QUORUM', 'ARBITER_2')),
    ])
    expect(outcomes.filter((o) => o.status === 'fulfilled')).toHaveLength(1)
    const lost = outcomes.find((o) => o.status === 'rejected') as PromiseRejectedResult
    expect(String(lost.reason.message)).toMatch(/already has a complete (RELEASE|REFUND) spend/)
    expect(broadcasts).toHaveLength(1)
    expect(spends).toHaveLength(1)
    expect(transitions).toHaveLength(1)
    // Recorded but not yet seen: the escrow is still disputed and the other path is refused outright.
    escrowRow.status = 'DISPUTED'
    const winner = plans.find((p) => p.id === spends[0].planId)!
    if (winner.path === 'BILATERAL') await expect(gen2SpendRequestFor(ESCROW_ID, 'arb-3')).rejects.toThrow(/no other spend is accepted/)
    else await expect(gen2SpendRequestFor(ESCROW_ID, 'buyer-1', 'RELEASE', true)).rejects.toThrow(/no other spend is accepted/)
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
    expect(await submitGen2SpendSignature(ESCROW_ID, 'seller-1', sign(r.psbt, 'BILATERAL', 'SELLER'), 'RELEASE').catch((e) => e.message)).toMatch(/needs escrow .* in PAYMENT_PENDING or DISPUTED, not COMPLETED/)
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
    escrowRow.status = 'DISPUTED'
    disputeRow = { id: 'd-1', status: 'OPEN', ruling: null }
    broadcasts.length = 0
  })

  it("one party alone, during a dispute, prepares and signs but never finalizes or sends: zero broadcast, nothing recorded", async () => {
    const r = await gen2SpendRequestFor(ESCROW_ID, 'buyer-1', 'REFUND', true)
    expect(await submitGen2SpendSignature(ESCROW_ID, 'buyer-1', sign(r.psbt, 'BILATERAL', 'BUYER'), 'REFUND', true)).toMatchObject({ complete: false, signers: ['BUYER'] })
    expect(await submitGen2SpendSignature(ESCROW_ID, 'buyer-1', sign(r.psbt, 'BILATERAL', 'BUYER'), 'REFUND', true)).toMatchObject({ complete: false }) // again: still one party
    await expect(submitGen2SpendSignature(ESCROW_ID, 'buyer-1', sign(sign(r.psbt, 'BILATERAL', 'BUYER'), 'BILATERAL', 'SELLER'), 'REFUND', true)).rejects.toThrow(/a role you do not hold/)
    expect(broadcasts).toHaveLength(0)
    expect(spends).toHaveLength(0)
    expect(escrowRow.status).toBe('DISPUTED')
    expect(disputeRow).toMatchObject({ status: 'OPEN' })
  })

  it("both signatures but a payee destination that no longer verifies is never finalized or sent: zero broadcast", async () => {
    const r = await gen2SpendRequestFor(ESCROW_ID, 'buyer-1', 'REFUND', true)
    destinations[1].signature = destinationSignature('SELLER', BUYER_ADDR) // a signature for another address
    await submitGen2SpendSignature(ESCROW_ID, 'buyer-1', sign(r.psbt, 'BILATERAL', 'BUYER'), 'REFUND', true)
    await expect(submitGen2SpendSignature(ESCROW_ID, 'seller-1', sign(r.psbt, 'BILATERAL', 'SELLER'), 'REFUND', true)).rejects.toThrow(/signed destination for this funding outpoint: nothing finalized or broadcast/)
    expect(broadcasts).toHaveLength(0)
    expect(spends).toHaveLength(0)
    expect(escrowRow.status).toBe('DISPUTED')
  })
})

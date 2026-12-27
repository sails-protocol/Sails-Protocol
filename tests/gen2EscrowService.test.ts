// Gen-2 Taproot escrow service with an in-memory store that mimics the tables' unique keys. Vector: a hardware simulator
// registered this policy and signed the buyer's possession proof (Bitcoin Core 32.1 gave the same address/checksum).
import { Prisma } from '@prisma/client'
import { createHash } from 'crypto'
import * as bitcoin from 'bitcoinjs-lib'
import * as ecc from '@bitcoinerlab/secp256k1'
import { HDKey } from '@scure/bip32'
import { gen2EscrowFromPolicy, gen2KeyProofRequest, gen2KeyProofSighash, gen2TapleafHash, registerBitcoinEscrowChain, verifyGen2PublicPolicy, type Gen2Role } from '../src/modules/open-settlement/gen2-btc'
import { checkEscrowSigningRequest, verifyEscrowSigningResponse, type EscrowSigningRequest, type EscrowSigningResponse } from '../packages/sails-sdk/src/modules/escrow-signing'
import { Gen2Signer, type Gen2RegistryStore } from '../packages/sails-sdk/src/modules/gen2-signer'
import { gen2ProofSignature } from '../src/modules/open-settlement/gen2-proof-input'

const ESCROW_ID = 'bd8b6483-5a94-494f-8d48-fc5e951c12ea'
const FIVE = [
  'tpubDE1nChiZPpv5nFyAfJrQ81Hf98A8P4AvG4JDiJeWgtuwRchEQ9MZQ8yEhCxAVSyET56NqrdfFpMD1PfATccffxJXPqnhqj5oi8udne296H1',
  'tpubDF3e1f7CuDY6DSgFWWWVrsobRR6sEavEAe5uxZAJwNb1Aqfakvq9nGENTvFKn1PyLCGuypt7FhBxKZ5ftXxFUiFQF4oS2Yucvw3NXPGQDH9',
  'tpubDDvEMFzrnV4SS8acCUbCNske7eKbqER2DXm6Vu1wme4zer8D1kyMeF3zC76KaDDUkRWrsDjg2nwkNMPbneb8FRd5TDdVLHgxRBaaQYHEuHd',
  'tpubDEpNs2qGFD7Xur9XNo6DhkcMCr31FQbjoxrk27j8hQEdnmMP61gpaJaBtWZYmj4UAitCyT43QHnGqeP3gpHZfx2PBWG99ei41VMjJHhz1CQ',
  'tpubDFUyVnrY5CGR7aRtQMrEmqwyZRSS2AtQHetEtZatT7M884KaF6yjDzcrb98iQHqPD7oKxu9KkNsJ7aPSnjkQAnZjKHDSBUDDC8JAmPw4uc7',
]
const ADDRESS = 'bcrt1p25x7ljygs76jf4cktln885gpxmnn0mhxhr6duln7ukervgz92xzq9lm7ul'

let mockConfig: any
jest.mock('../src/common/logger', () => ({ childLogger: () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn() }) }))
jest.mock('../src/config', () => ({ get config() { return mockConfig } }))

const kv = new Map<string, string>()
const ttls = new Map<string, unknown[]>()
jest.mock('../src/common/redis', () => ({ redis: { set: async (k: string, v: string, ...ttl: unknown[]) => { kv.set(k, v); ttls.set(k, ttl); return 'OK' } } }))
jest.mock('../src/common/redis/atomic-consume', () => ({ atomicConsume: async (k: string) => { const v = kv.get(k) ?? null; kv.delete(k); return v } }))

type Row = Record<string, any>
const tables: Record<string, Row[]> = { keys: [], leafKeys: [], policies: [], publicPolicies: [], possessions: [], confirmations: [], destinations: [] }
let escrowRow: Row
const unique = () => new Prisma.PrismaClientKnownRequestError('unique', { code: 'P2002', clientVersion: 'test' })
function table(name: string, uniques: string[][]) {
  return {
    create: async ({ data }: { data: Row }) => {
      if (uniques.some((u) => tables[name].some((r) => u.every((f) => r[f] === data[f])))) throw unique()
      tables[name].push({ ...data }); return data
    },
    findMany: async ({ where }: { where: Row }) => tables[name].filter((r) => Object.entries(where).every(([k, v]) => r[k] === v)),
    count: async ({ where }: { where: Row }) => tables[name].filter((r) => Object.entries(where).every(([k, v]) => r[k] === v)).length,
    findUnique: async ({ where }: { where: Row }) => {
      const w = where.escrowId_role ?? where
      return tables[name].find((r) => Object.entries(w).every(([k, v]) => r[k] === v)) ?? null
    },
  }
}
let pairRow: Row | null
let operatorSets: Row[]
const mockDb: any = {
  escrow: { findUnique: async () => escrowRow },
  commitmentPair: { findUnique: async () => pairRow },
  gen2OperatorSet: { findUnique: async ({ where }: { where: Row }) => operatorSets.find((o) => o.digest === where.digest) ?? null },
  gen2EscrowKey: table('keys', [['escrowId', 'role'], ['keyId']]),
  gen2EscrowLeafKey: table('leafKeys', [['escrowId', 'role', 'slot'], ['key'], ['challenge']]),
  gen2EscrowPolicy: table('policies', [['escrowId'], ['address']]),
  gen2EscrowPublicPolicy: table('publicPolicies', [['escrowId'], ['address'], ['outputScript']]),
  gen2KeyPossession: table('possessions', [['escrowId', 'role'], ['challenge']]),
  gen2DescriptorConfirmation: table('confirmations', [['escrowId', 'role']]),
  gen2DestinationAuthorization: table('destinations', [['escrowId', 'role']]),
}
let users: Row[]
mockDb.user = { findMany: async () => users }
const lockCalls: string[] = []
mockDb.trade = { findUnique: async () => escrowRow?.trade ?? null }
mockDb.$executeRaw = async (strings: TemplateStringsArray, ...values: unknown[]) => { lockCalls.push(strings.join('?') + ' ' + values.join(',')); return [] }
mockDb.$transaction = async (fn: (tx: any) => Promise<unknown>) => {
  const snapshot = JSON.stringify(tables)
  try { return await fn(mockDb) } catch (e) { Object.assign(tables, JSON.parse(snapshot)); throw e }
}
jest.mock('../src/common/database', () => ({ get prisma() { return mockDb } }))

let mockChain: { claimed?: string[]; utxos: any[]; outputs: Record<string, { scriptpubkey: string; value: number } | null>; height: number | null; tip: number }
jest.mock('../src/modules/open-settlement/multisig.provider', () => ({
  fetchAddressUtxos: async () => mockChain.utxos,
  fetchTransactionOutput: async (txid: string, vout: number) => mockChain.outputs[`${txid}:${vout}`] ?? null,
  fetchTransactionConfirmationStatus: async () => ({ confirmed: mockChain.height !== null, blockHeight: mockChain.height }),
  fetchChainTipHeight: async () => mockChain.tip,
  fetchTransactionHex: async (txid: string) => { const hex = mockTxHex[txid]; if (!hex) throw new Error('not found'); return hex },
  outpointsClaimedByOtherEscrows: async () => new Set(mockChain.claimed ?? []),
  fetchBlockHashAtHeight: async (h: number) => {
    if (mockGenesis instanceof Error) throw mockGenesis
    if (h !== 0) throw new Error('only the genesis is read')
    return mockGenesis
  },
}))
let mockGenesis: string | Error = ''
// The amount floor (gen2-floor.ts, tested on its own): what the issuing paths ask before a deposit address is given.
const mockViable = jest.fn()
jest.mock('../src/modules/open-settlement/gen2-floor', () => ({ assertGen2AmountViable: (...a: unknown[]) => mockViable(...a) }))
let mockTxHex: Record<string, string> = {}

import { AppError } from '../src/common/errors'
import { GEN2_SIGNET, assertGen2CreationOpen, gen2CreationOpen, gen2Network, gen2OperatorSetDigest } from '../src/modules/open-settlement/gen2-gate'
import {
  registerGen2AccountKey, issueGen2LeafKeyChallenge, submitGen2LeafKey, issueGen2LeafKeyRound, submitGen2LeafKeyRound, issueGen2PossessionChallenge, submitGen2Possession, confirmGen2Descriptor, gen2DepositOffer, gen2LockFunds, gen2DestinationRequestFor, submitGen2Destination,
} from '../src/modules/open-settlement/gen2-escrow.service'
import { gen2DepositRecordRequestFor, gen2DepositTxFor, gen2PolicyConfirmationRequestFor, gen2PublicPolicyFor } from '../src/modules/open-settlement/gen2-steps.service'

const ROLE_IDS: Record<string, string> = { BUYER: 'buyer-1', SELLER: 'seller-1', ARBITER_1: 'arb-1', ARBITER_2: 'arb-2', ARBITER_3: 'arb-3' }
const ROLES = ['BUYER', 'SELLER', 'ARBITER_1', 'ARBITER_2', 'ARBITER_3']

beforeEach(() => {
  mockConfig = { features: { gen2TaprootEscrow: true, multisigReleaseReorgSweeper: true, fundingOpen: true }, multisig: { network: 'regtest' }, settlement: { trustedArbitrators: ['arb-1', 'arb-2', 'arb-3'] } }
  for (const k of Object.keys(tables)) tables[k] = []
  kv.clear()
  ttls.clear()
  mockTxHex = {}
  escrowRow = { id: ESCROW_ID, type: 'MULTISIG_TAPROOT', status: 'CREATED', commitmentPairId: 'pair-1', lockedAmount: '0.001', txLockId: null, trade: { buyerId: 'buyer-1', sellerId: 'seller-1' } }
  mockViable.mockReset().mockResolvedValue(undefined)
  const ids = ['arb-1', 'arb-2', 'arb-3'], keys = ['a'.repeat(64), 'b'.repeat(64), 'c'.repeat(64)]
  const digest = gen2OperatorSetDigest(ids, keys)
  operatorSets = [{ digest, operatorIds: ids, operatorPublicKeys: keys }]
  pairRow = { rail: 'MULTISIG_TAPROOT', policy: { policyVersion: `sails-arbitration-gen2-quorum-v1/${digest}` }, trade: { commitmentVersion: 3 }, arbitration: { arbiterRef: 'd'.repeat(64) } }
  users = [{ id: 'buyer-1', publicKey: 'e'.repeat(64) }, { id: 'seller-1', publicKey: 'f'.repeat(64) }, { id: 'judge-1', publicKey: 'd'.repeat(64) }]
})

async function registerAll() {
  for (const [i, role] of ROLES.entries()) await registerGen2AccountKey(ESCROW_ID, role, ROLE_IDS[role], FIVE[i])
}

// Test keys only: per-escrow accounts m/86'/1'/0' of five fixed test seeds, signed in software (the proof message is
// what a device signs; the hardware rehearsal re-proves it on the simulator).
const TPUB = { private: 0x04358394, public: 0x043587cf }
const SOFT = ROLES.map((_, i) => HDKey.fromMasterSeed(new Uint8Array(32).fill(i + 1), TPUB).derive("m/86'/1'/0'"))
async function registerSoft() {
  for (const [i, role] of ROLES.entries()) await registerGen2AccountKey(ESCROW_ID, role, ROLE_IDS[role], SOFT[i].publicExtendedKey)
}
async function softEscrow() {
  const row = tables.policies[0]
  return { escrow: gen2EscrowFromPolicy({ template: row.template, keys: row.keys }, 'regtest'), checksum: row.descriptorChecksum as string }
}
/** Signs the virtual proof of `message` (the node's own text) with the role's …/0/0 key through its leaf. */
function softSign(message: string, role: string): string {
  const row = tables.policies[0]
  const escrow = gen2EscrowFromPolicy({ template: row.template, keys: row.keys }, 'regtest')
  const toSpend = new bitcoin.Transaction()
  toSpend.version = 0
  const tag = createHash('sha256').update('BIP0322-signed-message').digest()
  toSpend.addInput(Buffer.alloc(32), 0xffffffff, 0, bitcoin.script.compile([bitcoin.opcodes.OP_0, createHash('sha256').update(Buffer.concat([tag, tag, Buffer.from(message)])).digest()]))
  toSpend.addOutput(Buffer.from(escrow.outputScript, 'hex'), 1n)
  const toSign = new bitcoin.Transaction()
  toSign.version = 2
  toSign.addInput(toSpend.getHash(), 0, 0xfffffffd)
  const note = message.startsWith('Sails escrow payout destination') ? `Sails payout to ${/address: (\S+)/.exec(message)![1]}` : 'Sails key possession proof - moves no funds'
  toSign.addOutput(bitcoin.script.compile([bitcoin.opcodes.OP_RETURN, Buffer.from(note)]), 0n)
  const leaf = Buffer.from(role.startsWith('ARBITER') ? escrow.leaves.buyerQuorum : escrow.leaves.buyerSeller, 'hex')
  const sighash = toSign.hashForWitnessV1(0, [Buffer.from(escrow.outputScript, 'hex')], [1n], bitcoin.Transaction.SIGHASH_DEFAULT, gen2TapleafHash(leaf))
  return Buffer.from(ecc.signSchnorr(sighash, SOFT[ROLES.indexOf(role)].deriveChild(0).deriveChild(0).privateKey!)).toString('hex')
}

describe("gen-2 creation gate", () => {
  it("opens only with the flag on regtest", () => {
    expect(() => assertGen2CreationOpen()).not.toThrow()
    mockConfig.features.gen2TaprootEscrow = undefined
    expect(() => assertGen2CreationOpen()).toThrow(/turned off/)
    mockConfig.features.gen2TaprootEscrow = true
    // the release reorg sweeper is a precondition of admission (capacity L4 and the closed-escrow reorg watch)
    for (const v of [undefined, false]) {
      mockConfig.features.multisigReleaseReorgSweeper = v
      expect(() => assertGen2CreationOpen()).toThrow(/needs the release reorg sweeper/)
      expect(gen2CreationOpen()).toBe(false)
    }
    mockConfig.features.multisigReleaseReorgSweeper = true
    expect(gen2CreationOpen()).toBe(true)
    for (const n of ['testnet', 'mainnet', 'signet', 'Regtest', '', undefined]) {
      mockConfig.multisig.network = n
      expect(() => assertGen2CreationOpen()).toThrow(/do not run on/)
      expect(gen2CreationOpen()).toBe(false)
    }
  })
})

describe("gen-2 signet rehearsal: explicit configuration only, the explorer's genesis checked", () => {
  const SIGNET_GENESIS = '00000008819873e925422c1ff0f99f7cc9bbb232af63a077a480a3633bee1ef6'
  const TESTNET3_GENESIS = '000000000933ea01ad0ee984209779baaec3ced90fa3f408719526f8d77f4943'
  const errorOf = (p: Promise<unknown>) => p.then(() => '', (e: Error) => String(e.message))
  const signet = () => { mockConfig.features.gen2RehearsalNetwork = 'signet'; mockConfig.multisig.network = 'testnet' }

  it("runs on signet only with GEN2_REHEARSAL_NETWORK=signet over a testnet node; testnet itself is never the escrow's network", () => {
    expect(GEN2_SIGNET.genesisHash).toBe(SIGNET_GENESIS)
    signet()
    expect(gen2Network()).toBe('signet')
    expect(gen2CreationOpen()).toBe(true)
    for (const node of ['regtest', 'mainnet', 'signet', '', undefined]) {
      mockConfig.multisig.network = node
      expect(() => gen2Network()).toThrow(/do not run on/)
    }
    mockConfig.multisig.network = 'testnet'
    for (const rehearsal of ['testnet', 'mainnet', 'regtest', 'Signet', '']) {
      mockConfig.features.gen2RehearsalNetwork = rehearsal
      expect(() => gen2Network()).toThrow(/do not run on/)
      expect(gen2CreationOpen()).toBe(false)
    }
    delete mockConfig.features.gen2RehearsalNetwork
    expect(() => gen2Network()).toThrow(/do not run on testnet/)
  })

  it("before any operation the explorer's genesis must be the public signet's: another chain or no answer refuses, with no fallback", async () => {
    signet()
    const op = () => issueGen2LeafKeyChallenge(ESCROW_ID, 'BUYER', 'buyer-1', 0, '11'.repeat(32))
    mockGenesis = TESTNET3_GENESIS
    expect(await errorOf(op())).toMatch(/does not serve the public signet/)
    mockGenesis = new Error('explorer down')
    expect(await errorOf(op())).toMatch(/could not be confirmed/)
    mockGenesis = SIGNET_GENESIS
    expect(await errorOf(op())).not.toMatch(/signet rehearsal/)
    // Binding the deposit reads the explorer too: on another chain it is refused before any output is read.
    mockGenesis = TESTNET3_GENESIS
    expect(await errorOf(gen2LockFunds({ id: ESCROW_ID, tradeId: 'trade-1', lockedAmount: '0.001', snapshotProtocolFeeRate: '0' }))).toMatch(/does not serve the public signet/)
    // On regtest the genesis is never read.
    delete mockConfig.features.gen2RehearsalNetwork
    mockConfig.multisig.network = 'regtest'
    mockGenesis = new Error('must not be called')
    expect(await errorOf(op())).not.toMatch(/signet rehearsal/)
  })
})

describe("gen-2 key registration and policy", () => {
  it("builds and records the policy, @5 computed, when the fifth key arrives; the address is the device-verified one", async () => {
    await registerAll()
    expect(tables.policies).toHaveLength(1)
    expect(tables.policies[0]).toMatchObject({ escrowId: ESCROW_ID, network: 'regtest', descriptorChecksum: 'ayfkaxte', address: ADDRESS })
    expect(tables.policies[0].keys).toHaveLength(6)
  })

  it("takes the escrow lock before each registration, so concurrent last keys cannot both miss the policy and a cancel is seen", async () => {
    lockCalls.length = 0
    await registerGen2AccountKey(ESCROW_ID, 'BUYER', 'buyer-1', FIVE[0])
    expect(lockCalls).toEqual([`SELECT pg_advisory_xact_lock(hashtext(?)::bigint) ${ESCROW_ID}`])
  })

  it("a cancelled trade takes no key, so its last key never creates an address, and gives no address already created", async () => {
    for (const [i, role] of ROLES.slice(0, 4).entries()) await registerGen2AccountKey(ESCROW_ID, role, ROLE_IDS[role], FIVE[i])
    escrowRow!.trade.status = 'CANCELLED'
    await expect(registerGen2AccountKey(ESCROW_ID, 'ARBITER_3', ROLE_IDS.ARBITER_3, FIVE[4])).rejects.toMatchObject({ statusCode: 409, code: 'TRADE_CANCELLED' })
    expect(tables.policies).toHaveLength(0)
    escrowRow!.trade.status = 'ACTIVE'
    await registerGen2AccountKey(ESCROW_ID, 'ARBITER_3', ROLE_IDS.ARBITER_3, FIVE[4])
    escrowRow!.trade.status = 'CANCELLED'
    await expect(gen2DepositOffer(ESCROW_ID, 'seller-1', ADDRESS)).rejects.toMatchObject({ code: 'TRADE_CANCELLED' })
  })

  it("refuses the wrong party, a second key for a role, and the same key material for another role or escrow", async () => {
    await expect(registerGen2AccountKey(ESCROW_ID, 'BUYER', 'seller-1', FIVE[0])).rejects.toThrow(/Not the BUYER/)
    await expect(registerGen2AccountKey(ESCROW_ID, 'ARBITER_2', 'arb-1', FIVE[3])).rejects.toThrow(/Not the ARBITER_2/)
    await registerGen2AccountKey(ESCROW_ID, 'BUYER', 'buyer-1', FIVE[0])
    await expect(registerGen2AccountKey(ESCROW_ID, 'BUYER', 'buyer-1', FIVE[1])).rejects.toThrow(/already registered/)
    await expect(registerGen2AccountKey(ESCROW_ID, 'SELLER', 'seller-1', FIVE[0])).rejects.toThrow(/already registered/)
    escrowRow = { ...escrowRow, id: 'other-escrow' }
    await expect(registerGen2AccountKey('other-escrow', 'BUYER', 'buyer-1', FIVE[0])).rejects.toThrow(/already registered/)
  })

  it("refuses a malformed or private key, an unknown role, a non-Gen-2 escrow and a funded one", async () => {
    await expect(registerGen2AccountKey(ESCROW_ID, 'BUYER', 'buyer-1', 'xpub-nope')).rejects.toThrow(/not a public extended key/)
    await expect(registerGen2AccountKey(ESCROW_ID, 'OWNER', 'buyer-1', FIVE[0])).rejects.toThrow(/role must be one of/)
    escrowRow = { ...escrowRow, type: 'MULTISIG' }
    await expect(registerGen2AccountKey(ESCROW_ID, 'BUYER', 'buyer-1', FIVE[0])).rejects.toThrow(/not a Gen-2 Taproot escrow/)
    escrowRow = { ...escrowRow, type: 'MULTISIG_TAPROOT', status: 'FUNDS_LOCKED' }
    await expect(registerGen2AccountKey(ESCROW_ID, 'BUYER', 'buyer-1', FIVE[0])).rejects.toThrow(/no longer accepts keys/)
  })
})

describe("gen-2 arbitrators come from the signed pair, never the configuration", () => {
  it("a reordered or replaced configuration, or a newer operator set, does not change who registers ARBITER_n", async () => {
    mockConfig.settlement.trustedArbitrators = ['arb-9', 'arb-3', 'arb-2']
    const newer = { ids: ['arb-9', 'arb-3', 'arb-2'], keys: ['d'.repeat(64), 'c'.repeat(64), 'b'.repeat(64)] }
    operatorSets.push({ digest: gen2OperatorSetDigest(newer.ids, newer.keys), operatorIds: newer.ids, operatorPublicKeys: newer.keys })
    await expect(registerGen2AccountKey(ESCROW_ID, 'ARBITER_1', 'arb-9', FIVE[2])).rejects.toThrow(/Not the ARBITER_1/)
    await registerGen2AccountKey(ESCROW_ID, 'ARBITER_1', 'arb-1', FIVE[2])
    expect(tables.keys).toEqual([expect.objectContaining({ role: 'ARBITER_1', participantId: 'arb-1' })])
  })

  it("refuses without a Gen-2 pair, with another policy version, an unrecorded set, or a set that does not hash to its digest", async () => {
    const version = pairRow!.policy.policyVersion
    pairRow = { rail: 'MULTISIG', policy: { policyVersion: version } }
    await expect(registerGen2AccountKey(ESCROW_ID, 'ARBITER_1', 'arb-1', FIVE[2])).rejects.toThrow(/no Gen-2 commitment pair/)
    for (const v of ['sails-arbitration-multisig-fixed-v1', operatorSets[0].digest, `sails-arbitration-gen2-quorum-v1/${'f'.repeat(64)}`]) {
      pairRow = { rail: 'MULTISIG_TAPROOT', policy: { policyVersion: v } }
      await expect(registerGen2AccountKey(ESCROW_ID, 'ARBITER_1', 'arb-1', FIVE[2])).rejects.toThrow(/not recorded/)
    }
    pairRow = { rail: 'MULTISIG_TAPROOT', policy: { policyVersion: version } }
    operatorSets[0] = { ...operatorSets[0], operatorIds: ['arb-9', 'arb-2', 'arb-3'] }
    await expect(registerGen2AccountKey(ESCROW_ID, 'ARBITER_1', 'arb-9', FIVE[2])).rejects.toThrow(/not recorded/)
  })
})

describe("gen-2 possession, descriptor confirmation and deposit offer", () => {
  it("nothing before the policy exists", async () => {
    await expect(issueGen2PossessionChallenge(ESCROW_ID, 'BUYER', 'buyer-1')).rejects.toThrow(/no Gen-2 policy yet/)
  })

  it("issues a challenge bound to escrow and role, with what the device signs", async () => {
    await registerAll()
    const c = await issueGen2PossessionChallenge(ESCROW_ID, 'SELLER', 'seller-1')
    expect(c.challenge).toMatch(/^[0-9a-f]{64}$/)
    expect(c.message).toContain(`escrow: ${ESCROW_ID}`)
    expect(c.input.keypathSuffix).toBe('/0/0')
    expect(c.message).toContain('policy: ayfkaxte')
    const op = await issueGen2PossessionChallenge(ESCROW_ID, 'ARBITER_1', 'arb-1') // operators prove possession too
    expect(op.message).toContain('role: ARBITER_1')
    expect(JSON.parse(kv.get(`gen2:possession:${op.challenge}`)!)).toEqual({ escrowId: ESCROW_ID, role: 'ARBITER_1', network: 'regtest', policy: 'ayfkaxte' })
    await expect(issueGen2PossessionChallenge(ESCROW_ID, 'ARBITER_1', 'arb-2')).rejects.toThrow(/Not the ARBITER_1/)
    await expect(issueGen2PossessionChallenge(ESCROW_ID, 'ARBITER_4', 'arb-1')).rejects.toThrow(/role must be one of/)
  })

  it("accepts each role's proof once (operators included), consuming the nonce; refuses a forged, reused, foreign-role or other-policy nonce", async () => {
    await registerSoft()
    const { checksum } = await softEscrow()
    for (const role of ROLES) {
      const c = await issueGen2PossessionChallenge(ESCROW_ID, role, ROLE_IDS[role])
      const sig = softSign(c.message, role)
      if (role === 'BUYER') {
        await expect(submitGen2Possession(ESCROW_ID, role, ROLE_IDS[role], c.challenge, sig.slice(0, -2) + (sig.endsWith('00') ? '01' : '00'))).rejects.toThrow(/refused/)
        expect(kv.has(`gen2:possession:${c.challenge}`)).toBe(true) // a bad signature never burns the nonce
      }
      expect(await submitGen2Possession(ESCROW_ID, role, ROLE_IDS[role], c.challenge, sig)).toEqual({ escrowId: ESCROW_ID, role, verified: true })
      await expect(submitGen2Possession(ESCROW_ID, role, ROLE_IDS[role], c.challenge, sig)).rejects.toThrow(/refused/)
    }
    expect(tables.possessions.map((p) => p.role)).toEqual(ROLES)
    // A valid signature over a nonce issued for another role, or for another policy version, is refused.
    tables.possessions = []
    const n = 'ee'.repeat(32)
    for (const record of [{ escrowId: ESCROW_ID, role: 'SELLER', network: 'regtest', policy: checksum }, { escrowId: ESCROW_ID, role: 'BUYER', network: 'regtest', policy: 'qqqqqqqq' }]) {
      kv.set(`gen2:possession:${n}`, JSON.stringify(record))
      const msg = (await issueGen2PossessionChallenge(ESCROW_ID, 'BUYER', 'buyer-1')).message.replace(/challenge: [0-9a-f]{64}/, `challenge: ${n}`)
      await expect(submitGen2Possession(ESCROW_ID, 'BUYER', 'buyer-1', n, softSign(msg, 'BUYER'))).rejects.toThrow(/refused/)
    }
  })

  it("confirms the descriptor only after possession and with the policy's checksum; offers the deposit only when both parties did and the client's address matches", async () => {
    await registerAll()
    await expect(confirmGen2Descriptor(ESCROW_ID, 'BUYER', 'buyer-1', 'ayfkaxte')).rejects.toThrow(/prove key possession/)
    tables.possessions.push({ escrowId: ESCROW_ID, role: 'BUYER' }, { escrowId: ESCROW_ID, role: 'SELLER' }, { escrowId: ESCROW_ID, role: 'ARBITER_1' }, { escrowId: ESCROW_ID, role: 'ARBITER_2' })
    await expect(confirmGen2Descriptor(ESCROW_ID, 'BUYER', 'buyer-1', 'qqqqqqqq')).rejects.toThrow(/does not match/)
    await confirmGen2Descriptor(ESCROW_ID, 'BUYER', 'buyer-1', 'ayfkaxte')
    await expect(gen2DepositOffer(ESCROW_ID, 'buyer-1', ADDRESS)).rejects.toThrow(/ARBITER_3 has not proved key possession/) // all five proofs first
    tables.possessions.push({ escrowId: ESCROW_ID, role: 'ARBITER_3' })
    await expect(gen2DepositOffer(ESCROW_ID, 'buyer-1', ADDRESS)).rejects.toThrow(/SELLER has not confirmed/)
    await confirmGen2Descriptor(ESCROW_ID, 'SELLER', 'seller-1', 'ayfkaxte')
    await expect(gen2DepositOffer(ESCROW_ID, 'arb-1', ADDRESS)).rejects.toThrow(/Not a party/)
    await expect(gen2DepositOffer(ESCROW_ID, 'seller-1', 'bcrt1qw508d6qejxtdg4y5r3zarvary0c5xw7kygt080')).rejects.toThrow(/Do not send funds/)
    expect(await gen2DepositOffer(ESCROW_ID, 'seller-1', ADDRESS)).toEqual({ escrowId: ESCROW_ID, address: ADDRESS, descriptorChecksum: 'ayfkaxte' })
    mockConfig.features.fundingOpen = false
    await expect(gen2DepositOffer(ESCROW_ID, 'seller-1', ADDRESS)).rejects.toThrow(/deposit address/)
  })

  it("checks the amount floor again before issuing the address: a refusal gives no address and keeps the node's code; never once anything pays the address", async () => {
    await registerAll()
    for (const role of ROLES) tables.possessions.push({ escrowId: ESCROW_ID, role })
    for (const role of ['BUYER', 'SELLER']) tables.confirmations.push({ escrowId: ESCROW_ID, role, descriptorChecksum: 'ayfkaxte' })
    mockChain = { utxos: [], outputs: {}, height: null, tip: 0 }
    mockViable.mockRejectedValue(new AppError('below the floor', 409, 'GEN2_FEE_TOO_HIGH_FOR_AMOUNT'))
    await expect(gen2DepositOffer(ESCROW_ID, 'seller-1', ADDRESS)).rejects.toMatchObject({ statusCode: 409, code: 'GEN2_FEE_TOO_HIGH_FOR_AMOUNT' })
    expect(mockViable).toHaveBeenCalledWith(100000, 'GEN2_FEE_TOO_HIGH_FOR_AMOUNT')
    mockViable.mockRejectedValue(new AppError('stale', 503, 'GEN2_FEE_ESTIMATE_STALE'))
    await expect(gen2DepositOffer(ESCROW_ID, 'seller-1', ADDRESS)).rejects.toMatchObject({ statusCode: 503, code: 'GEN2_FEE_ESTIMATE_STALE' })
    mockViable.mockClear()
    mockViable.mockRejectedValue(new AppError('below the floor', 409, 'GEN2_FEE_TOO_HIGH_FOR_AMOUNT'))
    mockChain.utxos = [{ txid: 'cd'.repeat(32), vout: 0, value: 546, status: { confirmed: true } }] // third-party dust is not the deposit: the floor still applies
    await expect(gen2DepositOffer(ESCROW_ID, 'seller-1', ADDRESS)).rejects.toMatchObject({ code: 'GEN2_FEE_TOO_HIGH_FOR_AMOUNT' })
    mockViable.mockClear()
    mockChain.utxos.push({ txid: 'cd'.repeat(32), vout: 1, value: 100000, status: { confirmed: false } }) // the exact deposit, detected, not bound: shown, floor not asked
    expect(await gen2DepositOffer(ESCROW_ID, 'seller-1', ADDRESS)).toMatchObject({ address: ADDRESS })
    expect(mockViable).not.toHaveBeenCalled()
    mockChain.utxos = []
    escrowRow.txLockId = 'ab'.repeat(32) // a bound deposit: the address is shown, the floor not asked
    expect(await gen2DepositOffer(ESCROW_ID, 'seller-1', ADDRESS)).toMatchObject({ address: ADDRESS })
    expect(mockViable).not.toHaveBeenCalled()
  })

  it("refuses when the recorded output no longer matches the policy, or the node's network changed", async () => {
    await registerAll()
    tables.policies[0].outputScript = '51200000'
    await expect(issueGen2PossessionChallenge(ESCROW_ID, 'BUYER', 'buyer-1')).rejects.toThrow(/does not match its policy/)
    tables.policies[0].outputScript = undefined
    mockConfig.multisig.network = 'testnet'
    await expect(issueGen2PossessionChallenge(ESCROW_ID, 'BUYER', 'buyer-1')).rejects.toThrow(/do not run on/)
  })

  it("off regtest every operation on an existing Gen-2 escrow is refused, before anything is read or written", async () => {
    await registerAll()
    const before = JSON.stringify(tables)
    for (const n of ['testnet', 'mainnet']) {
      mockConfig.multisig.network = n
      await expect(registerGen2AccountKey(ESCROW_ID, 'BUYER', 'buyer-1', 'x'.repeat(111))).rejects.toThrow(/do not run on/)
      await expect(issueGen2PossessionChallenge(ESCROW_ID, 'BUYER', 'buyer-1')).rejects.toThrow(/do not run on/)
      await expect(confirmGen2Descriptor(ESCROW_ID, 'BUYER', 'buyer-1', 'ayfkaxte')).rejects.toThrow(/do not run on/)
      await expect(gen2DepositOffer(ESCROW_ID, 'seller-1', ADDRESS)).rejects.toThrow(/do not run on/)
      await expect(gen2DestinationRequestFor(ESCROW_ID, 'BUYER', 'buyer-1', ADDRESS)).rejects.toThrow(/do not run on/)
    }
    expect(JSON.stringify(tables)).toBe(before)
  })

  it("with the flag off on regtest, an escrow already created keeps its lifecycle (only new escrows are blocked)", async () => {
    await registerAll()
    mockConfig.features.gen2TaprootEscrow = false
    expect(() => assertGen2CreationOpen()).toThrow(/turned off/)
    const challenge = await issueGen2PossessionChallenge(ESCROW_ID, 'BUYER', 'buyer-1')
    expect(challenge).toEqual(expect.objectContaining({ challenge: expect.stringMatching(/^[0-9a-f]{64}$/) }))
  })

  it("with the release reorg sweeper off, an escrow already created keeps its lifecycle (only admission closes)", async () => {
    await registerAll()
    mockConfig.features.multisigReleaseReorgSweeper = false
    expect(() => assertGen2CreationOpen()).toThrow(/needs the release reorg sweeper/)
    const challenge = await issueGen2PossessionChallenge(ESCROW_ID, 'SELLER', 'seller-1')
    expect(challenge).toEqual(expect.objectContaining({ challenge: expect.stringMatching(/^[0-9a-f]{64}$/) }))
  })
})

describe("gen-2 deposit binds one exact outpoint (D1)", () => {
  const T = (c: string) => c.repeat(64)
  const SCRIPT = Buffer.from(require('bitcoinjs-lib').address.toOutputScript(ADDRESS, require('bitcoinjs-lib').networks.regtest)).toString('hex')
  const ESCROW = { id: ESCROW_ID, tradeId: 'trade-1', lockedAmount: '0.001', snapshotProtocolFeeRate: '0' }
  const utxo = (txid: string, value = 100000, confirmed = true) => ({ txid, vout: 1, value, status: { confirmed, block_height: 100 } })
  async function ready(registered = false) {
    if (!registered) await registerAll()
    for (const role of ROLES) tables.possessions.push({ escrowId: ESCROW_ID, role })
    for (const role of ['BUYER', 'SELLER']) tables.confirmations.push({ escrowId: ESCROW_ID, role, descriptorChecksum: 'ayfkaxte' })
  }
  beforeEach(() => {
    mockConfig.multisig.requiredConfirmations = 2
    mockChain = { utxos: [utxo(T('a'))], outputs: { [`${T('a')}:1`]: { scriptpubkey: SCRIPT, value: 100000 } }, height: 100, tip: 101 }
  })

  it("binds the single exact, confirmed outpoint after checking its script and value", async () => {
    await ready()
    expect(await gen2LockFunds(ESCROW)).toEqual({ txId: T('a'), vout: 1, address: ADDRESS, fundedAmount: 100000, confirmedAtHeight: 100, tipHeightAtObservation: 101 })
  })

  it("reads an output of another amount only when it is pointed at for a cancelled trade, and never beside an exact one", async () => {
    await ready()
    const wrong = { txid: T('a'), vout: 1 }
    mockChain.utxos = [utxo(T('a'), 250000), utxo(T('b'), 546)] // the seller's deposit and a stranger's dust
    mockChain.outputs[`${T('a')}:1`] = { scriptpubkey: SCRIPT, value: 250000 }
    await expect(gen2LockFunds(ESCROW, wrong)).rejects.toMatchObject({ code: 'FUNDING_AMOUNT_MISMATCH' })
    expect(await gen2LockFunds(ESCROW, wrong, true)).toMatchObject({ txId: T('a'), vout: 1, fundedAmount: 250000, refundOnly: true })
    await expect(gen2LockFunds(ESCROW, { txid: T('c'), vout: 1 }, true)).rejects.toMatchObject({ code: 'FUNDING_OUTPUT_NOT_FOUND' })
    mockChain.claimed = [`${T('a')}:1`]
    await expect(gen2LockFunds(ESCROW, wrong, true)).rejects.toMatchObject({ code: 'FUNDING_OUTPUT_NOT_FOUND' })
    mockChain.claimed = []
    mockChain.utxos.push(utxo(T('b'), 100000, false)) // the agreed amount, not confirmed yet
    await expect(gen2LockFunds(ESCROW, wrong, true)).rejects.toMatchObject({ code: 'FUNDING_EXACT_DEPOSIT_PRESENT' })
  })

  it("binding a deposit never asks the floor: with the fee above it, or no fee reading, money already sent is bound", async () => {
    await ready()
    mockViable.mockRejectedValue(new AppError('below the floor', 409, 'GEN2_FEE_TOO_HIGH_FOR_AMOUNT'))
    expect(await gen2LockFunds(ESCROW)).toMatchObject({ txId: T('a'), vout: 1, fundedAmount: 100000 })
    mockViable.mockRejectedValue(new AppError('stale', 503, 'GEN2_FEE_ESTIMATE_STALE'))
    expect(await gen2LockFunds(ESCROW)).toMatchObject({ txId: T('a') })
    expect(mockViable).not.toHaveBeenCalled()
  })

  it("refuses before the parties' proofs, a positive fee, ambiguity, another value, a foreign script and shallow depth", async () => {
    await registerAll()
    await expect(gen2LockFunds(ESCROW)).rejects.toThrow(/has not proved key possession/)
    await ready(true)
    await expect(gen2LockFunds({ ...ESCROW, snapshotProtocolFeeRate: '0.01' })).rejects.toThrow(/zero fee/)
    mockChain.utxos = [utxo(T('a')), utxo(T('b'))]
    await expect(gen2LockFunds(ESCROW)).rejects.toMatchObject({ code: 'FUNDING_AMBIGUOUS' })
    await expect(gen2LockFunds(ESCROW, { txid: T('a'), vout: 1 })).resolves.toMatchObject({ txId: T('a') }) // the one already recorded
    await expect(gen2LockFunds(ESCROW, { txid: T('a'), vout: 0 })).rejects.toThrow(/No funding UTXO/) // never another one
    mockChain.claimed = [`${T('b')}:1`] // another escrow's funding is not a candidate
    await expect(gen2LockFunds(ESCROW)).resolves.toMatchObject({ txId: T('a') })
    mockChain.claimed = []
    mockChain.utxos = [utxo(T('a'), 100001)]
    await expect(gen2LockFunds(ESCROW)).rejects.toMatchObject({ code: 'FUNDING_AMOUNT_MISMATCH' })
    mockChain.utxos = [utxo(T('a'), 100000, false)]
    await expect(gen2LockFunds(ESCROW)).rejects.toThrow(/No funding UTXO of EXACTLY 100000/)
    mockChain.utxos = [utxo(T('a'))]
    mockChain.outputs[`${T('a')}:1`] = { scriptpubkey: '0014' + '00'.repeat(20), value: 100000 }
    await expect(gen2LockFunds(ESCROW)).rejects.toMatchObject({ code: 'FUNDING_SCRIPT_MISMATCH' })
    mockChain.outputs[`${T('a')}:1`] = { scriptpubkey: SCRIPT, value: 100000 }
    mockChain.tip = 100
    await expect(gen2LockFunds(ESCROW)).rejects.toThrow(/1 of the required 2 confirmation/)
  })
})

describe("gen-2 payout destination authorization (D3)", () => {
  const PAYOUT = 'bcrt1q6rz28mcfaxtmd6v789l9rrlrusdprr9pz3cppk'
  const FUNDED = 'ab'.repeat(32)

  it("is offered only after funding is bound, signed by the party's own key, bound to the outpoint, and write-once", async () => {
    await registerSoft()
    await expect(gen2DestinationRequestFor(ESCROW_ID, 'SELLER', 'seller-1', PAYOUT)).rejects.toThrow(/no bound funding yet/)
    Object.assign(escrowRow, { status: 'FUNDS_LOCKED', txLockId: FUNDED, txLockVout: 1 })
    const r = await gen2DestinationRequestFor(ESCROW_ID, 'SELLER', 'seller-1', PAYOUT)
    expect(r).toMatchObject({ role: 'SELLER', funded: { txid: FUNDED, vout: 1 }, address: PAYOUT, opReturnNote: `Sails payout to ${PAYOUT}`, final: true })
    expect(r.message).toContain('it cannot be changed')
    await expect(gen2DestinationRequestFor(ESCROW_ID, 'SELLER', 'buyer-1', PAYOUT)).rejects.toThrow(/Not the SELLER/)
    await expect(gen2DestinationRequestFor(ESCROW_ID, 'ARBITER_1', 'arb-1', PAYOUT)).rejects.toThrow(/role must be one of BUYER, SELLER/)
    await expect(gen2DestinationRequestFor(ESCROW_ID, 'SELLER', 'seller-1', 'tb1q6rz28mcfaxtmd6v789l9rrlrusdprr9pv89r0m')).rejects.toThrow(/not valid for the escrow's network/)

    const sig = softSign(r.message, 'SELLER')
    await expect(submitGen2Destination(ESCROW_ID, 'SELLER', 'seller-1', 'bcrt1qw508d6qejxtdg4y5r3zarvary0c5xw7kygt080', sig)).rejects.toThrow(/refused/) // another address
    await expect(submitGen2Destination(ESCROW_ID, 'BUYER', 'buyer-1', PAYOUT, sig)).rejects.toThrow(/refused/) // the seller's signature for the buyer
    expect(await submitGen2Destination(ESCROW_ID, 'SELLER', 'seller-1', PAYOUT, sig)).toEqual({ escrowId: ESCROW_ID, role: 'SELLER', address: PAYOUT, funded: { txid: FUNDED, vout: 1 }, authorized: true })
    expect(tables.destinations).toEqual([expect.objectContaining({ escrowId: ESCROW_ID, role: 'SELLER', fundingTxid: FUNDED, fundingVout: 1, address: PAYOUT, signature: sig })])
    await expect(submitGen2Destination(ESCROW_ID, 'SELLER', 'seller-1', PAYOUT, sig)).rejects.toThrow(/cannot be changed/)
    // A signature for another funded outpoint does not authorize this one.
    escrowRow.txLockVout = 0
    await expect(submitGen2Destination(ESCROW_ID, 'BUYER', 'buyer-1', PAYOUT, softSign(r.message.replace('role: SELLER', 'role: BUYER'), 'BUYER'))).rejects.toThrow(/refused/)
  })
})

describe("gen-2 public policy: what a participant's signer imports, with no account key", () => {
  it("is a conflict until all five keys are registered, refused to a third party, and has no account key", async () => {
    await expect(gen2PublicPolicyFor(ESCROW_ID, 'buyer-1')).rejects.toMatchObject({ statusCode: 409 })
    await registerAll()
    await expect(gen2PublicPolicyFor(ESCROW_ID, 'stranger')).rejects.toMatchObject({ statusCode: 403 })
    for (const [i, role] of ROLES.entries()) {
      const pub = await gen2PublicPolicyFor(ESCROW_ID, ROLE_IDS[role])
      expect(pub.escrowId).toBe(ESCROW_ID)
      expect(verifyGen2PublicPolicy(pub, 'regtest', { role: role as Gen2Role, xpub: FIVE[i] })).toEqual({ ok: true })
      for (const k of FIVE) expect(JSON.stringify(pub)).not.toContain(k)
      expect(pub.policyVersion).toBe('ayfkaxte')
    }
  })

  it("is refused off regtest", async () => {
    await registerAll()
    mockConfig.multisig.network = 'testnet'
    await expect(gen2PublicPolicyFor(ESCROW_ID, 'buyer-1')).rejects.toThrow(/do not run on/)
  })

  it("a party confirms with the public descriptor's checksum, recorded as the same policy", async () => {
    await registerAll()
    tables.possessions.push({ escrowId: ESCROW_ID, role: 'BUYER' })
    const { publicDescriptorChecksum } = await gen2PublicPolicyFor(ESCROW_ID, 'buyer-1')
    expect(publicDescriptorChecksum).not.toBe('ayfkaxte')
    await expect(confirmGen2Descriptor(ESCROW_ID, 'BUYER', 'buyer-1', undefined, 'qqqqqqqq')).rejects.toThrow(/does not match/)
    await expect(confirmGen2Descriptor(ESCROW_ID, 'BUYER', 'buyer-1', undefined, 'ayfkaxte')).rejects.toThrow(/does not match/) // not the account-key one
    await confirmGen2Descriptor(ESCROW_ID, 'BUYER', 'buyer-1', undefined, publicDescriptorChecksum)
    expect(tables.confirmations).toEqual([expect.objectContaining({ escrowId: ESCROW_ID, role: 'BUYER', descriptorChecksum: 'ayfkaxte' })])
  })
})

describe("gen-2 policy version 2: each role registers two leaf keys with registration proofs, no account xpub", () => {
  const leafKey = (role: string, slot: 0 | 2) => SOFT[ROLES.indexOf(role)].deriveChild(slot).deriveChild(0)
  const xonly = (role: string, slot: 0 | 2) => Buffer.from(leafKey(role, slot).publicKey!.subarray(1)).toString('hex')
  /** Signs a key registration request on its one-key leaf with the holder's own slot key. */
  const signKeyProof = (c: { network: 'regtest'; escrowId: string; role: Gen2Role; slot: 0 | 2; key: string; challenge: string }, signer = c.role as string, signerSlot = c.slot) => {
    const r = gen2KeyProofRequest(c)
    const sighash = r.toSign.hashForWitnessV1(0, [Buffer.from(r.outputScript, 'hex')], [1n], bitcoin.Transaction.SIGHASH_DEFAULT, gen2TapleafHash(Buffer.from(r.leaf, 'hex')))
    return Buffer.from(ecc.signSchnorr(sighash, leafKey(signer, signerSlot).privateKey!)).toString('hex')
  }
  /** Registers `key` (by default the role's own slot key), proved by the holder of that key (`owner`). */
  async function registerLeaf(role: string, slot: 0 | 2, owner: [string, 0 | 2] = [role, slot]) {
    const key = xonly(...owner)
    const c = await issueGen2LeafKeyChallenge(ESCROW_ID, role, ROLE_IDS[role], slot, key)
    return submitGen2LeafKey(ESCROW_ID, role, ROLE_IDS[role], slot, key, c.challenge, signKeyProof(c as any, ...owner))
  }
  async function registerAllLeaves() {
    let last: Awaited<ReturnType<typeof submitGen2LeafKey>> | undefined
    for (const role of ROLES) for (const slot of [0, 2] as const) last = await registerLeaf(role, slot)
    return last!
  }
  /** A possession or destination proof on the version-2 escrow's real leaf (the flow after the policy is unchanged). */
  function signOnPolicy(message: string, role: string, pub: { outputScript: string; leaves: { buyerSeller: string; buyerQuorum: string } }, note = 'Sails key possession proof - moves no funds') {
    const toSpend = new bitcoin.Transaction()
    toSpend.version = 0
    const tag = createHash('sha256').update('BIP0322-signed-message').digest()
    toSpend.addInput(Buffer.alloc(32), 0xffffffff, 0, bitcoin.script.compile([bitcoin.opcodes.OP_0, createHash('sha256').update(Buffer.concat([tag, tag, Buffer.from(message)])).digest()]))
    toSpend.addOutput(Buffer.from(pub.outputScript, 'hex'), 1n)
    const toSign = new bitcoin.Transaction()
    toSign.version = 2
    toSign.addInput(toSpend.getHash(), 0, 0xfffffffd)
    toSign.addOutput(bitcoin.script.compile([bitcoin.opcodes.OP_RETURN, Buffer.from(note)]), 0n)
    const leaf = Buffer.from(role.startsWith('ARBITER') ? pub.leaves.buyerQuorum : pub.leaves.buyerSeller, 'hex')
    const sighash = toSign.hashForWitnessV1(0, [Buffer.from(pub.outputScript, 'hex')], [1n], bitcoin.Transaction.SIGHASH_DEFAULT, gen2TapleafHash(leaf))
    return Buffer.from(ecc.signSchnorr(sighash, leafKey(role, 0).privateKey!)).toString('hex')
  }

  it.each(['buyer-1', 'seller-1'])("no key is registered, of either version, while %s also holds the ruling key; what is already registered stays", async (party) => {
    await registerLeaf('ARBITER_1', 0)
    users = users.filter((u) => u.id !== 'judge-1').map((u) => (u.id === party ? { id: party, publicKey: 'd'.repeat(64) } : u))
    await expect(registerLeaf('BUYER', 0)).rejects.toMatchObject({ statusCode: 409, code: 'ROLE_CONFLICT' })
    expect(tables.leafKeys).toHaveLength(1)
    tables.leafKeys = []
    await expect(registerGen2AccountKey(ESCROW_ID, 'BUYER', 'buyer-1', FIVE[0])).rejects.toMatchObject({ code: 'ROLE_CONFLICT' })
    expect(tables.keys).toHaveLength(0)
  })

  it("builds and records the version-2 policy only with the tenth proved key; no deposit address before", async () => {
    for (const role of ROLES) for (const slot of [0, 2] as const) {
      if (role === 'ARBITER_3' && slot === 2) break
      expect((await registerLeaf(role, slot)).policy).toBeNull()
    }
    expect(tables.publicPolicies).toHaveLength(0)
    await expect(gen2DepositOffer(ESCROW_ID, 'buyer-1', ADDRESS)).rejects.toThrow(/no Gen-2 policy yet/)
    const r = await registerLeaf('ARBITER_3', 2)
    expect(r.policy!.policyVersion).toMatch(/^pk2-[0-9a-z]{8}$/)
    expect(tables.policies).toHaveLength(0)
    const row = tables.publicPolicies[0]
    expect(row).toMatchObject({ address: r.policy!.address, outputScript: r.policy!.outputScript, policyVersion: r.policy!.policyVersion, descriptor: r.policy!.descriptor, internalXpub: r.policy!.internalXpub })
    expect(row.leafKeys).toHaveLength(10)
    expect(JSON.stringify(tables.leafKeys)).not.toMatch(/tpub|tprv/)
    const pub = await gen2PublicPolicyFor(ESCROW_ID, 'seller-1')
    expect(verifyGen2PublicPolicy(pub, 'regtest', { role: 'SELLER', xpub: SOFT[1].publicExtendedKey })).toEqual({ ok: true })
  })

  it("a proof is refused for another slot, a reused or unknown challenge, another key or another participant", async () => {
    const key = xonly('BUYER', 0)
    const c = await issueGen2LeafKeyChallenge(ESCROW_ID, 'BUYER', 'buyer-1', 0, key)
    expect(JSON.parse(kv.get(`gen2:leaf-key:${c.challenge}`)!)).toEqual({ escrowId: ESCROW_ID, role: 'BUYER', slot: 0, key, network: 'regtest' })
    const sig = signKeyProof(c as any)
    await expect(submitGen2LeafKey(ESCROW_ID, 'BUYER', 'buyer-1', 2, key, c.challenge, sig)).rejects.toThrow(/refused/)
    // The slot-2 proof above failed its signature first: the nonce is still there for the right slot.
    expect(await submitGen2LeafKey(ESCROW_ID, 'BUYER', 'buyer-1', 0, key, c.challenge, sig)).toMatchObject({ role: 'BUYER', slot: 0, policy: null })
    await expect(submitGen2LeafKey(ESCROW_ID, 'BUYER', 'buyer-1', 0, key, c.challenge, sig)).rejects.toThrow(/refused/)
    const c2 = await issueGen2LeafKeyChallenge(ESCROW_ID, 'SELLER', 'seller-1', 0, xonly('SELLER', 0))
    await expect(submitGen2LeafKey(ESCROW_ID, 'SELLER', 'seller-1', 0, xonly('SELLER', 0), c2.challenge, signKeyProof(c2 as any, 'BUYER', 0))).rejects.toThrow(/refused/)
    await expect(issueGen2LeafKeyChallenge(ESCROW_ID, 'SELLER', 'buyer-1', 0, xonly('SELLER', 0))).rejects.toThrow(/Not the SELLER/)
    await expect(issueGen2LeafKeyChallenge(ESCROW_ID, 'SELLER', 'seller-1', 1, xonly('SELLER', 0))).rejects.toThrow(/slot must be 0 or 2/)
    await expect(issueGen2LeafKeyChallenge(ESCROW_ID, 'SELLER', 'seller-1', 0, 'zz')).rejects.toThrow(/x-only/)
  })

  it("a key never serves twice (other slot, role or escrow), and one escrow never mixes the two registrations", async () => {
    await registerLeaf('BUYER', 0)
    await expect(registerLeaf('BUYER', 2, ['BUYER', 0])).rejects.toThrow(/already registered/)
    await expect(registerLeaf('SELLER', 2, ['BUYER', 0])).rejects.toThrow(/already registered/)
    await expect(registerGen2AccountKey(ESCROW_ID, 'SELLER', 'seller-1', SOFT[1].publicExtendedKey)).rejects.toThrow(/one version per escrow/)
    for (const k of Object.keys(tables)) tables[k] = []
    await registerGen2AccountKey(ESCROW_ID, 'SELLER', 'seller-1', SOFT[1].publicExtendedKey)
    await expect(issueGen2LeafKeyChallenge(ESCROW_ID, 'BUYER', 'buyer-1', 0, xonly('BUYER', 0))).rejects.toThrow(/one version per escrow/)
  })

  it("after the policy, possession, descriptor confirmation and the deposit offer run as before on the version-2 address", async () => {
    const { policy: pub } = await registerAllLeaves()
    for (const role of ROLES) {
      const c = await issueGen2PossessionChallenge(ESCROW_ID, role, ROLE_IDS[role])
      expect(c.message).toContain(`policy: ${pub!.policyVersion}`)
      expect(await submitGen2Possession(ESCROW_ID, role, ROLE_IDS[role], c.challenge, signOnPolicy(c.message, role, pub!))).toMatchObject({ verified: true })
    }
    await confirmGen2Descriptor(ESCROW_ID, 'BUYER', 'buyer-1', undefined, pub!.publicDescriptorChecksum)
    await confirmGen2Descriptor(ESCROW_ID, 'SELLER', 'seller-1', undefined, pub!.publicDescriptorChecksum)
    expect(await gen2DepositOffer(ESCROW_ID, 'buyer-1', pub!.address)).toEqual({ escrowId: ESCROW_ID, address: pub!.address, descriptorChecksum: pub!.publicDescriptorChecksum })
  })

  it("the node's possession and payout address requests, signed as the signer page signs them, pass the node's own checks", async () => {
    const { policy: pub } = await registerAllLeaves()
    registerBitcoinEscrowChain()
    /** What the signer page does with a proof request: one signature with the role's slot-0 key on the request's own leaf. */
    const signRequest = (b64: string, role: string) => {
      const psbt = bitcoin.Psbt.fromBase64(b64, { network: bitcoin.networks.regtest })
      const leafHash = gen2TapleafHash(psbt.data.inputs[0].tapLeafScript![0].script)
      const tx = bitcoin.Transaction.fromBuffer(psbt.data.getTransaction())
      const sighash = tx.hashForWitnessV1(0, [Buffer.from(pub!.outputScript, 'hex')], [1n], bitcoin.Transaction.SIGHASH_DEFAULT, leafHash)
      return Buffer.from(ecc.signSchnorr(sighash, leafKey(role, 0).privateKey!)).toString('hex')
    }
    for (const role of ROLES) {
      const c = await issueGen2PossessionChallenge(ESCROW_ID, role, ROLE_IDS[role])
      expect(checkEscrowSigningRequest(c.request)).toEqual({ ok: true })
      expect(c.request).toMatchObject({ escrowId: ESCROW_ID, operation: 'KEY_POSSESSION', payloadVersion: 1, roundId: c.challenge, payload: { role, challenge: c.challenge, message: c.message } })
      expect(c.request).not.toHaveProperty('returnTo')
      expect(JSON.stringify(c.request)).not.toMatch(/[tx]prv|privateKey/)
      if (role === 'BUYER') await expect(submitGen2Possession(ESCROW_ID, role, ROLE_IDS[role], c.challenge, signRequest(c.request.payload.psbt, 'SELLER'))).rejects.toThrow(/refused/)
      else expect(await submitGen2Possession(ESCROW_ID, role, ROLE_IDS[role], c.challenge, signRequest(c.request.payload.psbt, role))).toMatchObject({ verified: true })
    }
    const payout = 'bcrt1q6rz28mcfaxtmd6v789l9rrlrusdprr9pz3cppk'
    Object.assign(escrowRow, { status: 'FUNDS_LOCKED', txLockId: 'ab'.repeat(32), txLockVout: 1 })
    const d = await gen2DestinationRequestFor(ESCROW_ID, 'SELLER', 'seller-1', payout)
    expect(checkEscrowSigningRequest(d.request)).toEqual({ ok: true })
    expect(d.request).toMatchObject({ operation: 'PAYOUT_DESTINATION', roundId: `${'ab'.repeat(32)}:1`, payload: { role: 'SELLER', address: payout, funded: { txid: 'ab'.repeat(32), vout: 1 }, message: d.message } })
    expect(d.request).not.toHaveProperty('returnTo')
    await expect(submitGen2Destination(ESCROW_ID, 'SELLER', 'seller-1', payout, signRequest(d.request.payload.psbt, 'BUYER'))).rejects.toThrow(/refused/)
    expect(await submitGen2Destination(ESCROW_ID, 'SELLER', 'seller-1', payout, signRequest(d.request.payload.psbt, 'SELLER'))).toMatchObject({ authorized: true })
  })

  it("a signed proof PSBT counts only for the challenge and context the node issued: another round, escrow, network, role or operation is refused", async () => {
    const { policy: pub } = await registerAllLeaves()
    const OTHER = '0b5f2c1e-7d3a-4c9b-8e21-5a6f0d4c3b2a'
    const payout = 'bcrt1q6rz28mcfaxtmd6v789l9rrlrusdprr9pz3cppk'
    Object.assign(escrowRow, { status: 'FUNDS_LOCKED', txLockId: 'ab'.repeat(32), txLockVout: 1 })
    /** A signer's signed proof PSBT carrying `sig` (the node reads it through the same parser as its route). */
    const asPsbt = (b64: string, sig: string) => {
      const psbt = bitcoin.Psbt.fromBase64(b64, { network: bitcoin.networks.regtest })
      psbt.updateInput(0, { tapScriptSig: [{ pubkey: Buffer.alloc(32, 7), leafHash: Buffer.alloc(32, 8), signature: Buffer.from(sig, 'hex') }] })
      return gen2ProofSignature(psbt.toBase64())
    }
    // Key possession (SELLER).
    const c = await issueGen2PossessionChallenge(ESCROW_ID, 'SELLER', 'seller-1')
    const otherRound = await issueGen2PossessionChallenge(ESCROW_ID, 'SELLER', 'seller-1')
    const dest = await gen2DestinationRequestFor(ESCROW_ID, 'SELLER', 'seller-1', payout)
    const possessionWrong: [string, string][] = [
      ['round', signOnPolicy(otherRound.message, 'SELLER', pub!)],
      ['escrow', signOnPolicy(c.message.replace(`escrow: ${ESCROW_ID}`, `escrow: ${OTHER}`), 'SELLER', pub!)],
      ['network', signOnPolicy(c.message.replace('network: regtest', 'network: signet'), 'SELLER', pub!)],
      ['role', signOnPolicy(c.message, 'BUYER', pub!)],
      ['operation', signOnPolicy(dest.message, 'SELLER', pub!, dest.opReturnNote)],
    ]
    for (const [, sig] of possessionWrong) await expect(submitGen2Possession(ESCROW_ID, 'SELLER', 'seller-1', c.challenge, asPsbt(c.request.payload.psbt, sig))).rejects.toThrow(/refused/)
    expect(await submitGen2Possession(ESCROW_ID, 'SELLER', 'seller-1', c.challenge, asPsbt(c.request.payload.psbt, signOnPolicy(c.message, 'SELLER', pub!)))).toMatchObject({ verified: true })
    // Payout address (SELLER).
    const other = 'bcrt1qw508d6qejxtdg4y5r3zarvary0c5xw7kygt080'
    const p2 = await issueGen2PossessionChallenge(ESCROW_ID, 'SELLER', 'seller-1')
    const destinationWrong: [string, string][] = [
      ['address', signOnPolicy(dest.message.replace(`address: ${payout}`, `address: ${other}`), 'SELLER', pub!, `Sails payout to ${other}`)],
      ['round', signOnPolicy(dest.message.replace(`funded: ${'ab'.repeat(32)}:1`, `funded: ${'ab'.repeat(32)}:0`), 'SELLER', pub!, dest.opReturnNote)],
      ['escrow', signOnPolicy(dest.message.replace(`escrow: ${ESCROW_ID}`, `escrow: ${OTHER}`), 'SELLER', pub!, dest.opReturnNote)],
      ['network', signOnPolicy(dest.message.replace('network: regtest', 'network: signet'), 'SELLER', pub!, dest.opReturnNote)],
      ['role', signOnPolicy(dest.message, 'BUYER', pub!, dest.opReturnNote)],
      ['operation', signOnPolicy(p2.message, 'SELLER', pub!)],
    ]
    for (const [, sig] of destinationWrong) await expect(submitGen2Destination(ESCROW_ID, 'SELLER', 'seller-1', payout, asPsbt(dest.request.payload.psbt, sig))).rejects.toThrow(/refused/)
    expect(await submitGen2Destination(ESCROW_ID, 'SELLER', 'seller-1', payout, asPsbt(dest.request.payload.psbt, signOnPolicy(dest.message, 'SELLER', pub!, dest.opReturnNote)))).toMatchObject({ authorized: true })
  })

  it("with real signers: each node request reaches the signer, and an answer counts only for its own operation, network, escrow and round", async () => {
    const store = (): Gen2RegistryStore => { const m = new Map<string, any>(); return { get: async (id) => m.get(id), update: async (id, f) => { const r = f(m.get(id)); m.set(id, r); return r }, list: async () => [...m.values()] } }
    const signers = Object.fromEntries(ROLES.map((role, i) => [role, new Gen2Signer(new Uint8Array(32).fill(i + 11), store(), { maxFeeRateSatPerVb: 10 })]))
    registerBitcoinEscrowChain()
    // The keys come from the signers themselves, through the node's key round.
    let built: Awaited<ReturnType<typeof submitGen2LeafKeyRound>> | undefined
    for (const role of ROLES) {
      const round = await issueGen2LeafKeyRound(ESCROW_ID, role, ROLE_IDS[role])
      await signers[role].reviewKeyRound(round.request)
      const a = (await signers[role].signKeyRound(round.request)).payload!
      built = await submitGen2LeafKeyRound(ESCROW_ID, role, ROLE_IDS[role], round.challenges, a.keys, a.signatures)
    }
    expect(built!.policyBuilt).toBe(true)
    /** What the Market does with an answer: check it against its own request, then send the signed proof's one signature. */
    const signatureOf = (response: EscrowSigningResponse) => Buffer.from(bitcoin.Psbt.fromBase64((response.payload as { psbt: string }).psbt).data.inputs[0].tapScriptSig![0].signature).toString('hex')
    const swapped = (r: EscrowSigningRequest, change: Partial<EscrowSigningRequest>) => ({ ...r, ...change }) as EscrowSigningRequest
    const OTHER_ESCROW = '0b5f2c1e-7d3a-4c9b-8e21-5a6f0d4c3b2a'

    // Key possession, every role.
    for (const role of ROLES) {
      const a = await issueGen2PossessionChallenge(ESCROW_ID, role, ROLE_IDS[role])
      const b = await issueGen2PossessionChallenge(ESCROW_ID, role, ROLE_IDS[role])
      expect(await signers[role].reviewProof(a.request)).toMatchObject({ escrowId: ESCROW_ID, role, operation: 'KEY_POSSESSION' })
      const answer = await signers[role].signProof(a.request)
      expect(verifyEscrowSigningResponse(a.request, answer)).toEqual({ ok: true })
      for (const other of [b.request, swapped(a.request, { escrowId: OTHER_ESCROW }), swapped(a.request, { network: 'signet' }), swapped(a.request, { roundId: b.challenge }), swapped(a.request, { operation: 'PAYOUT_DESTINATION' })]) {
        expect(verifyEscrowSigningResponse(other, answer).ok).toBe(false)
      }
      await expect(signers[role].reviewProof(swapped(a.request, { network: 'signet' }) as any)).rejects.toThrow()
      // The node: the answer to round a never counts for round b, and counts once for round a.
      await expect(submitGen2Possession(ESCROW_ID, role, ROLE_IDS[role], b.challenge, signatureOf(answer))).rejects.toThrow(/refused/)
      expect(await submitGen2Possession(ESCROW_ID, role, ROLE_IDS[role], a.challenge, signatureOf(answer))).toMatchObject({ verified: true })
      if (role === 'SELLER') {
        Object.assign(escrowRow, { status: 'FUNDS_LOCKED', txLockId: 'ab'.repeat(32), txLockVout: 1 })
        // Another operation: a possession answer never authorizes a payout address.
        await expect(submitGen2Destination(ESCROW_ID, 'SELLER', 'seller-1', 'bcrt1q6rz28mcfaxtmd6v789l9rrlrusdprr9pz3cppk', signatureOf(answer))).rejects.toThrow(/refused/)
        Object.assign(escrowRow, { status: 'CREATED', txLockId: undefined, txLockVout: undefined })
      }
    }

    // Payout address, both parties.
    Object.assign(escrowRow, { status: 'FUNDS_LOCKED', txLockId: 'ab'.repeat(32), txLockVout: 1 })
    const payout = { BUYER: 'bcrt1qw508d6qejxtdg4y5r3zarvary0c5xw7kygt080', SELLER: 'bcrt1q6rz28mcfaxtmd6v789l9rrlrusdprr9pz3cppk' } as const
    for (const role of ['BUYER', 'SELLER'] as const) {
      const d = await gen2DestinationRequestFor(ESCROW_ID, role, ROLE_IDS[role], payout[role])
      expect(await signers[role].reviewProof(d.request)).toMatchObject({ operation: 'PAYOUT_DESTINATION', address: payout[role], funded: { txid: 'ab'.repeat(32), vout: 1 } })
      const answer = await signers[role].signProof(d.request)
      expect(verifyEscrowSigningResponse(d.request, answer)).toEqual({ ok: true })
      for (const other of [swapped(d.request, { escrowId: OTHER_ESCROW }), swapped(d.request, { network: 'signet' }), swapped(d.request, { roundId: `${'ab'.repeat(32)}:0` }), swapped(d.request, { operation: 'KEY_POSSESSION' })]) {
        expect(verifyEscrowSigningResponse(other, answer).ok).toBe(false)
      }
      // The node: the answer authorizes this address only (another address is another round of the same proof).
      const other = role === 'BUYER' ? payout.SELLER : payout.BUYER
      await expect(submitGen2Destination(ESCROW_ID, role, ROLE_IDS[role], other, signatureOf(answer))).rejects.toThrow(/refused/)
      expect(await submitGen2Destination(ESCROW_ID, role, ROLE_IDS[role], payout[role], signatureOf(answer))).toMatchObject({ authorized: true })
    }
  })

  it("a recorded version-2 policy that no longer follows from its keys is refused, never repaired", async () => {
    await registerAllLeaves()
    tables.publicPolicies[0].leafKeys = [...tables.publicPolicies[0].leafKeys].reverse()
    await expect(issueGen2PossessionChallenge(ESCROW_ID, 'BUYER', 'buyer-1')).rejects.toThrow(/does not match its policy/)
  })

  // Key registration round: the Market never sends a key; the role's signer answers with its own two keys.
  type Round = Awaited<ReturnType<typeof issueGen2LeafKeyRound>>
  /** The answer a signer gives: its own slot keys, each proved for (by default) this round's own fields. */
  const answer = (r: Round, owner = r.role as string, over: { network?: 'regtest' | 'signet'; escrowId?: string; role?: Gen2Role; challenges?: [string, string] } = {}) => {
    const keys = [xonly(owner, 0), xonly(owner, 2)]
    const challenges = over.challenges ?? r.challenges
    const signatures = ([0, 2] as const).map((slot, i) => {
      const f = { network: over.network ?? 'regtest', escrowId: over.escrowId ?? ESCROW_ID, role: over.role ?? r.role, slot, key: keys[i], challenge: challenges[i] }
      return Buffer.from(ecc.signSchnorr(gen2KeyProofSighash(f), leafKey(owner, slot).privateKey!)).toString('hex')
    })
    return { keys, signatures }
  }
  const submit = (r: Round, a: { keys: string[]; signatures: string[] }, participant = ROLE_IDS[r.role], challenges: unknown = r.challenges) =>
    submitGen2LeafKeyRound(ESCROW_ID, r.role, participant, challenges, a.keys, a.signatures)

  it("a round carries the role and its two challenges, never a key, and expires; the answer registers both of the role's own keys", async () => {
    const r = await issueGen2LeafKeyRound(ESCROW_ID, 'SELLER', 'seller-1')
    expect(Object.keys(r.request.payload).sort()).toEqual(['challenges', 'role'])
    expect(JSON.stringify(r.request)).not.toContain(xonly('SELLER', 0))
    expect(r.request).not.toHaveProperty('returnTo')
    expect(r.request).toMatchObject({ chain: 'bitcoin', network: 'regtest', escrowId: ESCROW_ID, operation: 'KEY_POSSESSION', payloadVersion: 3, roundId: r.challenges[0] })
    registerBitcoinEscrowChain()
    expect(checkEscrowSigningRequest(r.request)).toEqual({ ok: true })
    expect(ttls.get(`gen2:leaf-key-round:${r.challenges[0]}`)).toEqual(['EX', 600])
    expect(r.expiresInSeconds).toBe(600)
    expect(await submit(r, answer(r))).toEqual({ escrowId: ESCROW_ID, role: 'SELLER', policyBuilt: false })
    expect(tables.leafKeys.map((k) => [k.role, k.slot, k.key, k.challenge])).toEqual([['SELLER', 0, xonly('SELLER', 0), r.challenges[0]], ['SELLER', 2, xonly('SELLER', 2), r.challenges[1]]])
    // The other four roles by round too: the tenth key builds the version-2 policy.
    let last
    for (const role of ROLES.filter((x) => x !== 'SELLER')) { const q = await issueGen2LeafKeyRound(ESCROW_ID, role, ROLE_IDS[role]); last = await submit(q, answer(q)) }
    expect(last).toMatchObject({ policyBuilt: true })
    expect(tables.publicPolicies).toHaveLength(1)
  })

  it("only the participant acting in the role opens or answers its round", async () => {
    await expect(issueGen2LeafKeyRound(ESCROW_ID, 'SELLER', 'buyer-1')).rejects.toThrow(/Not the SELLER/)
    await expect(issueGen2LeafKeyRound(ESCROW_ID, 'ARBITER_1', 'arb-2')).rejects.toThrow(/Not the ARBITER_1/)
    const r = await issueGen2LeafKeyRound(ESCROW_ID, 'SELLER', 'seller-1')
    await expect(submit(r, answer(r), 'buyer-1')).rejects.toThrow(/Not the SELLER/)
    expect(tables.leafKeys).toHaveLength(0)
    expect(await submit(r, answer(r))).toMatchObject({ role: 'SELLER' })
  })

  it("a round is used once, also by two answers at the same time; an expired or unknown round is refused", async () => {
    const r = await issueGen2LeafKeyRound(ESCROW_ID, 'BUYER', 'buyer-1')
    const a = answer(r)
    const both = await Promise.allSettled([submit(r, a), submit(r, a)])
    expect(both.filter((x) => x.status === 'fulfilled')).toHaveLength(1)
    expect((both.find((x) => x.status === 'rejected') as PromiseRejectedResult).reason.message).toMatch(/refused/)
    expect(tables.leafKeys).toHaveLength(2)
    await expect(submit(r, a)).rejects.toThrow(/refused/)
    const late = await issueGen2LeafKeyRound(ESCROW_ID, 'SELLER', 'seller-1')
    kv.delete(`gen2:leaf-key-round:${late.challenges[0]}`) // what Redis does when the 600 s expire
    await expect(submit(late, answer(late))).rejects.toThrow(/refused/)
    expect(tables.leafKeys).toHaveLength(2)
  })

  it("a proof for another network, escrow, role or round, or another key, is refused and the round stays open", async () => {
    const r = await issueGen2LeafKeyRound(ESCROW_ID, 'SELLER', 'seller-1')
    const other = await issueGen2LeafKeyRound(ESCROW_ID, 'BUYER', 'buyer-1')
    const single = await issueGen2LeafKeyChallenge(ESCROW_ID, 'SELLER', 'seller-1', 0, xonly('SELLER', 0))
    for (const bad of [
      answer(r, 'SELLER', { network: 'signet' }),
      answer(r, 'SELLER', { escrowId: 'ce8b6483-5a94-494f-8d48-fc5e951c12eb' }),
      answer(r, 'SELLER', { role: 'BUYER' }),
      answer(r, 'SELLER', { challenges: other.challenges }),
      answer(r, 'SELLER', { challenges: [r.challenges[1], r.challenges[0]] }),
      { ...answer(r), keys: [xonly('BUYER', 0), xonly('SELLER', 2)] },
    ]) await expect(submit(r, bad)).rejects.toThrow(/refused/)
    // Another round's challenges, or a single-key challenge, never stand for this round.
    await expect(submit(r, answer(r, 'SELLER', { challenges: other.challenges }), 'seller-1', other.challenges)).rejects.toThrow(/refused/)
    await expect(submit(r, answer(r, 'SELLER', { challenges: [single.challenge, r.challenges[1]] }), 'seller-1', [single.challenge, r.challenges[1]])).rejects.toThrow(/refused/)
    expect(tables.leafKeys).toHaveLength(0)
    expect(await submit(r, answer(r))).toMatchObject({ role: 'SELLER' })
  })

  it("deposit-tx: a party gets the recorded deposit's transaction as the explorer serves it; it states no confirmation", async () => {
    const { policy: pub } = await registerAllLeaves()
    const tx = new bitcoin.Transaction()
    tx.addInput(Buffer.alloc(32, 7), 0)
    tx.addOutput(Buffer.from('0014' + '11'.repeat(20), 'hex'), 1000n)
    tx.addOutput(Buffer.from(pub!.outputScript, 'hex'), 50_000n)
    await expect(gen2DepositTxFor(ESCROW_ID, 'buyer-1')).rejects.toThrow(/no recorded deposit/)
    Object.assign(escrowRow, { status: 'FUNDS_LOCKED', txLockId: tx.getId(), txLockVout: 1 })
    mockTxHex[tx.getId()] = tx.toHex()
    const d = await gen2DepositTxFor(ESCROW_ID, 'seller-1')
    expect(d).toEqual({ escrowId: ESCROW_ID, funded: { txid: tx.getId(), vout: 1 }, txHex: tx.toHex() })
    await expect(gen2DepositTxFor(ESCROW_ID, 'arb-1')).rejects.toThrow(/Only a party/)
    escrowRow.txLockVout = 0
    await expect(gen2DepositTxFor(ESCROW_ID, 'buyer-1')).rejects.toThrow(/not the recorded deposit/)
  })

  it("set-up requests from the node: a party gets the policy confirmation and deposit record requests, with no key and no return address", async () => {
    const { policy: pub } = await registerAllLeaves()
    registerBitcoinEscrowChain()
    const c = await gen2PolicyConfirmationRequestFor(ESCROW_ID, 'seller-1')
    expect(c.role).toBe('SELLER')
    expect(checkEscrowSigningRequest(c.request)).toEqual({ ok: true })
    expect(c.request).toMatchObject({ network: 'regtest', escrowId: ESCROW_ID, operation: 'POLICY_CONFIRMATION', payloadVersion: 1, roundId: pub!.publicDescriptorChecksum })
    expect(c.request).not.toHaveProperty('returnTo')
    expect(Object.keys(c.request.payload).sort()).toEqual(['policy', 'role'])
    expect(JSON.stringify(c.request)).not.toMatch(/[tx]prv|privateKey|challenge/)
    expect(Date.parse(c.request.expiresAt) - Date.now()).toBeGreaterThan(590_000)
    // The signer's answer is the public checksum, which the existing confirmation accepts.
    tables.possessions.push({ escrowId: ESCROW_ID, role: 'SELLER' }) // the existing order: possession, then confirmation
    expect(await confirmGen2Descriptor(ESCROW_ID, 'SELLER', 'seller-1', undefined, c.request.payload.policy.publicDescriptorChecksum)).toBeTruthy()
    await expect(gen2PolicyConfirmationRequestFor(ESCROW_ID, 'arb-1')).rejects.toThrow(/Only a party/)
    await expect(gen2DepositRecordRequestFor(ESCROW_ID, 'buyer-1')).rejects.toThrow(/no recorded deposit/)
    const tx = new bitcoin.Transaction()
    tx.addInput(Buffer.alloc(32, 8), 0)
    tx.addOutput(Buffer.from(pub!.outputScript, 'hex'), 40_000n)
    Object.assign(escrowRow, { status: 'FUNDS_LOCKED', txLockId: tx.getId(), txLockVout: 0 })
    mockTxHex[tx.getId()] = tx.toHex()
    const d = await gen2DepositRecordRequestFor(ESCROW_ID, 'buyer-1')
    expect(d.role).toBe('BUYER')
    expect(checkEscrowSigningRequest(d.request)).toEqual({ ok: true })
    expect(d.request).toMatchObject({ operation: 'DEPOSIT_RECORD', roundId: `${tx.getId()}:0` })
    expect(d.request).not.toHaveProperty('returnTo')
    expect(d.request.payload.txHex).toBe(tx.toHex())
    expect(Object.keys(d.request.payload).sort()).toEqual(['policy', 'role', 'txHex'])
    await expect(gen2DepositRecordRequestFor(ESCROW_ID, 'arb-2')).rejects.toThrow(/Only a party/)
    escrowRow.txLockVout = 1
    await expect(gen2DepositRecordRequestFor(ESCROW_ID, 'buyer-1')).rejects.toThrow(/not the recorded deposit/)
  })

  it("the answers that carry the policy say whether the trade is cancelled, and are otherwise the same; a late deposit is still confirmed and recorded", async () => {
    const { policy: pub } = await registerAllLeaves()
    registerBitcoinEscrowChain()
    const read = async () => {
      const policy = await gen2PublicPolicyFor(ESCROW_ID, 'seller-1'), confirmation = await gen2PolicyConfirmationRequestFor(ESCROW_ID, 'seller-1')
      const possession = await issueGen2PossessionChallenge(ESCROW_ID, 'SELLER', 'seller-1')
      expect(verifyGen2PublicPolicy(policy, 'regtest')).toEqual({ ok: true })
      expect(checkEscrowSigningRequest(confirmation.request)).toEqual({ ok: true })
      expect(checkEscrowSigningRequest(possession.request)).toEqual({ ok: true })
      expect(JSON.stringify([confirmation.request, possession.request])).not.toContain('tradeCancelled') // the signer's own format does not change
      return { said: [policy, confirmation, possession].map((r) => r.tradeCancelled), policy: { ...policy, tradeCancelled: null }, payload: confirmation.request.payload }
    }
    escrowRow!.trade.status = 'ACTIVE'
    const active = await read()
    expect(active.said).toEqual([false, false, false])

    escrowRow!.trade.status = 'CANCELLED' // no deposit recorded
    expect(await read()).toEqual({ ...active, said: [true, true, true] })
    tables.possessions.push({ escrowId: ESCROW_ID, role: 'SELLER' })
    expect(await confirmGen2Descriptor(ESCROW_ID, 'SELLER', 'seller-1', undefined, pub!.publicDescriptorChecksum)).toBeTruthy()

    const tx = new bitcoin.Transaction()
    tx.addInput(Buffer.alloc(32, 9), 0)
    tx.addOutput(Buffer.from(pub!.outputScript, 'hex'), 100_000n)
    Object.assign(escrowRow!, { status: 'FUNDS_LOCKED', txLockId: tx.getId(), txLockVout: 0 }) // deposit recorded after the cancel
    mockTxHex[tx.getId()] = tx.toHex()
    expect(await read()).toEqual({ ...active, said: [true, true, true] })
    expect((await gen2DepositRecordRequestFor(ESCROW_ID, 'seller-1')).request.payload.txHex).toBe(tx.toHex())
  })

  it("set-up requests exist only for escrows built from leaf keys", async () => {
    await registerSoft()
    await expect(gen2PolicyConfirmationRequestFor(ESCROW_ID, 'buyer-1')).rejects.toThrow(/registered account keys/)
  })
})

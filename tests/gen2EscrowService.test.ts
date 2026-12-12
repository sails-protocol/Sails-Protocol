// Gen-2 Taproot escrow service with an in-memory store that mimics the tables' unique keys. Vector: a hardware simulator
// registered this policy and signed the buyer's possession proof (Bitcoin Core 32.1 gave the same address/checksum).
import { Prisma } from '@prisma/client'

const ESCROW_ID = 'bd8b6483-5a94-494f-8d48-fc5e951c12ea'
const FIVE = [
  'tpubDE1nChiZPpv5nFyAfJrQ81Hf98A8P4AvG4JDiJeWgtuwRchEQ9MZQ8yEhCxAVSyET56NqrdfFpMD1PfATccffxJXPqnhqj5oi8udne296H1',
  'tpubDF3e1f7CuDY6DSgFWWWVrsobRR6sEavEAe5uxZAJwNb1Aqfakvq9nGENTvFKn1PyLCGuypt7FhBxKZ5ftXxFUiFQF4oS2Yucvw3NXPGQDH9',
  'tpubDDvEMFzrnV4SS8acCUbCNske7eKbqER2DXm6Vu1wme4zer8D1kyMeF3zC76KaDDUkRWrsDjg2nwkNMPbneb8FRd5TDdVLHgxRBaaQYHEuHd',
  'tpubDEpNs2qGFD7Xur9XNo6DhkcMCr31FQbjoxrk27j8hQEdnmMP61gpaJaBtWZYmj4UAitCyT43QHnGqeP3gpHZfx2PBWG99ei41VMjJHhz1CQ',
  'tpubDFUyVnrY5CGR7aRtQMrEmqwyZRSS2AtQHetEtZatT7M884KaF6yjDzcrb98iQHqPD7oKxu9KkNsJ7aPSnjkQAnZjKHDSBUDDC8JAmPw4uc7',
]
const ADDRESS = 'bcrt1p25x7ljygs76jf4cktln885gpxmnn0mhxhr6duln7ukervgz92xzq9lm7ul'
const CHALLENGE = '76cea5ee269c6bbdfb6e88b58a1b5d58a45b678649ff31ba81f3c6b76bed730b'
const SIG = 'f62aafa7736cde7ef43e075bb80970a7d77ec0baa0b79645833f2f8a65975ea3ac9cdc0d2f4fe91113a9826d9b9d5874c58e557f7e496ba886ab1ce555bbfff2'

let mockConfig: any
jest.mock('../src/config', () => ({ get config() { return mockConfig } }))

const kv = new Map<string, string>()
jest.mock('../src/common/redis', () => ({ redis: { set: async (k: string, v: string) => { kv.set(k, v); return 'OK' } } }))
jest.mock('../src/common/redis/atomic-consume', () => ({ atomicConsume: async (k: string) => { const v = kv.get(k) ?? null; kv.delete(k); return v } }))

type Row = Record<string, any>
const tables: Record<string, Row[]> = { keys: [], policies: [], possessions: [], confirmations: [] }
let escrowRow: Row
const unique = () => new Prisma.PrismaClientKnownRequestError('unique', { code: 'P2002', clientVersion: 'test' })
function table(name: string, uniques: string[][]) {
  return {
    create: async ({ data }: { data: Row }) => {
      if (uniques.some((u) => tables[name].some((r) => u.every((f) => r[f] === data[f])))) throw unique()
      tables[name].push({ ...data }); return data
    },
    findMany: async ({ where }: { where: Row }) => tables[name].filter((r) => Object.entries(where).every(([k, v]) => r[k] === v)),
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
  gen2EscrowPolicy: table('policies', [['escrowId'], ['address']]),
  gen2KeyPossession: table('possessions', [['escrowId', 'role'], ['challenge']]),
  gen2DescriptorConfirmation: table('confirmations', [['escrowId', 'role']]),
}
const lockCalls: string[] = []
mockDb.$queryRaw = async (strings: TemplateStringsArray, ...values: unknown[]) => { lockCalls.push(strings.join('?') + ' ' + values.join(',')); return [] }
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
  outpointsClaimedByOtherEscrows: async () => new Set(mockChain.claimed ?? []),
}))

import { assertGen2CreationOpen, gen2OperatorSetDigest } from '../src/modules/open-settlement/gen2-gate'
import {
  registerGen2AccountKey, issueGen2PossessionChallenge, submitGen2Possession, confirmGen2Descriptor, gen2DepositOffer, gen2LockFunds,
} from '../src/modules/open-settlement/gen2-escrow.service'

const ROLE_IDS: Record<string, string> = { BUYER: 'buyer-1', SELLER: 'seller-1', ARBITER_1: 'arb-1', ARBITER_2: 'arb-2', ARBITER_3: 'arb-3' }
const ROLES = ['BUYER', 'SELLER', 'ARBITER_1', 'ARBITER_2', 'ARBITER_3']

beforeEach(() => {
  mockConfig = { features: { gen2TaprootEscrow: true, fundingOpen: true }, multisig: { network: 'regtest' }, settlement: { trustedArbitrators: ['arb-1', 'arb-2', 'arb-3'] } }
  for (const k of Object.keys(tables)) tables[k] = []
  kv.clear()
  escrowRow = { id: ESCROW_ID, type: 'MULTISIG_TAPROOT', status: 'CREATED', commitmentPairId: 'pair-1', trade: { buyerId: 'buyer-1', sellerId: 'seller-1' } }
  const ids = ['arb-1', 'arb-2', 'arb-3'], keys = ['a'.repeat(64), 'b'.repeat(64), 'c'.repeat(64)]
  const digest = gen2OperatorSetDigest(ids, keys)
  operatorSets = [{ digest, operatorIds: ids, operatorPublicKeys: keys }]
  pairRow = { rail: 'MULTISIG_TAPROOT', policy: { policyVersion: `sails-arbitration-gen2-quorum-v1/${digest}` } }
})

async function registerAll() {
  for (const [i, role] of ROLES.entries()) await registerGen2AccountKey(ESCROW_ID, role, ROLE_IDS[role], FIVE[i])
}

describe("gen-2 creation gate", () => {
  it("opens only with the flag on regtest", () => {
    expect(() => assertGen2CreationOpen()).not.toThrow()
    mockConfig.features.gen2TaprootEscrow = undefined
    expect(() => assertGen2CreationOpen()).toThrow(/turned off/)
    mockConfig.features.gen2TaprootEscrow = true
    for (const n of ['testnet', 'mainnet']) {
      mockConfig.multisig.network = n
      expect(() => assertGen2CreationOpen()).toThrow(/regtest-only/)
    }
  })
})

describe("gen-2 key registration and policy", () => {
  it("builds and records the policy, @5 computed, when the fifth key arrives; the address is the device-verified one", async () => {
    await registerAll()
    expect(tables.policies).toHaveLength(1)
    expect(tables.policies[0]).toMatchObject({ escrowId: ESCROW_ID, network: 'regtest', descriptorChecksum: 'ayfkaxte', address: ADDRESS })
    expect(tables.policies[0].keys).toHaveLength(6)
  })

  it("locks the escrow row before each registration, so concurrent last keys cannot both miss the policy", async () => {
    lockCalls.length = 0
    await registerGen2AccountKey(ESCROW_ID, 'BUYER', 'buyer-1', FIVE[0])
    expect(lockCalls).toEqual([`SELECT "id" FROM "escrows" WHERE "id" = ? FOR UPDATE ${ESCROW_ID}`])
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
    await expect(issueGen2PossessionChallenge(ESCROW_ID, 'ARBITER_1', 'arb-1')).rejects.toThrow(/role must be one of BUYER, SELLER/)
  })

  it("accepts the device's proof once, consuming the challenge; refuses a forged, reused or foreign-role challenge", async () => {
    await registerAll()
    kv.set(`gen2:possession:${CHALLENGE}`, JSON.stringify({ escrowId: ESCROW_ID, role: 'SELLER', network: 'regtest' }))
    await expect(submitGen2Possession(ESCROW_ID, 'BUYER', 'buyer-1', CHALLENGE, SIG)).rejects.toThrow(/refused/)
    kv.set(`gen2:possession:${CHALLENGE}`, JSON.stringify({ escrowId: ESCROW_ID, role: 'BUYER', network: 'regtest' }))
    await expect(submitGen2Possession(ESCROW_ID, 'BUYER', 'buyer-1', CHALLENGE, SIG.replace(/^f6/, '00'))).rejects.toThrow(/refused/)
    expect(kv.has(`gen2:possession:${CHALLENGE}`)).toBe(true) // a bad signature never burns the challenge
    expect(await submitGen2Possession(ESCROW_ID, 'BUYER', 'buyer-1', CHALLENGE, SIG)).toEqual({ escrowId: ESCROW_ID, role: 'BUYER', verified: true })
    await expect(submitGen2Possession(ESCROW_ID, 'BUYER', 'buyer-1', CHALLENGE, SIG)).rejects.toThrow(/refused/)
  })

  it("confirms the descriptor only after possession and with the policy's checksum; offers the deposit only when both parties did and the client's address matches", async () => {
    await registerAll()
    await expect(confirmGen2Descriptor(ESCROW_ID, 'BUYER', 'buyer-1', 'ayfkaxte')).rejects.toThrow(/prove key possession/)
    tables.possessions.push({ escrowId: ESCROW_ID, role: 'BUYER' }, { escrowId: ESCROW_ID, role: 'SELLER' })
    await expect(confirmGen2Descriptor(ESCROW_ID, 'BUYER', 'buyer-1', 'qqqqqqqq')).rejects.toThrow(/does not match/)
    await confirmGen2Descriptor(ESCROW_ID, 'BUYER', 'buyer-1', 'ayfkaxte')
    await expect(gen2DepositOffer(ESCROW_ID, 'buyer-1', ADDRESS)).rejects.toThrow(/SELLER has not confirmed/)
    await confirmGen2Descriptor(ESCROW_ID, 'SELLER', 'seller-1', 'ayfkaxte')
    await expect(gen2DepositOffer(ESCROW_ID, 'arb-1', ADDRESS)).rejects.toThrow(/Not a party/)
    await expect(gen2DepositOffer(ESCROW_ID, 'seller-1', 'bcrt1qw508d6qejxtdg4y5r3zarvary0c5xw7kygt080')).rejects.toThrow(/Do not send funds/)
    expect(await gen2DepositOffer(ESCROW_ID, 'seller-1', ADDRESS)).toEqual({ escrowId: ESCROW_ID, address: ADDRESS, descriptorChecksum: 'ayfkaxte' })
    mockConfig.features.fundingOpen = false
    await expect(gen2DepositOffer(ESCROW_ID, 'seller-1', ADDRESS)).rejects.toThrow(/deposit address/)
  })

  it("refuses when the recorded output no longer matches the policy, or the node's network changed", async () => {
    await registerAll()
    tables.policies[0].outputScript = '51200000'
    await expect(issueGen2PossessionChallenge(ESCROW_ID, 'BUYER', 'buyer-1')).rejects.toThrow(/does not match its policy/)
    tables.policies[0].outputScript = undefined
    mockConfig.multisig.network = 'testnet'
    await expect(issueGen2PossessionChallenge(ESCROW_ID, 'BUYER', 'buyer-1')).rejects.toThrow(/built for regtest/)
  })
})

describe("gen-2 deposit binds one exact outpoint (D1)", () => {
  const T = (c: string) => c.repeat(64)
  const SCRIPT = Buffer.from(require('bitcoinjs-lib').address.toOutputScript(ADDRESS, require('bitcoinjs-lib').networks.regtest)).toString('hex')
  const ESCROW = { id: ESCROW_ID, tradeId: 'trade-1', lockedAmount: '0.001', snapshotProtocolFeeRate: '0' }
  const utxo = (txid: string, value = 100000, confirmed = true) => ({ txid, vout: 1, value, status: { confirmed, block_height: 100 } })
  async function ready(registered = false) {
    if (!registered) await registerAll()
    for (const role of ['BUYER', 'SELLER']) tables.possessions.push({ escrowId: ESCROW_ID, role }), tables.confirmations.push({ escrowId: ESCROW_ID, role, descriptorChecksum: 'ayfkaxte' })
  }
  beforeEach(() => {
    mockConfig.multisig.requiredConfirmations = 2
    mockChain = { utxos: [utxo(T('a'))], outputs: { [`${T('a')}:1`]: { scriptpubkey: SCRIPT, value: 100000 } }, height: 100, tip: 101 }
  })

  it("binds the single exact, confirmed outpoint after checking its script and value", async () => {
    await ready()
    expect(await gen2LockFunds(ESCROW)).toEqual({ txId: T('a'), vout: 1, address: ADDRESS, fundedAmount: 100000, confirmedAtHeight: 100, tipHeightAtObservation: 101 })
  })

  it("refuses before the parties' proofs, a positive fee, ambiguity, another value, a foreign script and shallow depth", async () => {
    await registerAll()
    await expect(gen2LockFunds(ESCROW)).rejects.toThrow(/has not proved key possession/)
    await ready(true)
    await expect(gen2LockFunds({ ...ESCROW, snapshotProtocolFeeRate: '0.01' })).rejects.toThrow(/zero fee/)
    mockChain.utxos = [utxo(T('a')), utxo(T('b'))]
    await expect(gen2LockFunds(ESCROW)).rejects.toMatchObject({ code: 'FUNDING_AMBIGUOUS' })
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

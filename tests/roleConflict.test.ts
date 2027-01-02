// A trade's parties, the holder of its ruling key and its operators are different participants (role-conflict.ts), and the
// read-only list of open escrows that need attention (role-check.ts). The refusal at each entry point is proved in that
// entry point's own suite: commitmentPairRoutes, escrowCreateCommitmentPair, gen2EscrowService and escrowProviderWiring.
type Row = Record<string, any>
let users: Row[], pairs: Record<string, Row>, sets: Row[], escrows: Row[]
// As PostgreSQL compares: letter case counts unless the query says otherwise.
const mockHolds = (u: Row, k: any) => u.publicKey === (k?.equals ?? k) || (k?.mode === 'insensitive' && u.publicKey.toLowerCase() === k.equals.toLowerCase())
const mockDb: any = {
  user: {
    findMany: async ({ where }: Row) => users.filter((u) => (where.OR ?? [where]).some((w: Row) => w.id?.in.includes(u.id) || mockHolds(u, w.publicKey))),
    findFirst: async ({ where }: Row) => users.find((u) => mockHolds(u, where.publicKey)) ?? null,
    findUnique: async ({ where }: Row) => users.find((u) => u.publicKey === where.publicKey) ?? null,
  },
  commitmentPair: { findUnique: async ({ where }: Row) => pairs[where.id] ?? null },
  gen2OperatorSet: { findUnique: async ({ where }: Row) => sets.find((s) => s.digest === where.digest) ?? null },
  escrow: { findMany: jest.fn(async ({ where }: Row) => escrows.filter((e) => !where.status.notIn.includes(e.status))) },
}
jest.mock('../src/common/database', () => ({ get prisma() { return mockDb } }))
let mockRuling: string | undefined
jest.mock('../src/config', () => ({ get config() { return { settlement: { trustedArbitrators: ['op-1', 'op-2', 'op-3'], arbiterRulingPublicKey: mockRuling } } } }))

import * as fs from 'fs'
import * as path from 'path'
import * as ts from 'typescript'
import { currentGen2OperatorSet, gen2OperatorSetDigest } from '../src/modules/open-settlement/gen2-gate'
import { assertNoRoleConflict, assertPairRolesClear, roleConflictsOf } from '../src/modules/open-settlement/role-conflict'
import { findEscrowsWithRoleFindings } from '../src/modules/open-settlement/role-check'

const key = (c: string) => c.repeat(64)
const REF = key('d') // a letter: its upper-case form is another string
const OPS = { operatorIds: ['op-1', 'op-2', 'op-3'], operatorPublicKeys: [key('1'), key('2'), key('3')] }
const TRADE = { buyerId: 'buyer', sellerId: 'seller' }
const partyIds = ['buyer', 'seller']
const setOf = (ids: string[], keys: string[]) => ({ digest: gen2OperatorSetDigest(ids, keys), operatorIds: ids, operatorPublicKeys: keys })
const gen2Pair = (over: Row = {}, set = setOf(OPS.operatorIds, OPS.operatorPublicKeys)) => {
  sets.push(set)
  return { rail: 'MULTISIG_TAPROOT', policy: { policyVersion: `sails-arbitration-gen2-quorum-v1/${set.digest}` }, trade: { commitmentVersion: 3 }, arbitration: { arbiterRef: REF }, ...over }
}
const gen1Pair = (version?: number, arbiterRef = REF) => ({ rail: 'MULTISIG', policy: {}, trade: version ? { commitmentVersion: version } : {}, arbitration: { arbiterRef } })
const setKey = (id: string, publicKey: string) => { users.find((u) => u.id === id)!.publicKey = publicKey }

beforeEach(() => {
  users = [
    { id: 'buyer', publicKey: key('b') }, { id: 'seller', publicKey: key('c') }, { id: 'judge', publicKey: REF },
    { id: 'op-1', publicKey: key('1') }, { id: 'op-2', publicKey: key('2') }, { id: 'op-3', publicKey: key('3') },
  ]
  pairs = {}; sets = []; escrows = []; mockRuling = REF
})

describe("trade roles: different participants", () => {
  it("different people in every role: nothing found", async () => {
    expect(await roleConflictsOf({ partyIds, arbiterRef: REF, operators: OPS })).toEqual([])
    await expect(assertNoRoleConflict({ partyIds, arbiterRef: REF, operators: OPS })).resolves.toBeUndefined()
  })

  it.each(['buyer', 'seller'])("the %s and the ruling key", async (party) => {
    users = users.filter((u) => u.id !== 'judge')
    setKey(party, REF)
    expect(await roleConflictsOf({ partyIds, arbiterRef: REF, operators: OPS })).toEqual(['PARTY_DECIDES'])
    expect(await roleConflictsOf({ partyIds, arbiterRef: REF.toUpperCase() })).toEqual(['PARTY_DECIDES'])
  })

  it.each([['buyer', 0], ['seller', 1]])("the %s and an operator, by id", async (party, at) => {
    const operatorIds = [...OPS.operatorIds]; operatorIds[at as number] = party as string
    expect(await roleConflictsOf({ partyIds, arbiterRef: REF, operators: { ...OPS, operatorIds } })).toEqual(['PARTY_OPERATES'])
  })

  it.each([['buyer', 1], ['seller', 2]])("the %s and an operator, by key", async (party, at) => {
    const operatorPublicKeys = [...OPS.operatorPublicKeys]; operatorPublicKeys[at as number] = users.find((u) => u.id === party)!.publicKey
    expect(await roleConflictsOf({ partyIds, arbiterRef: REF, operators: { ...OPS, operatorPublicKeys } })).toEqual(['PARTY_OPERATES'])
  })

  it("the ruling key and an operator, by key and by id", async () => {
    expect(await roleConflictsOf({ partyIds, arbiterRef: REF, operators: { ...OPS, operatorPublicKeys: [REF, key('2'), key('3')] } })).toEqual(['DECIDER_OPERATES'])
    expect(await roleConflictsOf({ partyIds, arbiterRef: REF, operators: { ...OPS, operatorIds: ['op-1', 'judge', 'op-3'] } })).toEqual(['DECIDER_OPERATES'])
  })

  it("accounts keep a key as it was sent: upper and lower case are the same key in every comparison", async () => {
    setKey('buyer', REF.toUpperCase())
    expect(await roleConflictsOf({ partyIds, arbiterRef: REF })).toEqual(['PARTY_DECIDES'])
    expect(await roleConflictsOf({ partyIds, arbiterRef: REF, operators: { ...OPS, operatorIds: ['buyer', 'op-2', 'op-3'] } }))
      .toEqual(['PARTY_DECIDES', 'PARTY_OPERATES', 'DECIDER_OPERATES'])
    setKey('buyer', key('b'))
    expect(await roleConflictsOf({ partyIds, arbiterRef: REF, operators: { ...OPS, operatorPublicKeys: [key('B'), key('2'), key('3')] } })).toEqual(['PARTY_OPERATES'])
  })

  it("a ruling key no account holds: refused with operators (Gen-2), not without them", async () => {
    users = users.filter((u) => u.id !== 'judge')
    expect(await roleConflictsOf({ partyIds, arbiterRef: REF, operators: OPS })).toEqual(['DECIDER_WITHOUT_ACCOUNT'])
    expect(await roleConflictsOf({ partyIds, arbiterRef: REF })).toEqual([])
  })

  it("the account that decides is the one registered with the ruling key in lowercase, as the terms sign it", async () => {
    const asked = async () => [await roleConflictsOf({ partyIds, arbiterRef: REF, operators: OPS }), await roleConflictsOf({ partyIds, arbiterRef: REF, scriptArbiter: { id: 'judge', agreed: true } })]
    setKey('judge', REF.toUpperCase())
    expect(await asked()).toEqual([['DECIDER_WITHOUT_ACCOUNT'], ['SCRIPT_ARBITER_NOT_AGREED']])
    setKey('judge', REF)
    expect(await asked()).toEqual([[], []])
  })

  it("the refusal is 409 ROLE_CONFLICT and names no role", async () => {
    users = users.filter((u) => u.id !== 'judge')
    const e: any = await assertNoRoleConflict({ partyIds, arbiterRef: REF, operators: OPS }).catch((x) => x)
    expect(e).toMatchObject({ statusCode: 409, code: 'ROLE_CONFLICT' })
    expect(e.details).toBeUndefined()
    expect(e.message).not.toMatch(/buyer|seller|arbiter|operator|decid/i)
    expect(e.message).toContain('distinct identities') // what the node can tell: accounts and keys, never who is behind them
  })

  it("the configured operators never include the ruling key", async () => {
    expect((await currentGen2OperatorSet()).operatorIds).toEqual(OPS.operatorIds)
    mockRuling = key('2')
    await expect(currentGen2OperatorSet()).rejects.toMatchObject({ statusCode: 409, code: 'ROLE_CONFLICT' })
  })

  it("the three configured operators have three different identity keys", async () => {
    setKey('op-1', key('a'))
    await expect(currentGen2OperatorSet()).resolves.toMatchObject({ operatorIds: OPS.operatorIds })
    setKey('op-2', key('A'))
    await expect(currentGen2OperatorSet()).rejects.toThrow(/three different identity keys/)
  })
})

describe("the roles a signed pair fixes", () => {
  it("Gen-2 reads the operators recorded with the pair, not the configured ones; without a pair it is refused", async () => {
    pairs.p = gen2Pair()
    await expect(assertPairRolesClear('p', TRADE)).resolves.toBeUndefined()
    pairs.p = gen2Pair({}, setOf(['seller', 'op-2', 'op-3'], [key('4'), key('2'), key('3')]))
    await expect(assertPairRolesClear('p', TRADE)).rejects.toMatchObject({ code: 'ROLE_CONFLICT' })
    await expect(assertPairRolesClear(null, TRADE)).rejects.toThrow(/no Gen-2 commitment pair/)
  })

  it.each(partyIds)("MULTISIG: the script's arbiter is not the %s, with or without a pair", async (party) => {
    pairs.p = gen1Pair()
    await expect(assertPairRolesClear('p', TRADE, mockDb, 'judge')).resolves.toBeUndefined()
    await expect(assertPairRolesClear(null, TRADE, mockDb, 'judge')).resolves.toBeUndefined()
    await expect(assertPairRolesClear('p', TRADE, mockDb, party)).rejects.toMatchObject({ code: 'ROLE_CONFLICT' })
    await expect(assertPairRolesClear(null, TRADE, mockDb, party)).rejects.toMatchObject({ code: 'ROLE_CONFLICT' })
  })

  it("MULTISIG: the script's arbiter is the one the signed V2 terms name; V1 terms bind no arbiter by key", async () => {
    pairs.v2 = gen1Pair(2); pairs.v1 = gen1Pair()
    await expect(assertPairRolesClear('v2', TRADE, mockDb, 'judge')).resolves.toBeUndefined()
    await expect(assertPairRolesClear('v2', TRADE, mockDb, 'op-1')).rejects.toMatchObject({ code: 'ROLE_CONFLICT' })
    await expect(assertPairRolesClear('v1', TRADE, mockDb, 'op-1')).resolves.toBeUndefined()
  })
})

it("the refusal is asked only where a trade can still stop: terms, signatures, creation and keys, never on a deposit, a spend or recovery", () => {
  const src = path.join(__dirname, '..', 'src')
  const asked = (fs.readdirSync(src, { recursive: true }) as string[]).filter((f) => f.endsWith('.ts') && !f.endsWith('role-conflict.ts')).flatMap((f) => {
    const n = (fs.readFileSync(path.join(src, f), 'utf8').match(/assert(PairRolesClear|NoRoleConflict)\(/g) ?? []).length
    return n ? [`${f.split(path.sep).join('/')}: ${n}`] : []
  })
  expect(asked.sort()).toEqual(['modules/open-p2p/commitment-terms.ts: 2', 'modules/open-settlement/escrow.service.ts: 2', 'modules/open-settlement/gen2-escrow.service.ts: 1'])
})

describe("open escrows that need attention (read-only)", () => {
  const escrow = (id: string, over: Row = {}) => ({
    id, type: 'MULTISIG_TAPROOT', status: 'FUNDS_LOCKED', commitmentPairId: 'p', txReleaseId: null, trade: TRADE, participantKeys: [], disputes: [], gen2SpendBroadcast: null, ...over,
  })
  const findings = async () => Object.fromEntries((await findEscrowsWithRoleFindings()).map((r) => [r.escrowId, r.findings]))

  it("an escrow with nothing to report is not listed, and a closed one is not read", async () => {
    pairs.p = gen2Pair()
    escrows = [escrow('ok'), ...['COMPLETED', 'REFUNDED', 'SPLIT'].map((status) => escrow(status, { status, commitmentPairId: 'none' }))]
    expect(await findings()).toEqual({})
  })

  it("lists an escrow whose ruling key's account was not registered in lowercase", async () => {
    pairs.p = gen1Pair()
    escrows = [escrow('e', { type: 'MULTISIG', participantKeys: [{ participantId: 'judge' }] })]
    setKey('judge', REF.toUpperCase())
    expect(await findings()).toEqual({ e: ['DECIDER_WITHOUT_ACCOUNT'] })
    setKey('judge', REF)
    expect(await findings()).toEqual({})
  })

  it("lists an escrow with too few operators left to sign", async () => {
    pairs.p = gen2Pair({}, setOf(OPS.operatorIds, [key('a'), key('A'), key('a')]))
    pairs.two = gen2Pair({}, setOf(OPS.operatorIds, [key('a'), key('A'), key('3')]))
    escrows = [escrow('one', { commitmentPairId: 'p' }), escrow('two', { commitmentPairId: 'two' })]
    expect(await findings()).toEqual({ one: ['QUORUM_SHORT'] })
  })

  it("lists each finding, on every rail, and an escrow it cannot read is never silent", async () => {
    pairs.p = gen2Pair()
    pairs.short = gen2Pair({}, setOf(['buyer', 'seller', 'op-3'], [key('b'), key('c'), key('3')]))
    pairs.keyless = gen2Pair({ arbitration: { arbiterRef: key('8') } })
    pairs.unrecorded = { ...gen2Pair(), policy: { policyVersion: `sails-arbitration-gen2-quorum-v1/${key('0')}` } }
    pairs.old = gen1Pair(2)
    escrows = [
      escrow('one-operator-left', { commitmentPairId: 'short' }),
      escrow('no-account', { commitmentPairId: 'keyless' }),
      escrow('unreadable', { commitmentPairId: 'unrecorded' }),
      escrow('ruled', { status: 'DISPUTED', disputes: [{ arbiterId: 'judge', ruling: 'RELEASE' }] }),
      escrow('ruled-and-spent', { status: 'DISPUTED', disputes: [{ arbiterId: 'judge', ruling: 'RELEASE' }], gen2SpendBroadcast: { txid: 't' } }),
      escrow('gen1', { type: 'MULTISIG', commitmentPairId: 'old', participantKeys: [{ participantId: 'seller' }] }),
      escrow('gen1-no-address', { type: 'MULTISIG', status: 'CREATED', commitmentPairId: 'old' }),
      escrow('gen1-no-pair', { type: 'MULTISIG', commitmentPairId: null, participantKeys: [{ participantId: 'op-1' }] }),
      escrow('other-rail', { type: 'LIGHTNING_HODL', status: 'DISPUTED', commitmentPairId: null, disputes: [{ arbiterId: 'buyer', ruling: null }] }),
    ]
    expect(await findings()).toEqual({
      'one-operator-left': ['PARTY_OPERATES', 'QUORUM_SHORT'],
      'no-account': ['DECIDER_WITHOUT_ACCOUNT'],
      unreadable: ['UNREADABLE'],
      ruled: ['RULING_WITHOUT_SPEND'],
      gen1: ['PARTY_DECIDES', 'SCRIPT_ARBITER_NOT_AGREED'],
      'gen1-no-pair': ['DECIDER_WITHOUT_ACCOUNT'],
      'other-rail': ['PARTY_DECIDES'],
    })
  })
})

describe("the node start asks for that list", () => {
  const app = fs.readFileSync(path.join(__dirname, '../src/app.ts'), 'utf8')
  const file = ts.createSourceFile('app.ts', app, ts.ScriptTarget.Latest)
  const startServer = file.statements.find((n): n is ts.FunctionDeclaration => ts.isFunctionDeclaration(n) && n.name?.text === 'startServer')
  // A statement of startServer's own body, not awaited: no flag can skip it and the start never waits for it.
  const calls = startServer!.body!.statements.filter((n) => ts.isExpressionStatement(n) && ts.isCallExpression(n.expression) && n.getText(file).startsWith('findEscrowsWithRoleFindings()'))
  const run = async (find: () => Promise<unknown>) => {
    const error = jest.fn()
    await new Function('findEscrowsWithRoleFindings', 'app', `return ${ts.transpile(calls[0].getText(file))}`)(find, { log: { error } })
    return error.mock.calls.map(([entry]) => entry)
  }

  it("once, whatever the configuration", () => {
    expect(calls).toHaveLength(1)
  })

  it("logs what it finds, nothing when there is nothing, and a failed check is logged without stopping the start", async () => {
    const found = [{ escrowId: 'e' }]
    expect(await run(async () => found)).toEqual([expect.objectContaining({ module: 'escrow-role-check', escrows: found })])
    expect(await run(async () => [])).toEqual([])
    expect(await run(async () => { throw new Error('database down') })).toEqual([expect.objectContaining({ module: 'escrow-role-check', err: 'database down' })])
  })
})

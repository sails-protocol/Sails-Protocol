/**
 * DEP-058 (058-1): differential baseline of the zod validation contract.
 *
 * Every case goes through the real Fastify routes with app.inject() and records what a client (the SDK
 * included) actually receives: status, error code, envelope keys and, per zod issue, its structure (sorted
 * keys) and meaning (code, path, bounds, origin...). Messages are recorded in their own section.
 *
 * The snapshot is generated ONCE on zod 4.4.3 (ZOD_CONTRACT_SNAPSHOT=write, in CI), committed, and from
 * then on every run compares against it. Any difference is listed per case and the verdict line is
 * `ZOD-DIFF-VERDICT: FAIL`, except the two cases pinned in ACCEPTED (058-2, zod 4.6.x, CTO 31).
 *
 * Nothing here touches a database: Prisma is a proxy whose every call rejects, so a VALID input shows up
 * as whatever the route does after validation, deterministically, and never as a validation error.
 */
process.env.RATE_LIMIT_MAX = '1000000'
// Same as tests/routes.test.ts: never depend on a local .env arbiter list.
process.env.TRUSTED_ARBITRATORS = ''

import { createHash } from 'crypto'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'fs'
import { dirname, join } from 'path'
import type { FastifyInstance } from 'fastify'

jest.mock('../src/common/database', () => {
  const noDatabase = () => Promise.reject(new Error('zod contract test: no database'))
  const model = new Proxy({}, { get: (_t, prop) => (prop === 'then' ? undefined : noDatabase) })
  return {
    prisma: new Proxy({}, {
      get: (_t, prop) => {
        if (prop === 'then') return undefined
        return typeof prop === 'string' && prop.startsWith('$') ? noDatabase : model
      },
    }),
  }
})

const redisStore = new Map<string, string>()
jest.mock('../src/common/redis', () => ({
  redis: {
    get: jest.fn((key: string) => Promise.resolve(redisStore.get(key) ?? null)),
    set: jest.fn((key: string, value: string) => {
      redisStore.set(key, value)
      return Promise.resolve('OK')
    }),
    del: jest.fn((key: string) => Promise.resolve(redisStore.delete(key) ? 1 : 0)),
    eval: jest.fn(() => Promise.resolve(null)),
    incr: jest.fn((key: string) => {
      const next = (parseInt(redisStore.get(key) ?? '0', 10) || 0) + 1
      redisStore.set(key, String(next))
      return Promise.resolve(next)
    }),
    pexpire: jest.fn(() => Promise.resolve(1)),
    pttl: jest.fn(() => Promise.resolve(60000)),
  },
}))

jest.mock('../src/common/events/event-bus', () => ({
  eventBus: {
    emit: jest.fn().mockResolvedValue(undefined),
    on: jest.fn(),
    onDurable: jest.fn(),
    publishInTransaction: jest.fn(),
    dispatchCommitted: jest.fn(),
  },
}))

jest.mock('../src/infrastructure/p2p/pear.service', () => ({
  pearNodeRegistry: {
    start: jest.fn().mockResolvedValue('fake-peer-id'),
    stop: jest.fn().mockResolvedValue(undefined),
    get: jest.fn().mockReturnValue(undefined),
    getStatus: jest.fn().mockReturnValue({ userId: 'u', started: false, peerId: null, connectedPeers: 0, activeTopics: [], peers: [] }),
  },
}))

// Pure-ESM packages that Jest cannot require (same stubs as tests/routes.test.ts); no case reaches them.
jest.mock('@tetherto/wdk-wallet-evm', () => ({ __esModule: true, default: class FakeWalletManagerEvm {} }))
jest.mock('@arkade-os/sdk', () => ({
  SeedIdentity: { fromSeed: jest.fn() },
  MultisigTapscript: { encode: jest.fn() },
  CSVMultisigTapscript: { encode: jest.fn() },
  VtxoScript: class FakeVtxoScript {},
  RestArkProvider: class FakeRestArkProvider {},
  RestIndexerProvider: class FakeRestIndexerProvider {},
  buildOffchainTx: jest.fn(),
  combineTapscriptSigs: jest.fn(),
  verifyTapscriptSignatures: jest.fn(),
}))
jest.mock('@scure/btc-signer', () => ({ Transaction: { fromPSBT: jest.fn() } }))
jest.mock('@qvac/sdk', () => ({
  loadModel: jest.fn().mockResolvedValue('fake-model-id'),
  unloadModel: jest.fn().mockResolvedValue(undefined),
  LLAMA_3_2_1B_INST_Q4_0: 'fake-model-src',
  completion: jest.fn(() => ({ final: Promise.resolve({ contentText: '{}' }) })),
}))

// eslint-disable-next-line @typescript-eslint/no-var-requires
const { buildApp } = require('../src/app')

const SNAPSHOT_PATH = join(__dirname, 'fixtures', 'zod-contract-4.4.3.json')
const MEANING_FIELDS = ['code', 'path', 'expected', 'minimum', 'maximum', 'inclusive', 'origin', 'format', 'keys', 'values', 'divisor'] as const
// Above this many issues a case keeps the first few in full plus a count per issue signature (array indexes
// in paths become "*"), so the 1,000-element cases stay reviewable.
const FULL_ISSUE_LIMIT = 50
const HEAD_ISSUES = 5

type Group =
  | 'OpenSettlement'
  | 'Disputes and arbitration'
  | 'OpenIdentity'
  | 'OpenProof'
  | 'Economic values'
  | 'Invalid inputs and limits'
  | 'Collections'
  | 'SDK error envelope'
const GROUPS: Group[] = ['OpenSettlement', 'Disputes and arbitration', 'OpenIdentity', 'OpenProof', 'Economic values', 'Invalid inputs and limits', 'Collections', 'SDK error envelope']

interface Case {
  group: Group
  name: string
  method: 'GET' | 'POST' | 'PATCH'
  url: string
  auth?: boolean
  payload?: unknown
  // Sent as-is with its own content type (malformed JSON, __proto__ keys).
  rawBody?: string
  contentType?: string
}

const ESCROW = '/v1/settlement/escrow/esc-1'
const DISPUTE = '/v1/settlement/disputes/dsp-1'
const VALID_PUBLIC_KEY = 'a'.repeat(64)
const validOffer = { asset: 'BTC', side: 'SELL', priceUsd: '100', minAmount: '1', maxAmount: '2', paymentMethod: 'PIX' }
const validEvidence = { type: 'screenshot', uri: 'ipfs://evidence' }
const repeat = <T>(item: T, n: number): T[] => Array.from({ length: n }, () => item)
const ECONOMIC_VALUES = ['-1', '0', 'NaN', 'Infinity', '1e400', '', ' ', '0x10', '1.5']

const CASES: Case[] = [
  // OpenSettlement
  { group: 'OpenSettlement', name: 'create escrow: valid', method: 'POST', url: '/v1/settlement/escrow', auth: true, payload: { tradeId: 't-1', lockedAmount: '0.01', asset: 'BTC' } },
  { group: 'OpenSettlement', name: 'create escrow: wrong type', method: 'POST', url: '/v1/settlement/escrow', auth: true, payload: { tradeId: 't-1', lockedAmount: 1, asset: 'BTC' } },
  { group: 'OpenSettlement', name: 'create escrow: missing fields', method: 'POST', url: '/v1/settlement/escrow', auth: true, payload: {} },
  { group: 'OpenSettlement', name: 'create escrow: extra key', method: 'POST', url: '/v1/settlement/escrow', auth: true, payload: { tradeId: 't-1', lockedAmount: '0.01', asset: 'BTC', unknownKey: 'x' } },
  { group: 'OpenSettlement', name: 'create escrow: invalid enum', method: 'POST', url: '/v1/settlement/escrow', auth: true, payload: { tradeId: 't-1', lockedAmount: '0.01', asset: 'DOGE', type: 'NOPE' } },
  { group: 'OpenSettlement', name: 'create escrow: timelockHours as string', method: 'POST', url: '/v1/settlement/escrow', auth: true, payload: { tradeId: 't-1', lockedAmount: '0.01', asset: 'BTC', timelockHours: '24' } },
  { group: 'OpenSettlement', name: 'submit key: malformed pubkey', method: 'POST', url: `${ESCROW}/submit-key`, auth: true, payload: { pubkey: 'abc' } },
  { group: 'OpenSettlement', name: 'submit transaction signature: missing', method: 'POST', url: `${ESCROW}/submit-transaction-signature`, auth: true, payload: {} },
  { group: 'OpenSettlement', name: 'cancel pending transaction: empty id', method: 'POST', url: `${ESCROW}/cancel-pending-transaction`, auth: true, payload: { pendingTransactionId: '' } },
  { group: 'OpenSettlement', name: 'open dispute: valid without evidence', method: 'POST', url: `${ESCROW}/dispute`, auth: true, payload: { reason: 'payment not received' } },
  { group: 'OpenSettlement', name: 'open dispute: missing reason', method: 'POST', url: `${ESCROW}/dispute`, auth: true, payload: {} },
  { group: 'OpenSettlement', name: 'open dispute: evidence not an array', method: 'POST', url: `${ESCROW}/dispute`, auth: true, payload: { reason: 'r', evidence: 'x' } },
  { group: 'OpenSettlement', name: 'open dispute: evidence item invalid', method: 'POST', url: `${ESCROW}/dispute`, auth: true, payload: { reason: 'r', evidence: [{ type: '', externalReference: false }] } },

  // Disputes and arbitration
  ...['-1', 'abc', '1.5', ''].map((value): Case => ({ group: 'Disputes and arbitration', name: `semantic record: appealRound=${JSON.stringify(value)}`, method: 'GET', url: `${DISPUTE}/semantic-record?appealRound=${encodeURIComponent(value)}`, auth: true })),
  { group: 'Disputes and arbitration', name: 'semantic record: appealRound missing', method: 'GET', url: `${DISPUTE}/semantic-record`, auth: true },
  { group: 'Disputes and arbitration', name: 'semantic record: appealRound=0', method: 'GET', url: `${DISPUTE}/semantic-record?appealRound=0`, auth: true },
  { group: 'Disputes and arbitration', name: 'resolve: invalid ruling', method: 'POST', url: `${DISPUTE}/resolve`, auth: true, payload: { ruling: 'MAYBE', authoritySignature: 's', authorityIssuedAt: 't' } },
  ...[0, 10000, 1.5].map((bps): Case => ({ group: 'Disputes and arbitration', name: `resolve: splitBuyerBps=${bps}`, method: 'POST', url: `${DISPUTE}/resolve`, auth: true, payload: { ruling: 'SPLIT', splitBuyerBps: bps, authoritySignature: 's', authorityIssuedAt: 't' } })),
  { group: 'Disputes and arbitration', name: 'resolve: missing authority fields', method: 'POST', url: `${DISPUTE}/resolve`, auth: true, payload: { ruling: 'RELEASE' } },
  { group: 'Disputes and arbitration', name: 'submit evidence: missing type', method: 'POST', url: `${DISPUTE}/evidence`, auth: true, payload: {} },
  { group: 'Disputes and arbitration', name: 'submit evidence: idempotencyKey over 200', method: 'POST', url: `${DISPUTE}/evidence`, auth: true, payload: { ...validEvidence, idempotencyKey: 'k'.repeat(201) } },
  { group: 'Disputes and arbitration', name: 'submit evidence: valid', method: 'POST', url: `${DISPUTE}/evidence`, auth: true, payload: validEvidence },
  { group: 'Disputes and arbitration', name: 'register arbiter: missing collateral', method: 'POST', url: '/v1/settlement/arbitration/register', auth: true, payload: {} },
  { group: 'Disputes and arbitration', name: 'register payment account: invalid method', method: 'POST', url: '/v1/settlement/payment-accounts', auth: true, payload: { accountHash: 'h', paymentMethod: 'VENMO' } },

  // OpenIdentity
  { group: 'OpenIdentity', name: 'register challenge: valid', method: 'POST', url: '/v1/identity/register-challenge', payload: { publicKey: VALID_PUBLIC_KEY } },
  { group: 'OpenIdentity', name: 'register challenge: malformed key', method: 'POST', url: '/v1/identity/register-challenge', payload: { publicKey: 'xyz' } },
  { group: 'OpenIdentity', name: 'register challenge: missing key', method: 'POST', url: '/v1/identity/register-challenge', payload: {} },
  { group: 'OpenIdentity', name: 'register participant: missing fields', method: 'POST', url: '/v1/identity/participants', payload: {} },
  { group: 'OpenIdentity', name: 'challenge: key of the wrong type', method: 'POST', url: '/v1/identity/challenge', payload: { publicKey: 123 } },
  { group: 'OpenIdentity', name: 'authenticate: missing signature', method: 'POST', url: '/v1/identity/authenticate', payload: { publicKey: VALID_PUBLIC_KEY } },

  // OpenProof
  { group: 'OpenProof', name: 'assert claim: missing fields', method: 'POST', url: '/v1/proof/claims', auth: true, payload: {} },
  { group: 'OpenProof', name: 'assert claim: assertion missing', method: 'POST', url: '/v1/proof/claims', auth: true, payload: { claimType: 'payment' } },
  { group: 'OpenProof', name: 'assert claim: valid', method: 'POST', url: '/v1/proof/claims', auth: true, payload: { claimType: 'payment', assertion: { paid: true } } },
  { group: 'OpenProof', name: 'submit proof: evidence missing', method: 'POST', url: '/v1/proof/proofs', auth: true, payload: { claimId: 'c-1' } },
  { group: 'OpenProof', name: 'verify proof: invalid verdict', method: 'POST', url: '/v1/proof/proofs/p-1/verify', auth: true, payload: { verdict: 'MAYBE', nonce: 'n' } },
  { group: 'OpenProof', name: 'attach evidence: invalid mimeType', method: 'POST', url: '/v1/proof/proofs/p-1/evidence', auth: true, payload: { mediaBase64: 'aGk=', mimeType: 'audio', signatureHex: 'ab'.repeat(64) } },

  // Economic values
  ...ECONOMIC_VALUES.map((value): Case => ({ group: 'Economic values', name: `create offer: priceUsd=${JSON.stringify(value)}`, method: 'POST', url: '/v1/liquidity/offers', auth: true, payload: { ...validOffer, priceUsd: value } })),
  ...ECONOMIC_VALUES.map((value): Case => ({ group: 'Economic values', name: `create escrow: lockedAmount=${JSON.stringify(value)}`, method: 'POST', url: '/v1/settlement/escrow', auth: true, payload: { tradeId: 't-1', lockedAmount: value, asset: 'BTC' } })),
  { group: 'Economic values', name: 'list offers: priceMin=-1', method: 'GET', url: '/v1/liquidity/offers?asset=BTC&side=SELL&priceMin=-1' },

  // Invalid inputs and limits
  ...['abc', '0', '101', '1.5', ''].map((value): Case => ({ group: 'Invalid inputs and limits', name: `leaderboard: limit=${JSON.stringify(value)}`, method: 'GET', url: `/v1/reputation/leaderboard?limit=${encodeURIComponent(value)}` })),
  { group: 'Invalid inputs and limits', name: 'list offers: limit=51', method: 'GET', url: '/v1/liquidity/offers?asset=BTC&side=SELL&limit=51' },
  { group: 'Invalid inputs and limits', name: 'list offers: offset=-1', method: 'GET', url: '/v1/liquidity/offers?asset=BTC&side=SELL&offset=-1' },
  { group: 'Invalid inputs and limits', name: 'list disputes: limit=0', method: 'GET', url: '/v1/settlement/disputes?limit=0', auth: true },
  { group: 'Invalid inputs and limits', name: 'chat messages: limit=abc', method: 'GET', url: '/v1/openp2p/chat/t-1/messages?limit=abc', auth: true },
  { group: 'Invalid inputs and limits', name: 'rate: score out of range', method: 'POST', url: '/v1/reputation/rate', auth: true, payload: { tradeId: 't-1', ratedId: 'u-2', score: 6 } },
  { group: 'Invalid inputs and limits', name: 'open dispute: __proto__ key in body', method: 'POST', url: `${ESCROW}/dispute`, auth: true, rawBody: '{"reason":"r","__proto__":{"polluted":true}}', contentType: 'application/json' },
  { group: 'Invalid inputs and limits', name: 'capability: constraints not a record', method: 'POST', url: '/v1/capabilities/register', auth: true, payload: { capabilityName: 'c', scope: ['trade:read'], constraints: 'x' } },
  { group: 'Invalid inputs and limits', name: 'capability: constraints as array', method: 'POST', url: '/v1/capabilities/register', auth: true, payload: { capabilityName: 'c', scope: ['trade:read'], constraints: [1] } },

  // Collections
  { group: 'Collections', name: 'capability scope: 0 items', method: 'POST', url: '/v1/capabilities/register', auth: true, payload: { capabilityName: 'c', scope: [] } },
  { group: 'Collections', name: 'capability scope: 1 invalid item', method: 'POST', url: '/v1/capabilities/register', auth: true, payload: { capabilityName: 'c', scope: [''] } },
  { group: 'Collections', name: 'capability scope: 1000 invalid items', method: 'POST', url: '/v1/capabilities/register', auth: true, payload: { capabilityName: 'c', scope: repeat('', 1000) } },
  { group: 'Collections', name: 'dispute evidence: 0 items', method: 'POST', url: `${ESCROW}/dispute`, auth: true, payload: { reason: 'r', evidence: [] } },
  { group: 'Collections', name: 'dispute evidence: 1 valid item', method: 'POST', url: `${ESCROW}/dispute`, auth: true, payload: { reason: 'r', evidence: [validEvidence] } },
  { group: 'Collections', name: 'dispute evidence: 1 invalid item', method: 'POST', url: `${ESCROW}/dispute`, auth: true, payload: { reason: 'r', evidence: [{ type: '' }] } },
  { group: 'Collections', name: 'dispute evidence: 21 valid items', method: 'POST', url: `${ESCROW}/dispute`, auth: true, payload: { reason: 'r', evidence: repeat(validEvidence, 21) } },
  { group: 'Collections', name: 'dispute evidence: 1000 invalid items', method: 'POST', url: `${ESCROW}/dispute`, auth: true, payload: { reason: 'r', evidence: repeat({ type: '' }, 1000) } },

  // SDK error envelope (non-zod errors the SDK maps through the same envelope)
  { group: 'SDK error envelope', name: 'no Authorization header', method: 'POST', url: '/v1/settlement/escrow', payload: { tradeId: 't-1', lockedAmount: '0.01', asset: 'BTC' } },
  { group: 'SDK error envelope', name: 'malformed JSON body', method: 'POST', url: '/v1/identity/challenge', rawBody: '{"publicKey":', contentType: 'application/json' },
  { group: 'SDK error envelope', name: 'unknown route', method: 'GET', url: '/v1/does-not-exist' },
]

interface IssueRecord {
  structure: string[]
  meaning: Record<string, unknown>
}
interface CaseRecord {
  status: number
  error: unknown
  envelopeKeys: string[]
  detailsIsArray: boolean
  detailsLength: number | null
  issues?: IssueRecord[]
  issuesHead?: IssueRecord[]
  issueSignatureCounts?: Record<string, number>
  messages: { top: unknown; issues: unknown[] }
}
interface Snapshot {
  zodVersion: string
  cases: Record<string, CaseRecord>
}

function zodVersion(): string {
  return JSON.parse(readFileSync(join(__dirname, '..', 'node_modules', 'zod', 'package.json'), 'utf8')).version
}

function issueRecord(issue: Record<string, unknown>): IssueRecord {
  const meaning: Record<string, unknown> = {}
  for (const field of MEANING_FIELDS) if (field in issue) meaning[field] = issue[field]
  return { structure: Object.keys(issue).sort(), meaning }
}

function signature(record: IssueRecord): string {
  const path = Array.isArray(record.meaning.path) ? record.meaning.path.map((p) => (typeof p === 'number' ? '*' : p)) : record.meaning.path
  return JSON.stringify({ ...record, meaning: { ...record.meaning, path } })
}

function recordResponse(status: number, body: string): CaseRecord {
  let parsed: Record<string, unknown> = {}
  try {
    parsed = JSON.parse(body)
  } catch {
    parsed = { unparseableBody: true }
  }
  const details = parsed.details
  const issues = Array.isArray(details) ? (details as Record<string, unknown>[]).filter((d) => d && typeof d === 'object').map(issueRecord) : []
  const record: CaseRecord = {
    status,
    error: parsed.error,
    envelopeKeys: Object.keys(parsed).sort(),
    detailsIsArray: Array.isArray(details),
    detailsLength: Array.isArray(details) ? details.length : null,
    messages: {
      top: parsed.message,
      issues: Array.isArray(details) ? (details as Array<{ message?: unknown }>).slice(0, FULL_ISSUE_LIMIT).map((d) => d?.message) : [],
    },
  }
  if (issues.length <= FULL_ISSUE_LIMIT) {
    record.issues = issues
  } else {
    record.issuesHead = issues.slice(0, HEAD_ISSUES)
    const counts: Record<string, number> = {}
    for (const issue of issues) counts[signature(issue)] = (counts[signature(issue)] ?? 0) + 1
    record.issueSignatureCounts = counts
  }
  return record
}

function caseKey(c: Case): string {
  return `${c.group} :: ${c.name}`
}

// DEP-058 058-2, the only accepted difference (CTO 31, 2026-12-05): from zod 4.6.x an array over its max
// returns only the array's too_big issue, without the per-item issues. Pinned per case to the exact record
// (same key order as recordResponse); any other output for these two cases, and any difference in every
// other case, still fails.
const ACCEPTED: Record<string, CaseRecord> = Object.fromEntries(
  ([['capability scope: 1000 invalid items', 'scope', 3], ['dispute evidence: 1000 invalid items', 'evidence', 20]] as const).map(
    ([name, field, maximum]) => [
      `Collections :: ${name}`,
      {
        status: 400,
        error: 'VALIDATION_ERROR',
        envelopeKeys: ['details', 'docsUrl', 'error', 'message', 'requestId', 'success'],
        detailsIsArray: true,
        detailsLength: 1,
        messages: { top: 'Invalid request data', issues: [`Too big: expected array to have <=${maximum} items`] },
        issues: [{ structure: ['code', 'inclusive', 'maximum', 'message', 'origin', 'path'], meaning: { code: 'too_big', path: [field], maximum, inclusive: true, origin: 'array' } }],
      },
    ],
  ),
)

// The baseline already carried the same refusal: status, error and a too_big issue with the same path and maximum.
function acceptedKeepsRefusal(before: CaseRecord, accepted: CaseRecord): boolean {
  const tooBig = JSON.stringify(accepted.issues?.[0].meaning)
  const beforeIssues = [...(before.issues ?? []), ...(before.issuesHead ?? []), ...Object.keys(before.issueSignatureCounts ?? {}).map((s) => JSON.parse(s) as IssueRecord)]
  return before.status === accepted.status && before.error === accepted.error && beforeIssues.some((i) => JSON.stringify(i.meaning) === tooBig)
}

// Structural differences first; message-only differences in their own list (D2: reviewed item by item).
function diffSnapshots(expected: Snapshot['cases'], actual: Snapshot['cases']): { structural: string[]; messages: string[]; accepted: string[] } {
  const accepted: string[] = []
  const structural: string[] = []
  const messages: string[] = []
  for (const key of new Set([...Object.keys(expected), ...Object.keys(actual)])) {
    const before = expected[key]
    const after = actual[key]
    if (!before || !after) {
      structural.push(`${key}: ${before ? 'missing from this run' : 'not in the snapshot'}`)
      continue
    }
    const pinned = ACCEPTED[key]
    if (pinned && JSON.stringify(after) === JSON.stringify(pinned) && acceptedKeepsRefusal(before, pinned)) {
      accepted.push(key)
      continue
    }
    const { messages: beforeMessages, ...beforeContract } = before
    const { messages: afterMessages, ...afterContract } = after
    if (JSON.stringify(beforeContract) !== JSON.stringify(afterContract)) {
      structural.push(`${key}: ${JSON.stringify(beforeContract)} -> ${JSON.stringify(afterContract)}`)
    }
    if (JSON.stringify(beforeMessages) !== JSON.stringify(afterMessages)) {
      messages.push(`${key}: ${JSON.stringify(beforeMessages)} -> ${JSON.stringify(afterMessages)}`)
    }
  }
  return { structural, messages, accepted }
}

describe("zod contract differential (DEP-058)", () => {
  jest.setTimeout(60_000)
  let app: FastifyInstance

  beforeAll(async () => {
    app = await buildApp({ registerSwaggerUi: false })
    await app.ready()
  })

  afterAll(async () => {
    await app.close()
  })

  it("every CTO group has cases and every case name is unique", () => {
    for (const group of GROUPS) expect(CASES.filter((c) => c.group === group).length).toBeGreaterThan(0)
    expect(new Set(CASES.map(caseKey)).size).toBe(CASES.length)
  })

  it("matches the committed zod 4.4.3 snapshot", async () => {
    const cases: Snapshot['cases'] = {}
    for (const [index, c] of CASES.entries()) {
      redisStore.clear()
      const headers: Record<string, string> = {}
      if (c.auth) {
        redisStore.set('auth:session:zod-contract-session', 'participant-1')
        headers.authorization = 'Bearer zod-contract-session'
      }
      if (c.contentType) headers['content-type'] = c.contentType
      const res = await app.inject({
        method: c.method,
        url: c.url,
        headers,
        remoteAddress: `10.58.${Math.floor(index / 250)}.${(index % 250) + 1}`,
        ...(c.rawBody !== undefined ? { payload: c.rawBody } : c.payload !== undefined ? { payload: c.payload as object } : {}),
      })
      cases[caseKey(c)] = recordResponse(res.statusCode, res.body)
    }
    const current: Snapshot = { zodVersion: zodVersion(), cases }
    for (const group of GROUPS) {
      console.log(`ZOD-DIFF-CASES group="${group}" count=${CASES.filter((c) => c.group === group).length}`)
    }

    if (process.env.ZOD_CONTRACT_SNAPSHOT === 'write') {
      const out = process.env.ZOD_CONTRACT_OUT ?? SNAPSHOT_PATH
      mkdirSync(dirname(out), { recursive: true })
      const text = `${JSON.stringify(current, null, 2)}\n`
      writeFileSync(out, text)
      console.log(`ZOD-DIFF-SNAPSHOT-WRITTEN zod=${current.zodVersion} cases=${CASES.length} sha256=${createHash('sha256').update(text).digest('hex')} path=${out}`)
      console.log('ZOD-DIFF-VERDICT: WRITE')
      return
    }

    // No silent skip: a missing snapshot is a failure, never a pass.
    expect(existsSync(SNAPSHOT_PATH)).toBe(true)
    const snapshot: Snapshot = JSON.parse(readFileSync(SNAPSHOT_PATH, 'utf8'))
    const { structural, messages, accepted } = diffSnapshots(snapshot.cases, current.cases)
    console.log(`ZOD-DIFF-VERSIONS snapshot=${snapshot.zodVersion} runtime=${current.zodVersion} cases=${Object.keys(current.cases).length}`)
    for (const line of structural) console.log(`ZOD-DIFF-STRUCTURAL ${line}`)
    for (const line of messages) console.log(`ZOD-DIFF-MESSAGE ${line}`)
    for (const key of accepted) console.log(`ZOD-DIFF-ACCEPTED ${key}: ${JSON.stringify(current.cases[key])}`)
    // On zod 4.6+ both pinned cases must take the accepted shape (never vacuous); before that, neither may.
    const [major, minor] = current.zodVersion.split('.').map(Number)
    const expectedAccepted = major > 4 || (major === 4 && minor >= 6) ? Object.keys(ACCEPTED).sort() : []
    if (JSON.stringify([...accepted].sort()) !== JSON.stringify(expectedAccepted)) structural.push(`accepted cases ${JSON.stringify(accepted)}, expected ${JSON.stringify(expectedAccepted)}`)
    const pass = structural.length === 0 && messages.length === 0
    console.log(`ZOD-DIFF-VERDICT: ${pass ? 'PASS' : 'FAIL'}`)
    expect({ structural, messages }).toEqual({ structural: [], messages: [] })
  })

  // DEP-058 058-2 (CTO 31): the accepted difference is only for arrays over their max. Within the max, every
  // invalid item still gets its own issue, with its own path.
  it("arrays within their max still return one issue per invalid item", async () => {
    const within = [
      { url: '/v1/capabilities/register', payload: { capabilityName: 'c', scope: repeat('', 3) }, path: (i: number) => ['scope', i], count: 3 },
      { url: `${ESCROW}/dispute`, payload: { reason: 'r', evidence: repeat({ type: '' }, 20) }, path: (i: number) => ['evidence', i, 'type'], count: 20 },
    ]
    for (const [index, c] of within.entries()) {
      redisStore.clear()
      redisStore.set('auth:session:zod-contract-session', 'participant-1')
      const res = await app.inject({
        method: 'POST',
        url: c.url,
        headers: { authorization: 'Bearer zod-contract-session' },
        remoteAddress: `10.59.0.${index + 1}`,
        payload: c.payload,
      })
      const body = JSON.parse(res.body)
      expect(res.statusCode).toBe(400)
      expect(body.error).toBe('VALIDATION_ERROR')
      expect(body.details.map((d: { code: string; path: unknown[] }) => [d.code, d.path])).toEqual(
        Array.from({ length: c.count }, (_, i) => ['too_small', c.path(i)]),
      )
    }
  })
})

/**
 * CTO 31 CP081 D1 — initial dispute evidence bound at the HTTP boundary.
 *
 * Runs the REAL route schema (`disputeSchema`, exported by settlement.routes.ts), never a copy of it:
 * 20 descriptors pass, 21 are rejected with a `too_big` issue on `evidence`, and the schema's bound is the
 * shared MAX_INITIAL_DISPUTE_EVIDENCE constant. The service-layer guard (every caller) is covered in
 * tests/disputeFlow.test.ts; the rate-limit interaction in tests/criticalRateLimit.test.ts.
 *
 * Importing settlement.routes.ts pulls in its module graph, including a Redis client via
 * createSharedRateLimit(): same no-op Redis mock as tests/escrowCreationSchemaParity.test.ts (nothing here
 * calls it).
 */
jest.mock('../src/common/redis', () => ({
  redis: {
    get: jest.fn(),
    set: jest.fn(),
    del: jest.fn(),
    incr: jest.fn(),
    pexpire: jest.fn(),
    pttl: jest.fn(),
  },
}))

import { ZodError } from 'zod'
import { disputeSchema } from '../src/modules/open-settlement/settlement.routes'
import { MAX_INITIAL_DISPUTE_EVIDENCE } from '../src/modules/open-settlement/dispute-limits'

const descriptors = (n: number) => Array.from({ length: n }, (_, i) => ({ type: 'note', note: `evidence ${i + 1}` }))

describe("disputeSchema — initial evidence bound (MAX_INITIAL_DISPUTE_EVIDENCE)", () => {
  it("uses the shared constant, which is 20", () => {
    expect(MAX_INITIAL_DISPUTE_EVIDENCE).toBe(20)
  })

  it("accepts exactly 20 descriptors", () => {
    const parsed = disputeSchema.parse({ reason: 'r', evidence: descriptors(20) })
    expect(parsed.evidence).toHaveLength(20)
  })

  it("rejects 21 descriptors with a too_big issue on evidence", () => {
    const result = disputeSchema.safeParse({ reason: 'r', evidence: descriptors(21) })
    expect(result.success).toBe(false)
    const issues = (result as { error: ZodError }).error.issues
    expect(issues).toHaveLength(1)
    expect(issues[0]).toMatchObject({ code: 'too_big', path: ['evidence'], maximum: 20 })
  })

  it("reports too_big on evidence for an oversized array even when its elements are also invalid", () => {
    // Whether element issues are reported alongside it depends on the zod version (DEP-058 measures it);
    // this test asserts only the bound, which holds on every version.
    const bad = Array.from({ length: 1000 }, () => ({ type: '' }))
    const result = disputeSchema.safeParse({ reason: 'r', evidence: bad })
    expect(result.success).toBe(false)
    const issues = (result as { error: ZodError }).error.issues
    expect(issues.some((i) => i.code === 'too_big' && i.path.join('.') === 'evidence')).toBe(true)
  })

  it("keeps evidence optional and an empty array valid", () => {
    expect(disputeSchema.parse({ reason: 'r' }).evidence).toBeUndefined()
    expect(disputeSchema.parse({ reason: 'r', evidence: [] }).evidence).toEqual([])
  })
})

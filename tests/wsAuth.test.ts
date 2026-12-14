/**
 * ws-auth.ts — extracted from chat.routes.ts/relay.routes.ts, which each
 * had their own identical copy of this ticket-resolution logic (found
 * while wiring relay.routes.ts, which would have made it a third copy).
 *
 * Migrated 2026-08-15 (security review P1): resolveParticipantFromToken
 * (looked up a raw, reusable, long-lived session token) replaced by
 * resolveParticipantFromTicket (looks up AND burns a short-lived,
 * single-use ticket) — see ws-auth.ts's own header for the full
 * rationale.
 *
 * Issue #301 — consumption is delegated to `atomicConsume()`
 * (`common/redis/atomic-consume.ts`), mocked here at that collaborator
 * boundary. The concurrency tests back that mock with a real, synchronous,
 * Map-based get-and-delete-once implementation, so "10 concurrent calls,
 * exactly 1 winner" is a genuine property of the mock's own atomic step,
 * matching what the real Lua-script primitive guarantees server-side
 * (proven separately against real Redis in tests/integration/).
 *
 * Issue #312 — the ticket value is JSON {participantId, sessionToken} under
 * the v2 prefix, and it is accepted only while that session is live
 * (`redis.get('auth:session:<token>')`, mocked here). Real Redis and
 * multi-instance WebSocket proofs: tests/integration/wsTicketSessionBinding.test.ts.
 */
export {} // same forced-module reasoning as chatUnification.test.ts

const mockAtomicConsume = jest.fn()
jest.mock('../src/common/redis/atomic-consume', () => ({
  atomicConsume: (...args: unknown[]) => mockAtomicConsume(...args),
}))
const mockRedisGet = jest.fn()
jest.mock('../src/common/redis', () => ({
  redis: { get: (...args: unknown[]) => mockRedisGet(...args) },
}))

// eslint-disable-next-line @typescript-eslint/no-var-requires
const { resolveParticipantFromTicket } = require('../src/common/middleware/ws-auth')

const TOKEN = 'ab'.repeat(32)
const ticketValue = (o: unknown) => JSON.stringify(o)
const liveSession = (participantId: string | null) => mockRedisGet.mockImplementation(async (key: string) => (key === `auth:session:${TOKEN}` ? participantId : null))

describe("resolveParticipantFromTicket (ws-auth.ts)", () => {
  beforeEach(() => {
    mockAtomicConsume.mockReset()
    mockRedisGet.mockReset()
  })

  it("returns null without querying Redis when no ticket is given", async () => {
    expect(await resolveParticipantFromTicket(undefined)).toBeNull()
    expect(mockAtomicConsume).not.toHaveBeenCalled()
    expect(mockRedisGet).not.toHaveBeenCalled()
  })

  it("consumes the v2-prefixed key first, then admits the participant while the issuing session is live", async () => {
    mockAtomicConsume.mockResolvedValueOnce(ticketValue({ participantId: 'participant-42', sessionToken: TOKEN }))
    liveSession('participant-42')

    expect(await resolveParticipantFromTicket('some-ticket')).toBe('participant-42')
    expect(mockAtomicConsume).toHaveBeenCalledWith('auth:ws-ticket:v2:some-ticket')
    expect(mockRedisGet).toHaveBeenCalledWith(`auth:session:${TOKEN}`)
    expect(mockAtomicConsume.mock.invocationCallOrder[0]).toBeLessThan(mockRedisGet.mock.invocationCallOrder[0])
  })

  it("returns null for an expired or unknown ticket, without looking up any session", async () => {
    mockAtomicConsume.mockResolvedValueOnce(null)
    expect(await resolveParticipantFromTicket('expired-ticket')).toBeNull()
    expect(mockRedisGet).not.toHaveBeenCalled()
  })

  it("refuses the ticket when the issuing session is gone or belongs to another participant", async () => {
    for (const session of [null, 'someone-else']) {
      mockAtomicConsume.mockResolvedValueOnce(ticketValue({ participantId: 'participant-42', sessionToken: TOKEN }))
      liveSession(session)
      expect(await resolveParticipantFromTicket('t')).toBeNull()
    }
  })

  it("fails closed when the session lookup itself errors", async () => {
    mockAtomicConsume.mockResolvedValueOnce(ticketValue({ participantId: 'participant-42', sessionToken: TOKEN }))
    mockRedisGet.mockRejectedValueOnce(new Error('connection reset'))
    expect(await resolveParticipantFromTicket('t')).toBeNull()
  })

  it.each<[string, unknown]>([
    ['malformed JSON', `{"participantId":"participant-42","sessionToken":"${TOKEN}"`],
    ['a raw v1 value (bare participant id)', 'participant-42'],
    ['a JSON string', JSON.stringify('participant-42')],
    ['a JSON array', JSON.stringify(['participant-42', TOKEN])],
    ['JSON null', 'null'],
    ['an extra key', ticketValue({ participantId: 'participant-42', sessionToken: TOKEN, role: 'admin' })],
    ['a missing sessionToken', ticketValue({ participantId: 'participant-42' })],
    ['a missing participantId', ticketValue({ sessionToken: TOKEN })],
    ['a non-string participantId', ticketValue({ participantId: 42, sessionToken: TOKEN })],
    ['an empty participantId', ticketValue({ participantId: '', sessionToken: TOKEN })],
    ['a non-string sessionToken', ticketValue({ participantId: 'participant-42', sessionToken: 1 })],
    ['an empty sessionToken', ticketValue({ participantId: 'participant-42', sessionToken: '' })],
    ['an uppercase sessionToken', ticketValue({ participantId: 'participant-42', sessionToken: TOKEN.toUpperCase() })],
    ['a short sessionToken', ticketValue({ participantId: 'participant-42', sessionToken: TOKEN.slice(2) })],
    ['a non-string consume result', 1],
  ])("refuses %s, without looking up any session", async (_name, raw) => {
    mockAtomicConsume.mockResolvedValueOnce(raw)
    liveSession('participant-42')
    expect(await resolveParticipantFromTicket('t')).toBeNull()
    expect(mockRedisGet).not.toHaveBeenCalled()
  })

  it("never writes the ticket value or the session token to any log or console on a refusal path", async () => {
    const out: string[] = []
    const spies = [
      jest.spyOn(process.stdout, 'write').mockImplementation((chunk: any) => { out.push(String(chunk)); return true }),
      jest.spyOn(process.stderr, 'write').mockImplementation((chunk: any) => { out.push(String(chunk)); return true }),
      ...(['log', 'info', 'warn', 'error', 'debug'] as const).map((m) => jest.spyOn(console, m).mockImplementation((...a: unknown[]) => { out.push(a.map(String).join(' ')) })),
    ]
    try {
      for (const raw of [`{"participantId":"p","sessionToken":"${TOKEN}"`, ticketValue({ participantId: 'p', sessionToken: TOKEN, x: 1 })]) {
        mockAtomicConsume.mockResolvedValueOnce(raw)
        await resolveParticipantFromTicket('t')
      }
      mockAtomicConsume.mockResolvedValueOnce(ticketValue({ participantId: 'p', sessionToken: TOKEN }))
      mockRedisGet.mockRejectedValueOnce(new Error(`lookup failed for auth:session:${TOKEN}`))
      await resolveParticipantFromTicket('t')
    } finally {
      spies.forEach((s) => s.mockRestore())
    }
    expect(out.join('\n')).not.toMatch(/[0-9a-f]{64}/i)
  })
})

describe("resolveParticipantFromTicket — concurrent consumption (Issue #301)", () => {
  function installRealAtomicConsumeMock() {
    const store = new Map<string, string>()
    mockAtomicConsume.mockImplementation(async (key: string) => {
      const value = store.get(key)
      if (value === undefined) return null
      store.delete(key)
      return value
    })
    return store
  }

  beforeEach(() => {
    mockAtomicConsume.mockReset()
    mockRedisGet.mockReset()
  })

  it("10 concurrent resolutions of the SAME ticket: exactly 1 returns the participantId, 9 return null", async () => {
    const store = installRealAtomicConsumeMock()
    store.set('auth:ws-ticket:v2:shared-ticket', ticketValue({ participantId: 'participant-42', sessionToken: TOKEN }))
    liveSession('participant-42')

    const results = await Promise.all(Array.from({ length: 10 }, () => resolveParticipantFromTicket('shared-ticket')))

    expect(results.filter((r) => r === 'participant-42')).toHaveLength(1)
    expect(results.filter((r) => r === null)).toHaveLength(9)
  })

  it("an already-expired/missing ticket: zero winners across 10 concurrent attempts", async () => {
    installRealAtomicConsumeMock()
    const results = await Promise.all(Array.from({ length: 10 }, () => resolveParticipantFromTicket('never-issued-ticket')))
    expect(results.every((r) => r === null)).toBe(true)
  })

  it("a ticket stored under the v1 prefix is never resolved (no fallback to the previous namespace)", async () => {
    const store = installRealAtomicConsumeMock()
    store.set('auth:ws-ticket:old-ticket', 'participant-42')
    liveSession('participant-42')
    expect(await resolveParticipantFromTicket('old-ticket')).toBeNull()
    expect(store.has('auth:ws-ticket:old-ticket')).toBe(true)
  })
})

import { loadRounds, resolveGen2Return, saveRound, type ReturnDeps, type RoundStorage, type StoredRound } from '../src/lib/gen2Return'

const store = (): RoundStorage => { const m = new Map<string, string>(); return { getItem: (k) => m.get(k) ?? null, setItem: (k, v) => void m.set(k, v) } }
const req = (escrowId: string, operation = 'KEY_POSSESSION', roundId = 'r1') => ({ envelope: 1, chain: 'bitcoin', network: 'regtest', escrowId, roundId, operation, payloadVersion: 1, payload: {}, expiresAt: '2030-01-01T00:00:00Z' }) as never
const round = (escrowId: string, tradeId = 't1', operation = 'KEY_POSSESSION', kind: StoredRound['kind'] = 'key'): StoredRound => ({ kind, tradeId, role: 'BUYER', request: req(escrowId, operation) })
const res = (escrowId: string, status = 'signed') => ({ envelope: 1, escrowId, requestDigest: 'd', status }) as never
const deps = (response: unknown, ok = true, digest: ReturnDeps['digest'] = () => 'd'): ReturnDeps => ({ readFragment: () => response, check: () => ({ ok, reason: ok ? undefined : 'bad' }), digest })

describe("gen2 return", () => {
  it("keeps one round per escrow and operation, and ignores damaged storage", () => {
    const s = store(); saveRound(s, round('e1')); saveRound(s, round('e1', 't9')); saveRound(s, round('e1', 't2', 'POLICY_CONFIRMATION', 'policy'))
    expect(loadRounds(s).map((r) => r.tradeId)).toEqual(['t9', 't2'])
    s.setItem('sails.gen2.rounds', '{oops'); expect(loadRounds(s)).toEqual([])
  })
  it("no answer in the address does nothing; an answer nobody asked for is unknown", () => {
    const s = store(); saveRound(s, round('e1'))
    expect(resolveGen2Return(s, '', 'o', '/trade', deps(null)).kind).toBe('none')
    expect(resolveGen2Return(s, '#res=x', 'o', '/trade', deps(res('other'))).kind).toBe('unknown')
  })
  it("a checked answer returns to the SAME trade and is kept once; a refused or cancelled one changes nothing", () => {
    const s = store(); saveRound(s, round('e1', 't7'))
    expect(resolveGen2Return(s, '#res=x', 'o', '/trade', deps(res('e1'), false))).toEqual({ kind: 'refused', tradeId: 't7', reason: 'bad' })
    expect(resolveGen2Return(s, '#res=x', 'o', '/trade', deps(res('e1', 'cancelled'))).kind).toBe('cancelled')
    expect(loadRounds(s)[0]!.answer).toBeUndefined()
    expect(resolveGen2Return(s, '#res=x', 'o', '/trade', deps(res('e1')))).toEqual({ kind: 'ok', tradeId: 't7' })
    expect(loadRounds(s)[0]!.answer).toBeDefined()
    expect(resolveGen2Return(s, '#res=x', 'o', '/trade', deps(res('e1'))).kind).toBe('unknown') // the same answer never counts twice
  })
  it("an older unanswered round of the same escrow never captures the answer of a newer one", () => {
    const s = store()
    const old: StoredRound = { ...round('e1', 't3', 'DEPOSIT_RECORD', 'deposit'), request: req('e1', 'DEPOSIT_RECORD', 'r-old') }
    const fresh: StoredRound = { ...round('e1', 't3', 'DESTINATION', 'destination'), request: req('e1', 'DESTINATION', 'r-new') }
    saveRound(s, old); saveRound(s, fresh)
    const byRound: ReturnDeps['digest'] = (r) => `dg-${r.roundId}`
    const checked: string[] = []
    const d: ReturnDeps = { ...deps({ envelope: 1, escrowId: 'e1', requestDigest: 'dg-r-new', status: 'signed' }, true, byRound), check: (r) => { checked.push(r.roundId); return { ok: true } } }
    expect(resolveGen2Return(s, '#res=x', 'o', '/trade', d)).toEqual({ kind: 'ok', tradeId: 't3' })
    expect(checked).toEqual(['r-new'])
    const kept = loadRounds(s)
    expect(kept.find((r) => r.request.roundId === 'r-new')!.answer).toBeDefined()
    expect(kept.find((r) => r.request.roundId === 'r-old')!.answer).toBeUndefined()
    expect(resolveGen2Return(s, '#res=x', 'o', '/trade', deps({ envelope: 1, escrowId: 'e1', requestDigest: 'dg-nope', status: 'signed' }, true, byRound)).kind).toBe('unknown')
  })
})

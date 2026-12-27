import { sendRoundAnswer, startRound, type Gen2Api } from '../src/lib/gen2Actions'
import { loadRounds, saveRound, type RoundStorage, type StoredRound } from '../src/lib/gen2Return'

const store = (): RoundStorage => { const m = new Map<string, string>(); return { getItem: (k) => m.get(k) ?? null, setItem: (k, v) => void m.set(k, v) } }
const request = { envelope: 1, chain: 'bitcoin', network: 'regtest', escrowId: 'e1', roundId: 'r1', operation: 'KEY_POSSESSION', payloadVersion: 3, payload: {}, expiresAt: '2030-01-01T00:00:00Z' } as never
const calls: unknown[][] = []
const rec = (name: string) => async (...a: unknown[]) => { calls.push([name, ...a]); return {} }
const api = (over: Partial<Record<keyof Gen2Api, unknown>> = {}): Gen2Api => ({
  keyRound: async () => ({ request, challenges: ['c1', 'c2'] }),
  answerKeyRound: rec('answerKeyRound'),
  possessionRequest: async () => ({ request, challenge: 'ch' }),
  proveKeyPossession: rec('proveKeyPossession'),
  policyConfirmationRequest: async () => ({ request }),
  confirmPolicy: rec('confirmPolicy'),
  depositRecordRequest: async () => ({ request }),
  recordRecoveryFile: rec('recordRecoveryFile'),
  destinationRequest: async () => ({ request }),
  authorizeDestination: rec('authorizeDestination'),
  spendRequest: async () => ({ request }),
  submitSpend: rec('submitSpend'),
  ...over,
}) as Gen2Api
const deps = (s: RoundStorage, a = api()) => ({ api: a, storage: s, signerUrl: 'http://x/s.html', returnTo: 'http://localhost:5240/trade', fragment: (k: 'req', r: { returnTo?: string }) => `#${k}=${r.returnTo}` })
const answered = (kind: StoredRound['kind'], extra: StoredRound['extra'], payload: unknown): StoredRound => ({ kind, tradeId: 't1', role: 'BUYER', request, extra, answer: { envelope: 1, escrowId: 'e1', requestDigest: 'd', status: 'signed', payload } as never })

beforeEach(() => { calls.length = 0 })

describe("gen2 rounds: start", () => {
  it("opens the signer with the node's request plus this trade page as the return, and keeps what the node needs back", async () => {
    const s = store()
    expect(await startRound(deps(s), 'key', 't1', 'e1', 'BUYER')).toBe('http://x/s.html#req=http://localhost:5240/trade')
    expect(loadRounds(s)[0]).toMatchObject({ kind: 'key', tradeId: 't1', role: 'BUYER', extra: { challenges: ['c1', 'c2'] } })
    await startRound(deps(s), 'possession', 't1', 'e1', 'BUYER')
    expect(loadRounds(s).map((r) => [r.kind, r.extra])).toEqual([['key', { challenges: ['c1', 'c2'] }], ['possession', { challenge: 'ch' }]])
  })
  it("the destination needs an address; the spend has no request until the payee authorized the destination", async () => {
    const s = store()
    await expect(startRound(deps(s), 'destination', 't1', 'e1', 'SELLER')).rejects.toThrow()
    expect(await startRound(deps(s, api({ spendRequest: async () => ({ request: null }) })), 'spend', 't1', 'e1', 'BUYER')).toBeNull()
    expect(loadRounds(s)).toHaveLength(0)
  })
})

describe("gen2 rounds: send the checked answer", () => {
  it("each kind sends what the node expects, once, and drops the round after the node accepts", async () => {
    const cases: [StoredRound['kind'], StoredRound['extra'], unknown, unknown[]][] = [
      ['key', { challenges: ['c1', 'c2'] }, { keys: ['k1', 'k2'], signatures: ['s1', 's2'] }, ['answerKeyRound', 'e1', { role: 'BUYER', challenges: ['c1', 'c2'] }, { keys: ['k1', 'k2'], signatures: ['s1', 's2'] }]],
      ['possession', { challenge: 'ch' }, { psbt: 'p' }, ['proveKeyPossession', 'e1', { role: 'BUYER', challenge: 'ch' }, { psbt: 'p' }]],
      ['policy', undefined, { publicDescriptorChecksum: 'sum' }, ['confirmPolicy', 'e1', 'BUYER', { publicDescriptorChecksum: 'sum' }]],
      ['destination', { address: 'bcrt1q' }, { psbt: 'p' }, ['authorizeDestination', 'e1', { role: 'BUYER', address: 'bcrt1q' }, { psbt: 'p' }]],
      ['spend', { selection: { cooperative: true } }, { psbt: 'p' }, ['submitSpend', 'e1', { psbt: 'p' }, { cooperative: true }]],
    ]
    for (const [kind, extra, payload, want] of cases) {
      const s = store(); calls.length = 0
      saveRound(s, answered(kind, extra, payload))
      expect(await sendRoundAnswer(api(), s, 'e1')).toBe(true)
      expect(calls).toEqual([want])
      expect(loadRounds(s)).toHaveLength(0)
    }
  })
  it("the recovery file answer sends only the deposit outpoint and the role; the node learns it was generated, never the file", async () => {
    const s = store(); saveRound(s, answered('deposit', undefined, { txid: 'a', vout: 0 }))
    expect(await sendRoundAnswer(api(), s, 'e1')).toBe(true)
    expect(calls).toEqual([['recordRecoveryFile', 'e1', 'BUYER', { txid: 'a', vout: 0 }]])
    expect(loadRounds(s)).toHaveLength(0)
  })
  it("no confirmation from the node keeps the round: the screen then says 'not confirmed', never 'generated'", async () => {
    const s = store(); saveRound(s, answered('deposit', undefined, { txid: 'a', vout: 0 }))
    await expect(sendRoundAnswer(api({ recordRecoveryFile: async () => { throw new Error('x') } }), s, 'e1')).rejects.toThrow()
    expect(loadRounds(s)).toHaveLength(1)
  })
  it("nothing waiting, an unusable answer, or a refusal by the node keeps things as they are", async () => {
    const s = store()
    expect(await sendRoundAnswer(api(), s, 'e1')).toBe(false)
    saveRound(s, answered('possession', {}, { psbt: 'p' })) // the round lost its challenge: nothing usable to send (the payload itself goes whole; the node checks it)
    expect(await sendRoundAnswer(api(), s, 'e1')).toBe(false)
    saveRound(s, answered('possession', { challenge: 'ch' }, { psbt: 'p' }))
    await expect(sendRoundAnswer(api({ proveKeyPossession: async () => { throw new Error('no') } }), s, 'e1')).rejects.toThrow()
    expect(loadRounds(s)).toHaveLength(1) // kept: it can be sent again
  })
  it("every answer waiting goes in one pass; one that fails or is not usable holds back no other, and the optional recovery file goes last", async () => {
    const s = store()
    saveRound(s, answered('deposit', undefined, { txid: 'a', vout: 0 }))
    saveRound(s, answered('possession', {}, { psbt: 'p' })) // unusable: it lost its challenge
    saveRound(s, answered('policy', undefined, { publicDescriptorChecksum: 'sum' }))
    saveRound(s, answered('destination', { address: 'bcrt1q' }, { psbt: 'p' }))
    expect(await sendRoundAnswer(api(), s, 'e1')).toBe(true)
    expect(calls.map((c) => c[0])).toEqual(['confirmPolicy', 'authorizeDestination', 'recordRecoveryFile'])
    expect(loadRounds(s).map((r) => r.kind)).toEqual(['possession'])
  })
  it("the recovery file or an earlier answer failing: the others still reach the node, only the failed one stays, and the failure is told", async () => {
    const s = store()
    saveRound(s, answered('deposit', undefined, { txid: 'a', vout: 0 }))
    saveRound(s, answered('policy', undefined, { publicDescriptorChecksum: 'sum' }))
    saveRound(s, answered('destination', { address: 'bcrt1q' }, { psbt: 'p' }))
    const no = async () => { throw new Error('policy no') }
    const file = async () => { throw new Error('file no') }
    const failed: string[] = []
    await expect(sendRoundAnswer(api({ confirmPolicy: no, recordRecoveryFile: file }), s, 'e1', (r) => failed.push(r.kind))).rejects.toThrow('policy no')
    expect(calls.map((c) => c[0])).toEqual(['authorizeDestination'])
    expect(failed).toEqual(['policy', 'deposit'])
    expect(loadRounds(s).map((r) => r.kind)).toEqual(['deposit', 'policy'])
  })
  it("another escrow's answer is never sent from here", async () => {
    const s = store()
    saveRound(s, answered('policy', undefined, {}))
    expect(await sendRoundAnswer(api(), s, 'e2')).toBe(false)
    expect(calls).toHaveLength(0)
  })
})

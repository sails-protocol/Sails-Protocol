import { deriveDepositStatus, type EscrowDeposit, type EscrowDepositsRead } from '../src/lib/depositStatus'
import { setLocalePreference } from '../src/lib/locale'

const dep = (over: Partial<EscrowDeposit> = {}): EscrowDeposit => ({
  txid: 'aa'.repeat(32), vout: 0, sats: 1005000, confirmations: 1,
  classification: 'EXACT_CANDIDATE', returnable: 'NOT_APPLICABLE', review: null, ...over,
})
const read = (deposits: EscrowDeposit[], available = true): EscrowDepositsRead => ({
  source: { available, checkedAt: '2026-12-05T14:32:00Z' }, expectedSats: 1005000, requiredConfirmations: 2, deposits,
})

beforeAll(() => setLocalePreference('pt-BR'))

describe("deriveDepositStatus", () => {
  it("explorer down: says not available, never 'no deposit', and lists nothing", () => {
    const v = deriveDepositStatus(read([dep()], false), 'CREATED')
    expect(v.unavailable).toBe('A situação do depósito não está disponível agora.')
    expect(v.empty).toBeNull()
    expect(v.rows).toEqual([])
  })

  it("available and empty: says no deposit was found in the last check", () => {
    const v = deriveDepositStatus(read([]), 'CREATED')
    expect(v.empty).toMatch(/Nenhum depósito/)
    expect(v.unavailable).toBeNull()
  })

  it("BOUND reads 'confirmed' only when the escrow is FUNDS_LOCKED", () => {
    const bound = [dep({ classification: 'BOUND' })]
    expect(deriveDepositStatus(read(bound), 'FUNDS_LOCKED').rows[0]).toMatchObject({ title: 'Depósito confirmado', notes: [] })
    expect(deriveDepositStatus(read(bound), 'CREATED').rows[0]).toMatchObject({ title: 'Depósito detectado', notes: ['1 de 2 confirmações'] })
  })

  it("an exact candidate is 'detected' with its confirmations, never 'confirmed', even when FUNDS_LOCKED", () => {
    const row = deriveDepositStatus(read([dep({ confirmations: 0 })]), 'FUNDS_LOCKED').rows[0]
    expect(row.title).toBe('Depósito detectado')
    expect(row.notes).toEqual(['0 de 2 confirmações'])
  })

  it("several exact candidates: all listed, none chosen, with the note", () => {
    const v = deriveDepositStatus(read([dep(), dep({ vout: 1 })]), 'CREATED')
    expect(v.rows.map((r) => r.outpoint)).toEqual([`${'aa'.repeat(32)}:0`, `${'aa'.repeat(32)}:1`])
    expect(v.severalExact).toMatch(/Nenhum deles foi escolhido/)
    expect(deriveDepositStatus(read([dep()]), 'CREATED').severalExact).toBeNull()
  })

  it("amount mismatch shows the amount and the expected total, no confirmations", () => {
    const row = deriveDepositStatus(read([dep({ classification: 'AMOUNT_MISMATCH', sats: 1000000, confirmations: 3 })]), 'CREATED').rows[0]
    expect(row.title).toBe('O valor deste depósito não confere')
    expect(row.amount).toBe('1.000.000 sats')
    expect(row.notes).toEqual(['O valor esperado era 1.005.000 sats. Este depósito não conta para o trade.'])
  })

  it("a deposit claimed by another escrow says only that", () => {
    const row = deriveDepositStatus(read([dep({ classification: 'CLAIMED_BY_OTHER_ESCROW' })]), 'CREATED').rows[0]
    expect(row.title).toMatch(/outro trade/)
    expect(row.notes).toEqual([])
  })

  it("return path: in review beats the rest; resolution only = manual review; key-control proof = coming soon", () => {
    const mm = { classification: 'AMOUNT_MISMATCH' as const }
    const notes = (o: Partial<EscrowDeposit>) => deriveDepositStatus(read([dep({ ...mm, ...o })]), 'CREATED').rows[0].notes.slice(1)
    expect(notes({ returnable: 'RESOLUTION_ONLY' })).toEqual(['Este depósito precisa de revisão manual.'])
    expect(notes({ returnable: 'KEY_CONTROL_PROOF_REQUIRED' })).toEqual(['Devolver o depósito: em breve.'])
    expect(notes({ returnable: 'KEY_CONTROL_PROOF_REQUIRED', review: { state: 'IN_REVIEW' } })).toEqual(['Depósito em análise. Nada será movimentado enquanto isso.'])
    expect(notes({ returnable: 'NOT_APPLICABLE' })).toEqual([])
  })
})

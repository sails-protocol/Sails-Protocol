import { readFileSync } from 'fs'
import { join } from 'path'
import { deriveDepositStatus, depositsReadShown, unreadableDeposits, type EscrowDeposit, type EscrowDepositsRead } from '../src/lib/depositStatus'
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
    expect(v.checkedAt).toMatch(/^Tentativa às /)
    expect(v.empty).toBeNull()
    expect(v.rows).toEqual([])
  })

  it("available and empty: 'no deposit found' only while the escrow is CREATED", () => {
    const v = deriveDepositStatus(read([]), 'CREATED')
    expect(v.empty).toMatch(/Nenhum depósito/)
    expect(v.checkedAt).toMatch(/^Verificado às /)
    expect(v.unavailable).toBeNull()
    expect(deriveDepositStatus(read([]), 'FUNDS_LOCKED').empty).toBeNull()
  })

  it("BOUND reads 'confirmed' only when the escrow is FUNDS_LOCKED", () => {
    const bound = [dep({ classification: 'BOUND' })]
    expect(deriveDepositStatus(read(bound), 'FUNDS_LOCKED').rows[0]).toMatchObject({ title: 'Depósito confirmado', notes: [] })
    expect(deriveDepositStatus(read(bound), 'CREATED').rows[0]).toMatchObject({ title: 'Depósito detectado', notes: ['1 de 2 confirmações'] })
  })

  it("after FUNDS_LOCKED (payment, dispute, terminal) BOUND is a neutral line: never back to 'detected', not 'confirmed'", () => {
    for (const status of ['PAYMENT_PENDING', 'DISPUTED', 'COMPLETED', 'REFUNDED', 'SPLIT', 'EXPIRED'] as const) {
      expect(deriveDepositStatus(read([dep({ classification: 'BOUND', confirmations: 9 })]), status).rows[0]).toMatchObject({ title: 'Depósito vinculado a este trade', notes: [] })
    }
  })

  it("an exact candidate is 'detected' with its confirmations, never 'confirmed', even when FUNDS_LOCKED", () => {
    const row = deriveDepositStatus(read([dep({ confirmations: 0 })]), 'FUNDS_LOCKED').rows[0]
    expect(row.title).toBe('Depósito detectado')
    expect(row.notes).toEqual(['0 de 2 confirmações', 'Não vinculado a este trade.'])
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
    const row = deriveDepositStatus(read([dep({ classification: 'CLAIMED_BY_OTHER_ESCROW', returnable: 'KEY_CONTROL_PROOF_REQUIRED' })]), 'CREATED').rows[0]
    expect(row.title).toMatch(/outro trade/)
    expect(row.notes).toEqual([])
  })

  it("return path: a review beats the rest (decided shows no outcome); resolution only = no automatic return; key-control proof = not available", () => {
    const mm = { classification: 'AMOUNT_MISMATCH' as const }
    const notes = (o: Partial<EscrowDeposit>) => deriveDepositStatus(read([dep({ ...mm, ...o })]), 'CREATED').rows[0].notes.slice(1)
    expect(notes({ returnable: 'RESOLUTION_ONLY' })).toEqual(['Este depósito não tem devolução automática.'])
    expect(notes({ returnable: 'KEY_CONTROL_PROOF_REQUIRED' })).toEqual(['Devolução por esta tela: não disponível.'])
    expect(notes({ returnable: 'KEY_CONTROL_PROOF_REQUIRED', review: { state: 'DECIDED' } })).toEqual(['Análise concluída.'])
    expect(notes({ returnable: 'KEY_CONTROL_PROOF_REQUIRED', review: { state: 'IN_REVIEW' } })).toEqual(['Depósito em análise. Nada será movimentado enquanto isso.'])
    expect(notes({ returnable: 'NOT_APPLICABLE' })).toEqual([])
  })
})

describe("P-1 wiring", () => {
  it("is shown only for a MULTISIG escrow", () => {
    expect(depositsReadShown({ type: 'ARKADE' })).toBe(false)
    expect(depositsReadShown(null)).toBe(false)
    expect(depositsReadShown({ type: 'MULTISIG' })).toBe(true)
  })

  it("deposit seen, no confirmation yet: 'detected', never 'confirmed'", () => {
    const row = deriveDepositStatus(read([dep({ confirmations: 0 })]), 'CREATED').rows[0]
    expect(row.title).toBe('Depósito detectado')
    expect(row.notes[0]).toBe('0 de 2 confirmações')
    expect(row.title).not.toMatch(/confirmado/)
  })

  it("confirmed: a BOUND deposit reads 'confirmed' once the escrow is FUNDS_LOCKED", () => {
    expect(deriveDepositStatus(read([dep({ classification: 'BOUND', confirmations: 2 })]), 'FUNDS_LOCKED').rows[0].title).toBe('Depósito confirmado')
  })

  it("source unavailable (the request failed): says not available, never 'no deposit'", () => {
    const v = deriveDepositStatus(unreadableDeposits(new Date('2026-12-05T14:32:00Z')), 'CREATED')
    expect(v.unavailable).toBe('A situação do depósito não está disponível agora.')
    expect(v.empty).toBeNull()
    expect(v.rows).toEqual([])
  })
})

describe("P-1 panel on a disputed trade", () => {
  it("Trade mounts it in the action card and, when a loaded dispute skips that card, outside it", () => {
    const page = readFileSync(join(__dirname, '../src/pages/Trade.tsx'), 'utf8')
    expect(page.match(/<EscrowDepositsSection /g)).toHaveLength(2)
    expect(page).toContain("{escrowStatus === 'DISPUTED' && dispute && escrow && depositsReadShown(escrow) && <EscrowDepositsSection")
  })
})

import { deriveCurrentAction } from '../src/lib/currentAction'
import type { EscrowStatus } from '../src/types'

const STATUSES: EscrowStatus[] = ['CREATED', 'FUNDS_LOCKED', 'PAYMENT_PENDING', 'COMPLETED', 'DISPUTED', 'REFUNDED', 'EXPIRED', 'SPLIT']
const ROLES = [
  { isBuyer: false, isSeller: true },
  { isBuyer: true, isSeller: false },
  { isBuyer: false, isSeller: false },
]

// The former EscrowActions.tsx gating, verbatim.
function legacy(status: EscrowStatus, isBuyer: boolean, isSeller: boolean) {
  const primary = isSeller && status === 'CREATED' ? 'lock'
    : isBuyer && status === 'FUNDS_LOCKED' ? 'markPaymentSent'
    : isSeller && status === 'PAYMENT_PENDING' ? 'release'
    // Added 2026-12-07: the seller's expiry recovery opens the dispute itself, so no second dispute link.
    : isSeller && status === 'EXPIRED' ? 'expiryRecovery'
    : undefined
  // SPLIT added 2026-11-23: it is only reached through a dispute ruling, so a second dispute is never offered.
  const isTerminal = status === 'COMPLETED' || status === 'DISPUTED' || status === 'REFUNDED' || status === 'SPLIT'
  return { primary, canDispute: !isTerminal && (isBuyer || isSeller) && primary !== 'expiryRecovery' }
}

const all = STATUSES.flatMap((status) => ROLES.map((r) => ({ status, ...r, view: deriveCurrentAction({ status, ...r }) })))

describe('current action derivation (CTO 437)', () => {
  it('matches the former EscrowActions gating for every role x status', () => {
    for (const { status, isBuyer, isSeller, view } of all) {
      expect({ primary: view.primary?.action, canDispute: view.canDispute }).toEqual(legacy(status, isBuyer, isSeller))
    }
  })

  it('never claims payment was confirmed or verified', () => {
    for (const { view } of all) {
      const text = `${view.actorLabel} ${view.title} ${view.description} ${view.primary?.label ?? ''}`.toLowerCase()
      expect(text).not.toMatch(/confirm|verificad/)
    }
  })

  it('does not treat EXPIRED as open', () => {
    for (const r of ROLES.filter((x) => !x.isSeller)) {
      const view = deriveCurrentAction({ status: 'EXPIRED', ...r })
      expect(view.primary).toBeUndefined()
      expect(view.tone).not.toBe('action')
      expect(view.tone).not.toBe('waiting')
      expect(view.title).toMatch(/prazo/i)
    }
  })

  it('offers dispute only to trade parties and never after COMPLETED/DISPUTED/REFUNDED/SPLIT', () => {
    for (const s of ['COMPLETED', 'DISPUTED', 'REFUNDED', 'SPLIT'] as const) {
      for (const r of ROLES) expect(deriveCurrentAction({ status: s, ...r }).canDispute).toBe(false)
    }
    expect(deriveCurrentAction({ status: 'FUNDS_LOCKED', isBuyer: false, isSeller: false }).canDispute).toBe(false)
    expect(deriveCurrentAction({ status: 'FUNDS_LOCKED', isBuyer: true, isSeller: false }).canDispute).toBe(true)
  })

  it('names what is awaited when the viewer has no action', () => {
    expect(deriveCurrentAction({ status: 'CREATED', isBuyer: true, isSeller: false }).title).toBe('Aguardando o vendedor bloquear os fundos')
    expect(deriveCurrentAction({ status: 'FUNDS_LOCKED', isBuyer: false, isSeller: true }).title).toBe('Aguardando o comprador marcar o pagamento como enviado')
    expect(deriveCurrentAction({ status: 'PAYMENT_PENDING', isBuyer: true, isSeller: false }).title).toBe('Aguardando o vendedor liberar')
  })

  it('never offers a release the interface cannot complete (releaseUnavailable)', () => {
    const v = deriveCurrentAction({ status: 'PAYMENT_PENDING', isBuyer: false, isSeller: true, releaseUnavailable: true })
    expect(v.primary).toBeUndefined()
    expect(v.title).toBe('Liberação não disponível nesta interface para este tipo de escrow')
    expect(v.canDispute).toBe(true)
  })

  it('never offers "Liberar" next to a signing round this interface cannot sign (HOLD)', () => {
    for (const r of [{ isBuyer: false, isSeller: true }, { isBuyer: true, isSeller: false }]) {
      const v = deriveCurrentAction({ status: 'PAYMENT_PENDING', ...r, signingUnavailable: true })
      expect(v.tone).toBe('attention')
      expect(v.primary).toBeUndefined()
      expect(v.actorLabel).not.toMatch(/Ação necessária/)
      expect(v.canDispute).toBe(true)
    }
    expect(deriveCurrentAction({ status: 'PAYMENT_PENDING', isBuyer: false, isSeller: true }).primary?.action).toBe('release')
  })

  it('never urges a payment once the escrow deadline passed but the node has not recorded the expiry (UX-035)', () => {
    const buyer = deriveCurrentAction({ status: 'FUNDS_LOCKED', isBuyer: true, isSeller: false, deadlinePassed: true })
    expect(buyer.tone).toBe('attention')
    expect(buyer.primary).toBeUndefined()
    expect(buyer.title).toBe('Prazo do escrow encerrado')
    expect(deriveCurrentAction({ status: 'FUNDS_LOCKED', isBuyer: false, isSeller: true, deadlinePassed: true }).tone).toBe('attention')
    expect(deriveCurrentAction({ status: 'FUNDS_LOCKED', isBuyer: true, isSeller: false }).primary?.action).toBe('markPaymentSent')
  })
})

describe("the payout send and the expired deadline", () => {
  it("a closed status without a recorded transaction never reads as sent", () => {
    for (const status of ['COMPLETED', 'REFUNDED', 'SPLIT'] as const) {
      const view = deriveCurrentAction({ status, isBuyer: true, isSeller: false, send: 'unrecorded' })
      expect(view.tone).toBe('attention')
      expect(view.primary).toBeUndefined()
      expect(view.title).toMatch(/ainda não registrado/)
    }
    expect(deriveCurrentAction({ status: 'COMPLETED', isBuyer: true, isSeller: false, send: 'recorded' }).description).toMatch(/registrou a transação.*não informa/)
  })
  it("only the seller is offered the recovery of an expired escrow", () => {
    expect(deriveCurrentAction({ status: 'EXPIRED', isBuyer: false, isSeller: true }).primary?.action).toBe('expiryRecovery')
    expect(deriveCurrentAction({ status: 'EXPIRED', isBuyer: true, isSeller: false }).primary).toBeUndefined()
    expect(deriveCurrentAction({ status: 'EXPIRED', isBuyer: false, isSeller: false }).primary).toBeUndefined()
  })
})

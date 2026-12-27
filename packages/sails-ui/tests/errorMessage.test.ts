/**
 * `lib/errors.ts`'s errorMessage(): SDK 409 codes from trade admission map
 * to Portuguese copy by `code` string; anything else keeps its own message.
 * Run from the repo root like the other packages/sails-ui tests.
 */
import { errorMessage, errorDetail } from '../src/lib/errors'

class FakeSailsError extends Error {
  constructor(message: string, public readonly code: string) { super(message) }
}

describe('errorMessage', () => {
  it('maps INTENT_BOUND and AMBIGUOUS_INTENT by code', () => {
    expect(errorMessage(new FakeSailsError('Intent is bound', 'INTENT_BOUND'), 'x')).toMatch(/vinculada a um trade/)
    expect(errorMessage(new FakeSailsError('Ambiguous', 'AMBIGUOUS_INTENT'), 'x')).toMatch(/mais de um trade/)
  })

  it('maps ESCROW_CREATE_SELLER_ONLY (403 from settlement.create, CTO D7) to the buyer waiting line, never a generic error', () => {
    expect(errorMessage(new FakeSailsError('Forbidden', 'ESCROW_CREATE_SELLER_ONLY'), 'x')).toBe('Aguardando o vendedor criar o escrow')
  })

  it('translates the node refusal E25_COMMITMENT_MISSING (real 409 from settlement.create) without showing the code', () => {
    const text = errorMessage(new FakeSailsError('escrow refused: the trade has no executable commitment pair (E25_COMMITMENT_MISSING)', 'ESCROW_ERROR'), 'x')
    expect(text).toMatch(/compromisso concluído entre as partes/)
    // States only what this request did, never what happened to money elsewhere; no internal code on screen.
    expect(text).toMatch(/não criou escrow nem endereço de depósito/)
    expect(text).not.toMatch(/fundo|E25_/i)
  })

  it('keeps the message of plain local errors', () => {
    expect(errorMessage(new Error('boom'), 'x')).toBe('boom')
  })

  it("an unmapped node code shows a translated generic line, never the node's English text; the code stays in the detail", () => {
    const err = new FakeSailsError('Offer is not active', 'CONFLICT')
    expect(errorMessage(err, 'x')).toBe('Não foi possível concluir. Tente de novo.')
    expect(errorDetail(err)).toBe('CONFLICT')
    expect(errorDetail(new Error('boom'))).toBeNull()
  })

  it('falls back for non-errors and empty messages', () => {
    expect(errorMessage('nope', 'Falha')).toBe('Falha')
    expect(errorMessage(null, 'Falha')).toBe('Falha')
    expect(errorMessage(new Error(''), 'Falha')).toBe('Falha')
  })
})

describe("errorMessage: the minimum amount refusal", () => {
  class WithDetails extends Error {
    constructor(message: string, public readonly code: string, public readonly details: unknown[] = []) { super(message) }
  }
  const english = /below the current minimum|network fee/i
  it("shows the node's minimum in Portuguese and never the node's English text", () => {
    const text = errorMessage(new WithDetails('The amount is below the current minimum of 0.00016240 BTC: at the current network fee its escrow could not pay every spend within the fee limit.', 'OFFER_BELOW_MINIMUM', [{ minAmount: '0.00016240' }]), 'x')
    expect(text).toContain('0.00016240')
    expect(text).toMatch(/abaixo do mínimo atual/)
    expect(text).not.toMatch(english)
  })
  it("without a value in the refusal it states no figure", () => {
    const text = errorMessage(new WithDetails('The amount is below the current minimum of 1 BTC', 'OFFER_BELOW_MINIMUM'), 'x')
    expect(text).toMatch(/abaixo do mínimo atual\./)
    expect(text).not.toMatch(/BTC/)
  })
  it("a missing or stale network fee reading is a translated wait, not English", () => {
    for (const code of ['GEN2_FEE_ESTIMATE_UNAVAILABLE', 'GEN2_FEE_ESTIMATE_STALE', 'GEN2_FEE_RATE_ABOVE_CAP']) {
      expect(errorMessage(new WithDetails('No usable network fee estimate now', code), 'x')).toMatch(/não consegue conferir o mínimo/)
    }
  })
})

describe("errorMessage: the payment mark refused for a missing destination", () => {
  it("says which kind of action is missing, in Portuguese, never the node's text or code", () => {
    class Refusal extends Error { constructor(message: string, public readonly code: string) { super(message) } }
    const text = errorMessage(new Refusal('Both payout addresses are required before the payment can be marked', 'GEN2_PAYOUT_ADDRESSES_REQUIRED'), 'x')
    expect(text).toMatch(/endereços de recebimento/)
    expect(text).toMatch(/autorizados/)
    expect(text).not.toMatch(/GEN2_|payout addresses/i)
  })
})

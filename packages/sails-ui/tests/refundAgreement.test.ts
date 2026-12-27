import { deriveCurrentAction } from '../src/lib/currentAction'
import { t } from '../src/i18n'
import { markPaymentOpen, payGate, refundAgreement, REFUND_SELECTION } from '../src/lib/gen2Steps'

const plan = (kind: string) => ({ kind })
const role = (next: string, signed: string[] = [], pending: string[] = []) => ({ next, signed: signed.map(plan), pending: pending.map(plan) })

describe("refund by agreement is read only from the node's own answer for this role", () => {
  it("offers the ask to the seller before the payment is marked and before any plan exists", () => {
    expect(refundAgreement('FUNDS_LOCKED', 'SELLER', role('wait-for-payment'))).toBe('offer')
    expect(refundAgreement('FUNDS_LOCKED', 'SELLER', role('wait-for-other-destination'))).toBe('offer')
  })
  it("does not offer it while the seller's own destination is missing, to the buyer, or after the mark", () => {
    expect(refundAgreement('FUNDS_LOCKED', 'SELLER', role('authorize-destination'))).toBe('none')
    expect(refundAgreement('FUNDS_LOCKED', 'BUYER', role('mark-payment'))).toBe('none')
    expect(refundAgreement('PAYMENT_PENDING', 'SELLER', role('wait-for-spend'))).toBe('none')
    expect(refundAgreement('DISPUTED', 'SELLER', role('wait-for-payment'))).toBe('none')
    expect(refundAgreement('FUNDS_LOCKED', 'ARBITER_1', role('wait-for-payment'))).toBe('none')
    expect(refundAgreement('FUNDS_LOCKED', 'SELLER', undefined)).toBe('none')
  })
  it("follows the plan: waiting for my signature, or already signed", () => {
    expect(refundAgreement('FUNDS_LOCKED', 'SELLER', role('sign-spend', [], ['REFUND']))).toBe('continue')
    expect(refundAgreement('FUNDS_LOCKED', 'SELLER', role('wait-for-payment', ['REFUND']))).toBe('seller-signed')
    expect(refundAgreement('FUNDS_LOCKED', 'BUYER', role('sign-spend', [], ['REFUND']))).toBe('decide')
    expect(refundAgreement('FUNDS_LOCKED', 'BUYER', role('mark-payment', ['REFUND']))).toBe('buyer-signed')
  })
  it("a release plan is not a refund", () => {
    expect(refundAgreement('FUNDS_LOCKED', 'BUYER', role('sign-spend', [], ['RELEASE']))).toBe('none')
  })
  it("a seller who signed and then sees the payment marked has a dead request", () => {
    expect(refundAgreement('PAYMENT_PENDING', 'SELLER', role('wait-for-spend', ['REFUND']))).toBe('dead')
    expect(refundAgreement('PAYMENT_PENDING', 'BUYER', role('wait-for-spend', ['REFUND']))).toBe('none')
  })
  it("asks the node for the cooperative refund kind", () => {
    expect(REFUND_SELECTION).toEqual({ kind: 'REFUND', cooperative: true })
  })
  it("a buyer with a pending refund plan can still mark the payment; one who signed cannot", () => {
    expect(markPaymentOpen('sign-spend', 'BUYER', 'decide')).toBe(false) // hidden until the buyer chooses to follow with the payment
    expect(markPaymentOpen('sign-spend', 'BUYER', 'decide', true)).toBe(true)
    expect(markPaymentOpen('sign-spend', 'BUYER')).toBe(false)
    expect(markPaymentOpen('sign-spend', 'SELLER', 'decide')).toBe(false)
    expect(markPaymentOpen('mark-payment', 'BUYER', 'buyer-signed')).toBe(false) // the node refuses it (409): not offered
    expect(markPaymentOpen('mark-payment', 'BUYER')).toBe(true)
  })
  it("holds the buyer back from paying while an agreement is on the table", () => {
    expect(payGate('BUYER', 'FUNDS_LOCKED', 'sign-spend', 'decide')).toBe('choose') // not signed yet: both choices, no payment details
    expect(payGate('BUYER', 'FUNDS_LOCKED', 'sign-spend', 'decide', true)).toBe('open') // chose to follow and the node still allows it
    expect(payGate('BUYER', 'FUNDS_LOCKED', 'mark-payment', 'buyer-signed')).toBe('refund')
    expect(payGate('BUYER', 'FUNDS_LOCKED', 'mark-payment')).toBe('open')
    expect(payGate('SELLER', 'FUNDS_LOCKED', 'wait-for-payment', 'seller-signed')).toBe('open')
  })
})

describe("the node's refundSigning block decides, not the per-role plan lists", () => {
  const rs = (signedBy: string[], awaitingParties: string[]) => ({ kind: 'REFUND' as const, path: 'BILATERAL' as const, txid: 'aa', signedBy, awaitingParties })
  it("buyer: awaiting -> decide; signed -> buyer-signed; the seller's signature alone changes nothing for the buyer", () => {
    expect(refundAgreement('FUNDS_LOCKED', 'BUYER', role('sign-spend'), rs(['SELLER'], ['BUYER']))).toBe('decide')
    expect(refundAgreement('FUNDS_LOCKED', 'BUYER', role('mark-payment'), rs(['BUYER', 'SELLER'], []))).toBe('buyer-signed')
  })
  it("seller: awaiting -> continue; signed -> seller-signed; no plan (null) -> offer", () => {
    expect(refundAgreement('FUNDS_LOCKED', 'SELLER', role('sign-spend'), rs([], ['BUYER', 'SELLER']))).toBe('continue')
    expect(refundAgreement('FUNDS_LOCKED', 'SELLER', role('wait-for-payment'), rs(['SELLER'], ['BUYER']))).toBe('seller-signed')
    expect(refundAgreement('FUNDS_LOCKED', 'SELLER', role('wait-for-payment'), null)).toBe('offer')
  })
  it("a block that says nothing pending wins over stale per-role lists; absent block keeps the old reading", () => {
    expect(refundAgreement('FUNDS_LOCKED', 'BUYER', role('mark-payment', [], ['REFUND']), null)).toBe('none')
    expect(refundAgreement('FUNDS_LOCKED', 'BUYER', role('sign-spend', [], ['REFUND']))).toBe('decide')
  })
})

describe("after the payment mark the node sends no refundSigning, and the seller still sees the request as over", () => {
  it("PAYMENT_PENDING + the seller's own REFUND signature in its list -> dead, with the block null or absent", () => {
    expect(refundAgreement('PAYMENT_PENDING', 'SELLER', role('wait-for-spend', ['REFUND']), null)).toBe('dead')
    expect(refundAgreement('PAYMENT_PENDING', 'SELLER', role('wait-for-spend', ['REFUND']))).toBe('dead')
    expect(refundAgreement('PAYMENT_PENDING', 'SELLER', role('wait-for-spend'), null)).toBe('none')
    expect(refundAgreement('PAYMENT_PENDING', 'BUYER', role('sign-spend', ['REFUND']), null)).toBe('none')
  })
})

describe("locked funds with a refund already recorded by the node (block null, spend stored, not seen)", () => {
  // The node closes the signing once the buyer signs: refundSigning is null and the buyer's own list still holds the REFUND.
  it("the buyer who signed the refund is in 'refund', not 'other' (the seller's destination is authorized)", () => {
    const mine = role('wait-for-confirmations', ['REFUND'])
    const agreement = refundAgreement('FUNDS_LOCKED', 'BUYER', mine, null)
    expect(agreement).toBe('buyer-signed')
    expect(payGate('BUYER', 'FUNDS_LOCKED', 'wait-for-confirmations', agreement)).toBe('refund')
    expect(deriveCurrentAction({ status: 'FUNDS_LOCKED', isBuyer: true, isSeller: false, payGate: 'refund' }).title).toBe(t('escrow.action.refundRequested.title'))
  })
  it("no REFUND in the buyer's own list: nothing is deduced", () => {
    expect(refundAgreement('FUNDS_LOCKED', 'BUYER', role('wait-for-confirmations'), null)).toBe('none')
  })
  it("'other' only when the node says the other destination is missing", () => {
    expect(payGate('BUYER', 'FUNDS_LOCKED', 'wait-for-other-destination')).toBe('other')
    expect(payGate('BUYER', 'FUNDS_LOCKED', undefined)).toBe('other')
  })
  it("fails closed: only 'mark-payment' opens the payment details; an unknown next step shows none and says nothing about an address", () => {
    expect(payGate('BUYER', 'FUNDS_LOCKED', 'mark-payment')).toBe('open')
    for (const next of ['wait-for-confirmations', 'wait-for-spend', 'sign-spend', 'done', 'wait-for-payment'] as const) expect(payGate('BUYER', 'FUNDS_LOCKED', next)).toBe('wait')
    expect(deriveCurrentAction({ status: 'FUNDS_LOCKED', isBuyer: true, isSeller: false, payGate: 'wait' }).title).toBe(t('escrow.gen2.wait'))
    expect(deriveCurrentAction({ status: 'FUNDS_LOCKED', isBuyer: true, isSeller: false, payGate: 'wait' }).title).not.toBe(t('escrow.action.waitDestination.title'))
  })
  it("the seller's headline stops waiting for the payment mark once a refund spend is stored", () => {
    const before = deriveCurrentAction({ status: 'FUNDS_LOCKED', isBuyer: false, isSeller: true })
    expect(before.title).toBe(t('escrow.action.waitMarkPaid.title'))
    const after = deriveCurrentAction({ status: 'FUNDS_LOCKED', isBuyer: false, isSeller: true, refundRecorded: true })
    expect(after.title).toBe(t('escrow.gen2.wait'))
    expect(after.description).toBe('')
  })
  it("the seller with the block null and a REFUND signed stays 'seller-signed'", () => {
    expect(refundAgreement('FUNDS_LOCKED', 'SELLER', role('wait-for-payment', ['REFUND']), null)).toBe('seller-signed')
  })
})

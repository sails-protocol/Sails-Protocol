import { bindOpen, markPaymentOpen, waitsForPayment, recoveryUi, gen2View, isTerminalStatus, waitsForOtherDestination, payGate, nodeActors, type Gen2Steps } from '../src/lib/gen2Steps'

const base: Gen2Steps = { policyReady: true, funded: null, spend: null, roles: [{ role: 'BUYER', next: 'register-key' }] }
const at = (next: Gen2Steps['roles'][number]['next'], over: Partial<Gen2Steps> = {}): Gen2Steps => ({ ...base, roles: [{ role: 'BUYER', next }], ...over })

describe("gen2View", () => {
  it("after a reload there is no old request: it asks the node for a new one", () => {
    const v = gen2View(at('register-key'), 'BUYER', null, 100)
    expect([v.action, v.offerNewRequest, v.offerReopenSigner, v.awaitingSignature]).toEqual(['open-signer', true, false, null])
  })
  it("a valid pending request can be reopened or answered by file; an expired one asks for a new request", () => {
    const ok = gen2View(at('prove-possession'), 'BUYER', { digest: 'd', expiresAt: 200 }, 100)
    expect([ok.offerReopenSigner, ok.offerFileResponse, ok.offerNewRequest]).toEqual([true, true, false])
    const old = gen2View(at('prove-possession'), 'BUYER', { digest: 'd', expiresAt: 100 }, 100)
    expect([old.awaitingSignature?.expired, old.offerReopenSigner, old.offerNewRequest]).toEqual([true, false, true])
  })
  it("never offers the release when one already exists", () => {
    expect(gen2View(at('sign-spend', { funded: { txid: 'a', vout: 0 } }), 'BUYER', null, 0).offerRelease).toBe(true)
    const v = gen2View(at('wait-for-confirmations', { funded: { txid: 'a', vout: 0 }, spend: { txid: 'b', seen: true } }), 'BUYER', null, 0)
    expect([v.offerRelease, v.release, v.txids.release]).toEqual([false, 'sent', 'b'])
    // stored but not seen: still no second release offered, and never worded as sent
    const stored = gen2View(at('wait-for-confirmations', { funded: { txid: 'a', vout: 0 }, spend: { txid: 'b' } }), 'BUYER', null, 0)
    expect([stored.offerRelease, stored.release]).toEqual([false, 'recorded'])
  })
  it("a spend of a refunded or disputed escrow is never worded as a release", () => {
    for (const status of ['REFUNDED', 'DISPUTED', 'SPLIT']) {
      const v = gen2View(at('wait-for-confirmations', { status, funded: { txid: 'a', vout: 0 }, spend: { txid: 'b' }, release: { state: 'broadcast', txid: 'b', confirmations: 1, required: 3 } }), 'BUYER', null, 0)
      expect([v.release, v.releaseProgress]).toEqual(['none', null])
    }
    expect(gen2View(at('wait-for-confirmations', { status: 'PAYMENT_PENDING', funded: { txid: 'a', vout: 0 }, spend: { txid: 'b', seen: true } }), 'BUYER', null, 0).release).toBe('sent')
  })
  it("a deposit is only 'confirmed' with a real confirmation count", () => {
    const f = { funded: { txid: 'a', vout: 0 } }
    expect(gen2View(at('wait-for-funding', f), 'BUYER', null, 0).deposit).toBe('unknown')
    expect(gen2View(at('wait-for-funding', { ...f, depositChain: { confirmations: null, required: 1 } }), 'BUYER', null, 0).deposit).toBe('unknown')
    expect(gen2View(at('wait-for-funding', { ...f, depositChain: { confirmations: 0, required: 1 } }), 'BUYER', null, 0).deposit).toBe('seen')
    expect(gen2View(at('wait-for-funding', { ...f, depositChain: { confirmations: 1, required: 1 } }), 'BUYER', null, 0).deposit).toBe('confirmed')
    expect(gen2View(base, 'BUYER', null, 0).deposit).toBe('none')
  })
  it("the tentative release field wins: broadcast hides the release, confirmed needs the node's count", () => {
    const f = { funded: { txid: 'a', vout: 0 } }
    const b = gen2View(at('sign-spend', { ...f, release: { state: 'broadcast', txid: 'r', confirmations: 0, required: 1 } }), 'BUYER', null, 0)
    expect([b.offerRelease, b.release, b.txids.release]).toEqual([false, 'recorded', 'r']) // stored for sending: the node has not seen it
    const c = gen2View(at('wait-for-confirmations', { ...f, spend: { txid: 'r' }, release: { state: 'confirmed', txid: 'r', confirmations: 1, required: 1 } }), 'BUYER', null, 0)
    expect(c.release).toBe('confirmed')
  })
  it("an unavailable explorer is not an error, and a reorg can take 'confirmed' back", () => {
    const f = { funded: { txid: 'a', vout: 0 } }
    const none = gen2View(at('wait-for-funding', { ...f, depositChain: { confirmations: null, required: 1 } }), 'BUYER', null, 0)
    expect([none.deposit, none.chainCheckUnavailable]).toEqual(['unknown', true])
    const up = gen2View(at('wait-for-funding', { ...f, depositChain: { confirmations: 2, required: 1 } }), 'BUYER', null, 0)
    const down = gen2View(at('wait-for-funding', { ...f, depositChain: { confirmations: 0, required: 1 } }), 'BUYER', null, 0)
    expect([up.deposit, down.deposit, down.chainCheckUnavailable]).toEqual(['confirmed', 'seen', false])
    expect(gen2View(at('wait-for-funding', { ...f, depositChain: null }), 'BUYER', null, 0).deposit).toBe('unknown')
  })
  it("done means release confirmed and nothing left to do", () => {
    const v = gen2View(at('done', { funded: { txid: 'a', vout: 0 }, spend: { txid: 'b' } }), 'BUYER', null, 0)
    expect([v.action, v.release, v.offerNewRequest]).toEqual(['none', 'confirmed', false])
  })
})

import { RELEASE_SELECTION, releaseIsFinal, spendStepOpen } from '../src/lib/gen2Steps'
describe("gen2 spend step and final state", () => {
  it("asks for the release plan only after the release started and before this role signed", () => {
    expect(spendStepOpen('PAYMENT_PENDING', 'wait-for-spend', 0)).toBe(true)
    expect(spendStepOpen('PAYMENT_PENDING', 'wait-for-spend', 1)).toBe(false)
    expect(spendStepOpen('FUNDS_LOCKED', 'wait-for-spend', 0)).toBe(false)
    expect(spendStepOpen('PAYMENT_PENDING', 'sign-spend', 0)).toBe(false)
  })
  it("the release selection names the kind", () => { expect(RELEASE_SELECTION).toEqual({ kind: 'RELEASE', cooperative: true }) })
  it("a confirmed release is the final state", () => {
    const steps = { policyReady: true, funded: { txid: 't', vout: 0 }, spend: { txid: 'r', seen: true }, roles: [{ role: 'BUYER', next: 'wait-for-confirmations' as const }], release: { state: 'confirmed' as const, txid: 'r', confirmations: 1, required: 1 } }
    expect(releaseIsFinal(gen2View(steps, 'BUYER', null, 0))).toBe(true)
    expect(releaseIsFinal(gen2View({ ...steps, release: { ...steps.release, state: 'broadcast' } }, 'BUYER', null, 0))).toBe(false)
  })
})

import { roundObsolete } from '../src/lib/gen2Steps'
describe("a repeated return", () => {
  it("is done when the node is past the step, a failure while it still waits for it", () => {
    expect(roundObsolete('possession', 'confirm-descriptor')).toBe(true)
    expect(roundObsolete('possession', 'prove-possession')).toBe(false)
    expect(roundObsolete('spend', 'wait-for-spend')).toBe(false)
    expect(roundObsolete('deposit', 'authorize-destination')).toBe(false)
  })
})

describe("release is complete only when the node closed the escrow", () => {
  const rel = (status: string, state: 'broadcast' | 'confirmed', confirmations: number | null): Gen2Steps => ({ status, policyReady: true, funded: { txid: 't', vout: 0 }, spend: { txid: 'r', seen: true }, roles: [{ role: 'BUYER', next: 'wait-for-confirmations' }], release: { state, txid: 'r', confirmations, required: 3 } })
  it("1 of 3 is sent and waiting, not complete", () => {
    const v = gen2View(rel('PAYMENT_PENDING', 'confirmed', 1), 'BUYER', null, 0)
    expect(v.release).toBe('sent'); expect(v.releaseProgress).toEqual({ confirmations: 1, required: 3 })
  })
  it("complete once the escrow is COMPLETED", () => {
    const v = gen2View(rel('COMPLETED', 'confirmed', 3), 'BUYER', null, 0)
    expect(v.release).toBe('confirmed'); expect(v.releaseProgress).toBeNull()
  })
  it("a network that cannot be read is not an error and shows no count", () => {
    const v = gen2View(rel('PAYMENT_PENDING', 'broadcast', null), 'BUYER', null, 0)
    expect(v.release).toBe('sent'); expect(v.releaseProgress).toBeNull(); expect(v.chainCheckUnavailable).toBe(true)
  })
})

describe("gen2 steps, provisional new steps", () => {
  const dep = { address: 'bcrt1p', amount: '0.00100000', asset: 'BTC' }
  const withNext = (next: Gen2Steps['roles'][number]['next'], over: Partial<Gen2Steps> = {}, rf?: 'generated' | 'not-generated'): Gen2Steps =>
    ({ policyReady: true, deposit: dep, funded: null, spend: null, roles: [{ role: 'BUYER', next, recoveryFile: rf }], ...over })
  it("shows where and how much to deposit only while nothing is bound", () => {
    const sel = (n: Gen2Steps['roles'][number]['next']) => ({ ...withNext(n), roles: [{ role: 'SELLER', next: n }] })
    expect(gen2View(sel('wait-for-funding'), 'SELLER', null, 0).depositTo).toEqual(dep)
    expect(gen2View(sel('bind-deposit'), 'SELLER', null, 0).depositTo).toEqual(dep)
    expect(gen2View(withNext('wait-for-funding'), 'BUYER', null, 0).depositTo).toBeNull()
    expect(gen2View({ ...sel('wait-for-funding'), deposit: { ...dep, asset: 'LBTC' } }, 'SELLER', null, 0).depositTo).toBeNull()
    expect(gen2View({ ...withNext('authorize-destination', { funded: { txid: 't', vout: 0 } }), roles: [{ role: 'SELLER', next: 'authorize-destination' }] }, 'SELLER', null, 0).depositTo).toBeNull()
    expect(gen2View(withNext('wait-for-funding', { deposit: null }), 'BUYER', null, 0).depositTo).toBeNull()
  })
  it("recovery: generated only on the signer's confirmation; not confirmed never blocks the next step", () => {
    const f = { funded: { txid: 't', vout: 0 } }
    expect(gen2View(withNext('authorize-destination', f, 'generated'), 'BUYER', null, 0).recovery).toBe('generated')
    const nc = gen2View(withNext('authorize-destination', f, 'not-generated'), 'BUYER', null, 0)
    expect(nc.recovery).toBe('notConfirmed'); expect(nc.action).toBe('open-signer')
    expect(gen2View(withNext('wait-for-funding', {}, 'not-generated'), 'BUYER', null, 0).recovery).toBe('none')
  })
  it("bind-deposit, mark-payment and wait-for-payment are not signer steps", () => {
    for (const n of ['bind-deposit', 'mark-payment', 'wait-for-payment'] as const) expect(gen2View(withNext(n), 'BUYER', null, 0).action).toBe('wait')
  })
})

describe("gen2 recovery file is recommended, never blocking", () => {
  it("prompts once, right before the destination, while generation is unconfirmed", () => {
    expect(recoveryUi('notConfirmed', 'authorize-destination', false)).toBe('prompt')
  })
  it("'Do it later' never brings the prompt back", () => {
    expect(recoveryUi('notConfirmed', 'authorize-destination', true)).toBe('regenerate')
    expect(recoveryUi('notConfirmed', 'mark-payment', false)).toBe('regenerate')
  })
  it("regenerate stays available when generated or later", () => {
    expect(recoveryUi('generated', 'authorize-destination', false)).toBe('regenerate')
    expect(recoveryUi('notConfirmed', 'sign-spend', false)).toBe('regenerate')
  })
  it("nothing before the deposit is bound; a missing recoveryFile is 'not confirmed', never 'generated'", () => {
    expect(recoveryUi('none', 'wait-for-funding', false)).toBe('none')
    const bound = { policyReady: true, funded: { txid: 't', vout: 0 }, spend: null, roles: [{ role: 'BUYER', next: 'authorize-destination' as const }] }
    expect(gen2View(bound, 'BUYER', null, 0).recovery).toBe('notConfirmed')
  })
})

describe("gen2 panel roles", () => {
  it("only the seller binds the deposit, only the buyer marks the payment, the seller waits for it", () => {
    expect(bindOpen('bind-deposit', 'SELLER')).toBe(true); expect(bindOpen('bind-deposit', 'BUYER')).toBe(false)
    expect(markPaymentOpen('mark-payment', 'BUYER')).toBe(true); expect(markPaymentOpen('mark-payment', 'SELLER')).toBe(false)
    expect(waitsForPayment('wait-for-payment', 'SELLER')).toBe(true); expect(waitsForPayment('wait-for-payment', 'BUYER')).toBe(false)
  })
  it("waiting for the other destination is a wait, not a signer step", () => {
    expect(gen2View(withNextSimple('wait-for-other-destination'), 'BUYER', null, 0).action).toBe('wait')
  })
})
describe("the same terminal payload gives the same outcome to both roles", () => {
  const both = (status: string, state: 'broadcast' | 'confirmed', confirmations: number): Gen2Steps => ({ status, policyReady: true, funded: { txid: 't', vout: 0 }, spend: { txid: 'r', seen: true }, roles: [{ role: 'BUYER', next: 'wait-for-confirmations' }, { role: 'SELLER', next: 'wait-for-confirmations' }], release: { state, txid: 'r', confirmations, required: 3 } })
  const outcome = (steps: Gen2Steps, role: 'BUYER' | 'SELLER') => { const v = gen2View(steps, role, null, 0); return [v.release, v.releaseProgress, v.releaseFinalizing] }
  it("buyer and seller read the same label for a closed escrow", () => {
    expect(outcome(both('COMPLETED', 'confirmed', 3), 'BUYER')).toEqual(outcome(both('COMPLETED', 'confirmed', 3), 'SELLER'))
    expect(outcome(both('COMPLETED', 'confirmed', 3), 'BUYER')).toEqual(['confirmed', null, false])
  })
  it("3 of 3 before the node closes the escrow is 'finalizing' for both roles, never closed", () => {
    for (const role of ['BUYER', 'SELLER'] as const) expect(outcome(both('PAYMENT_PENDING', 'confirmed', 3), role)).toEqual(['sent', { confirmations: 3, required: 3 }, true])
  })
  it("fewer confirmations than required is not 'finalizing'", () => {
    expect(gen2View(both('PAYMENT_PENDING', 'confirmed', 2), 'SELLER', null, 0).releaseFinalizing).toBe(false)
  })
  it("every closing status counts as terminal, an open one does not", () => {
    for (const s of ['COMPLETED', 'REFUNDED', 'SPLIT']) expect(isTerminalStatus(s)).toBe(true)
    for (const s of ['FUNDS_LOCKED', 'PAYMENT_PENDING', 'DISPUTED', undefined]) expect(isTerminalStatus(s)).toBe(false)
  })
})
describe("the payment mark depends only on the node's next step, never on the recovery file", () => {
  it("waiting for the other destination is named, and does not open the payment mark", () => {
    expect(waitsForOtherDestination('wait-for-other-destination')).toBe(true)
    expect(waitsForOtherDestination('mark-payment')).toBe(false)
    expect(markPaymentOpen('wait-for-other-destination', 'BUYER')).toBe(false)
  })
  it("the payment mark opens for the buyer when the node says so, whatever the recovery file state", () => {
    expect(markPaymentOpen('mark-payment', 'BUYER')).toBe(true)
    for (const recovery of ['none', 'notConfirmed', 'generated'] as const) {
      expect(markPaymentOpen('mark-payment', 'BUYER')).toBe(true)
      expect(recoveryUi(recovery, 'mark-payment', false)).not.toBe('prompt')
    }
  })
})
describe("payGate follows the node's own next step for the buyer", () => {
  it("is open when the node says to mark the payment, whatever else is going on", () => {
    expect(payGate('BUYER', 'FUNDS_LOCKED', 'mark-payment')).toBe('open')
  })
  it("names whose destination is missing before that", () => {
    expect(payGate('BUYER', 'FUNDS_LOCKED', 'authorize-destination')).toBe('mine')
    expect(payGate('BUYER', 'FUNDS_LOCKED', 'wait-for-other-destination')).toBe('other')
    expect(payGate('BUYER', 'FUNDS_LOCKED', undefined)).toBe('other')
  })
  it("never holds back the seller, nor a buyer past the locked state", () => {
    expect(payGate('SELLER', 'FUNDS_LOCKED', 'wait-for-other-destination')).toBe('open')
    for (const s of ['PAYMENT_PENDING', 'COMPLETED', 'DISPUTED', 'REFUNDED']) expect(payGate('BUYER', s, 'wait-for-other-destination')).toBe('open')
  })
})
describe("nodeActors lists only the parties the node asks to act", () => {
  it("names the roles whose next step is an action, and never the ones that wait", () => {
    expect(nodeActors([{ role: 'BUYER', next: 'sign-spend' }, { role: 'SELLER', next: 'wait-for-spend' }])).toEqual(['buyer'])
    expect(nodeActors([{ role: 'BUYER', next: 'sign-spend' }, { role: 'SELLER', next: 'sign-spend' }])).toEqual(['buyer', 'seller'])
    expect(nodeActors([{ role: 'BUYER', next: 'wait-for-other-destination' }, { role: 'SELLER', next: 'done' }, { role: 'ARBITER_1', next: 'sign-spend' }])).toEqual([])
  })
})
function withNextSimple(next: Gen2Steps['roles'][number]['next']): Gen2Steps {
  return { policyReady: true, funded: { txid: 't', vout: 0 }, spend: null, roles: [{ role: 'BUYER', next }] }
}

import { signedSpendCount, spendSelection, REFUND_SELECTION } from '../src/lib/gen2Steps'
describe("the node asks this role to request the spend (real GET steps shapes)", () => {
  it("request-spend opens the step whatever the status and whatever was signed before", () => {
    expect(spendStepOpen('PAYMENT_PENDING', 'request-spend', 0)).toBe(true)
    expect(spendStepOpen('DISPUTED', 'request-spend', 0)).toBe(true)
  })
  it("a refund signed before the payment was marked does not count as a signed spend", () => {
    const dead = [{ kind: 'REFUND', path: 'BILATERAL', txid: 'a' }]
    expect(signedSpendCount(dead)).toBe(0)
    expect(signedSpendCount([...dead, { kind: 'RELEASE', path: 'BILATERAL', txid: 'b' }])).toBe(1)
    // the seller of the B scenario: payment marked, dead refund signed, the node says request-spend
    expect(spendStepOpen('PAYMENT_PENDING', 'request-spend', signedSpendCount(dead))).toBe(true)
  })
  it("an older node that says wait-for-spend keeps the previous rule, now ignoring the dead refund", () => {
    expect(spendStepOpen('PAYMENT_PENDING', 'wait-for-spend', signedSpendCount([{ kind: 'REFUND' }]))).toBe(true)
    expect(spendStepOpen('PAYMENT_PENDING', 'wait-for-spend', signedSpendCount([{ kind: 'RELEASE' }]))).toBe(false)
  })
  it("nobody else is asked: the buyer waits, and a role with a plan to sign signs it", () => {
    expect(spendStepOpen('PAYMENT_PENDING', 'sign-spend', 0)).toBe(false)
    expect(spendStepOpen('DISPUTED', 'wait-for-spend', 0)).toBe(false)
  })
  it("the cooperative release names its kind; a ruling's spend names only its kind, so the loser's signature is never required", () => {
    expect(spendSelection(undefined)).toEqual({ kind: 'RELEASE', cooperative: true })
    expect(spendSelection({ kind: 'RELEASE', path: 'BILATERAL' })).toEqual({ kind: 'RELEASE', cooperative: true })
    expect(spendSelection({ kind: 'REFUND', path: 'BILATERAL' })).toEqual({ ...REFUND_SELECTION })
    expect(spendSelection({ kind: 'RELEASE', path: 'BUYER_WITH_QUORUM' })).toStrictEqual({ kind: 'RELEASE' })
    expect(spendSelection({ kind: 'REFUND', path: 'SELLER_WITH_QUORUM' })).toStrictEqual({ kind: 'REFUND' })
  })
})

import { t } from '../src/i18n'
describe("a refund or ruling spend on the network is said, with its txid, not hidden behind 'waiting'", () => {
  const base = { policyReady: true, funded: { txid: 'f', vout: 0 }, roles: [{ role: 'SELLER', next: 'wait-for-confirmations' as const, signed: [], pending: [] }] }
  it("the refund by agreement (escrow still locked) shows 'refund sent' with the txid and the count", () => {
    const steps = { ...base, status: 'FUNDS_LOCKED', spend: { txid: 'abc', seen: true }, release: { state: 'broadcast' as const, txid: 'abc', confirmations: 1, required: 3 } }
    const v = gen2View(steps as never, 'SELLER', null, 0)
    expect([v.otherSpend, v.release, v.txids.release, v.otherSpendProgress]).toEqual(['refund', 'none', 'abc', { confirmations: 1, required: 3 }])
  })
  it("a ruling's spend (disputed) is a neutral 'transaction sent'", () => {
    const v = gen2View({ ...base, status: 'DISPUTED', spend: { txid: 'abc', seen: true } } as never, 'SELLER', null, 0)
    expect([v.otherSpend, v.txids.release]).toEqual(['other', 'abc'])
  })
  it("the cooperative release keeps its own text, a closed escrow says nothing extra, no spend says nothing", () => {
    expect(gen2View({ ...base, status: 'PAYMENT_PENDING', spend: { txid: 'abc' } } as never, 'SELLER', null, 0).otherSpend).toBe('none')
    expect(gen2View({ ...base, status: 'REFUNDED', spend: { txid: 'abc' } } as never, 'SELLER', null, 0).otherSpend).toBe('none')
    expect(gen2View({ ...base, status: 'FUNDS_LOCKED', spend: null } as never, 'SELLER', null, 0).otherSpend).toBe('none')
  })
  it("the texts exist and fill the count", () => {
    expect(t('escrow.gen2.refundSent')).toBe('Devolução enviada à rede.')
    expect(t('escrow.gen2.refundSentProgress', { n: 1, required: 3 })).toBe('Devolução enviada. Aguardando confirmações (1 de 3).')
    expect(t('escrow.gen2.spendSent')).toBe('Transação enviada à rede.')
  })
})

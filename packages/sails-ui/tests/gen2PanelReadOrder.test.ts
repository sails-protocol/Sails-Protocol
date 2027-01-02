/**
 * The REAL Gen-2 panel of the buyer while its reads of the steps end in another order, fail, or follow an answer from the signer:
 * the payment is offered only on the node's last answer.
 */
import { late, openScreen, type Screen } from './helpers/screen'
import { loadRounds, saveRound, type StoredRound } from '../src/lib/gen2Return'

const getSteps = jest.fn<Promise<unknown>, [string]>()
const submitSpend = jest.fn<Promise<unknown>, unknown[]>()
const authorizeDestination = jest.fn<Promise<unknown>, unknown[]>()
const recordRecoveryFile = jest.fn<Promise<unknown>, unknown[]>()
let s: Screen
let Panel: unknown
let REFRESH_MS: number
let t: (key: string) => string
const gates: string[] = []

const refund = (signedBy: string[]) => ({ kind: 'REFUND', path: 'BILATERAL', txid: 'b'.repeat(64), signedBy, awaitingParties: ['SELLER', 'BUYER'].filter((r) => !signedBy.includes(r)) })
const steps = (next: string, patch: Record<string, unknown> = {}) => ({
  status: 'FUNDS_LOCKED', policyReady: true, deposit: null, depositRefusal: null, depositMismatch: null, depositObserved: null,
  funded: { txid: 'a'.repeat(64), vout: 0 }, depositChain: { confirmations: 3, required: 1 }, spend: null, refundSigning: null,
  allowed: { canPay: true, canMark: true, canDispute: true },
  roles: [{ role: 'SELLER', next: 'wait-for-payment', signed: [], pending: [] }, { role: 'BUYER', next, signed: [], pending: [] }], ...patch,
})
const PAY = () => steps('mark-payment')
const DECIDE = () => steps('sign-spend', { refundSigning: refund(['SELLER']) })
const SIGNED = () => steps('wait-for-spend', { refundSigning: refund(['SELLER', 'BUYER']), allowed: { canPay: false, canMark: false, canDispute: true } })
const round = (kind: StoredRound['kind'], extra?: StoredRound['extra']): StoredRound => ({
  kind, tradeId: 't1', role: 'BUYER', extra,
  request: { envelope: 1, chain: 'bitcoin', network: 'regtest', escrowId: 'e1', roundId: `r-${kind}`, operation: 'x', payloadVersion: 3, payload: {}, expiresAt: '2030-01-01T00:00:00Z' } as never,
  answer: { envelope: 1, escrowId: 'e1', requestDigest: 'd', status: 'signed', payload: { psbt: 'p' } } as never,
})
const mount = (props: Record<string, unknown> = {}) => s.render(Panel, { tradeId: 't1', escrowId: 'e1', role: 'BUYER', partiesPaid: false, escrowStatus: 'FUNDS_LOCKED', onPayGate, onMarkPaid, ...props })
const onPayGate = (gate: string) => { gates.push(gate) }
const onMarkPaid = () => undefined
const gate = () => gates[gates.length - 1]
const timer = () => s.act(async () => { s.timers.filter((x) => x.ms === REFRESH_MS).pop()!.fn() })
const click = (key: string) => s.act(async () => { s.button(t(key))!.click() })
const MARK = 'escrow.action.markPaid.label'
const PAY_ACTION = 'escrow.refund.decide.payAction'
const UNREAD = 'escrow.gen2.checkUnavailable'
const PAID = 'escrow.gen2.checkUnavailable.paid'

beforeAll(() => {
  s = openScreen({ 'lib/sailsClient.ts': { sailsClient: { settlement: { getSteps, gen2: { submitSpend, authorizeDestination, recordRecoveryFile } } } } })
  const panel = s.load('components/trade/Gen2EscrowPanel.tsx')
  Panel = panel.Gen2EscrowPanel
  REFRESH_MS = panel.REFRESH_MS as number
  t = s.load('i18n/index.ts').t as typeof t
})
beforeEach(() => { getSteps.mockReset(); submitSpend.mockReset().mockResolvedValue({}); authorizeDestination.mockReset().mockResolvedValue({}); recordRecoveryFile.mockReset().mockResolvedValue({}); gates.length = 0; s.win.sessionStorage.clear() })
afterEach(() => s.unmount())
afterAll(() => { s.win.close() })

describe('reads of the steps that end in another order', () => {
  it('an older answer that arrives last does not offer the payment again after the refund was signed', async () => {
    getSteps.mockResolvedValue(PAY())
    await mount()
    expect(gate()).toBe('open')
    expect(s.button(t(MARK))).toBeDefined()
    const old = late<unknown>()
    getSteps.mockReturnValueOnce(old.promise)
    await timer()
    getSteps.mockResolvedValue(SIGNED())
    await click('escrow.gen2.refresh')
    expect(gate()).toBe('refund')
    await s.act(async () => { old.answer(PAY()) })
    expect(gate()).toBe('refund')
    expect(s.button(t(MARK))).toBeUndefined()
  })
  it('an older read that fails last does not mark the newer answer as failed, nor say so', async () => {
    getSteps.mockResolvedValue(PAY())
    await mount()
    const old = late<unknown>()
    getSteps.mockReturnValueOnce(old.promise)
    await click('escrow.gen2.refresh')
    await timer()
    await s.act(async () => { old.fail() })
    expect(gate()).toBe('open')
    expect(s.button(t(MARK))).toBeDefined()
    expect(s.text()).not.toContain(t('escrow.gen2.checkUnavailable'))
  })
  it('an older answer does not clear the failure of a newer read', async () => {
    getSteps.mockResolvedValue(PAY())
    await mount()
    const old = late<unknown>()
    getSteps.mockReturnValueOnce(old.promise)
    await timer()
    getSteps.mockRejectedValueOnce(new Error('unreachable'))
    await click('escrow.gen2.refresh')
    await s.act(async () => { old.answer(PAY()) })
    expect(gate()).toBe('blocked')
  })
  it('a slow read is still used while a later one has not ended', async () => {
    getSteps.mockResolvedValue(PAY())
    await mount()
    const [first, second] = [late<unknown>(), late<unknown>()]
    getSteps.mockReturnValueOnce(first.promise).mockReturnValueOnce(second.promise)
    await timer()
    await click('escrow.gen2.refresh')
    await s.act(async () => { first.answer(SIGNED()) })
    expect(gate()).toBe('refund')
    await s.act(async () => { second.answer(SIGNED()) })
    expect(gate()).toBe('refund')
  })
  it('"follow with the payment" never rests on an answer that was set aside', async () => {
    getSteps.mockResolvedValue(DECIDE())
    await mount()
    expect(gate()).toBe('choose')
    const old = late<unknown>()
    getSteps.mockReturnValueOnce(old.promise)
    await click(PAY_ACTION)
    getSteps.mockResolvedValue(SIGNED())
    await timer()
    expect(gate()).toBe('refund')
    const calls = getSteps.mock.calls.length
    await s.act(async () => { old.answer(DECIDE()) })
    expect(getSteps).toHaveBeenCalledTimes(calls + 1)
    expect(gate()).toBe('refund')
    getSteps.mockResolvedValue(DECIDE())
    await timer()
    expect(gate()).toBe('choose') // the choice was not taken on the old answer
  })
  it('the page and the steps disagree about the locked funds: nobody is told to pay until they agree', async () => {
    getSteps.mockResolvedValue({ ...PAY(), status: 'CREATED' })
    await mount({ escrowStatus: 'CREATED' })
    getSteps.mockReturnValue(late<unknown>().promise)
    await mount({ escrowStatus: 'FUNDS_LOCKED' })
    expect(gate()).toBe('wait')
  })
})

describe('the read of the steps failed after the deposit', () => {
  it('closes the payment and the mark, says why, and opens them again with a new answer', async () => {
    getSteps.mockResolvedValue(PAY())
    await mount()
    expect(gate()).toBe('open')
    getSteps.mockRejectedValue(new Error('unreachable'))
    await timer()
    expect(gate()).toBe('blocked')
    expect(s.button(t(MARK))).toBeUndefined()
    expect(s.text()).toContain(t('escrow.gen2.checkUnavailable'))
    getSteps.mockResolvedValue(PAY())
    await timer()
    expect(gate()).toBe('open')
    expect(s.button(t(MARK))).toBeDefined()
    expect(s.text()).not.toContain(t('escrow.gen2.checkUnavailable'))
  })
  it('the first read of all failing never opens it either', async () => {
    getSteps.mockRejectedValue(new Error('unreachable'))
    await mount()
    expect(gate()).toBe('blocked')
  })
  it('a payment window that ended while the node could not be read stays closed when it answers', async () => {
    getSteps.mockResolvedValue(PAY())
    await mount()
    getSteps.mockRejectedValue(new Error('unreachable'))
    await timer()
    getSteps.mockResolvedValue(steps('mark-payment', { allowed: { canPay: false, canMark: true, canDispute: true } }))
    await timer()
    expect(gates).toEqual(['open', 'blocked', 'hold'])
  })
  it('a missing destination, and the seller, keep what they had', async () => {
    getSteps.mockResolvedValue(steps('authorize-destination'))
    await mount()
    getSteps.mockRejectedValue(new Error('unreachable'))
    await timer()
    expect(gate()).toBe('mine')
    await s.unmount(); gates.length = 0
    getSteps.mockResolvedValue(PAY())
    await mount({ role: 'SELLER' })
    getSteps.mockRejectedValue(new Error('unreachable'))
    await timer()
    expect(gate()).toBe('open') // not the buyer's gate: it never holds the seller back
  })
})

describe('a buyer who may have paid already, while the mark is closed', () => {
  const unreachable = async () => { getSteps.mockRejectedValue(new Error('unreachable')); await timer() }
  it('reads not to pay again when the read fails, once, and no longer when the node answers', async () => {
    getSteps.mockResolvedValue(PAY())
    await mount()
    expect(s.text()).not.toContain(t(PAID))
    await unreachable()
    expect(s.text().split(t(PAID))).toHaveLength(2)
    expect(s.text().split(t(UNREAD))).toHaveLength(2)
    await click('escrow.gen2.refresh') // the button says it too: still one notice
    expect(s.text().split(t(UNREAD))).toHaveLength(2)
    getSteps.mockResolvedValue(PAY())
    await timer()
    expect(s.text()).not.toContain(t(PAID))
  })
  it('also when no read worked at all', async () => {
    getSteps.mockRejectedValue(new Error('unreachable'))
    await mount()
    expect(s.text().split(t(PAID))).toHaveLength(2)
    expect(s.text().split(t(UNREAD))).toHaveLength(2)
  })
  it('not where there was no mark to close: the node refuses it, another step, the seller, another status of the page', async () => {
    for (const [answer, props] of [
      [steps('mark-payment', { allowed: { canPay: false, canMark: false, canDispute: true } }), {}],
      [steps('authorize-destination'), {}], [SIGNED(), {}], [PAY(), { role: 'SELLER' }],
    ] as const) {
      getSteps.mockResolvedValue(answer)
      await mount(props)
      await unreachable()
      expect(s.text()).not.toContain(t(PAID))
      await s.unmount()
    }
    getSteps.mockRejectedValue(new Error('unreachable'))
    for (const props of [{ role: 'SELLER' }, { escrowStatus: 'PAYMENT_PENDING' }, { escrowStatus: 'DISPUTED' }]) {
      await mount(props)
      expect(s.text()).not.toContain(t(PAID))
      await s.unmount()
    }
  })
})

describe('back from the signer with the refund signed', () => {
  const back = () => saveRound(s.win.sessionStorage, round('spend', { selection: {} }))
  const HELD = { allowed: { canPay: false, canMark: true, canDispute: true } }
  it('the mark is closed too while the signed refund waits, also when only the mark was still open', async () => {
    getSteps.mockResolvedValue({ ...DECIDE(), ...HELD })
    await mount()
    expect(s.button(t(MARK))).toBeDefined() // nothing signed: the node takes the mark
    await s.unmount()
    back()
    submitSpend.mockRejectedValue(Object.assign(new Error('lost'), { code: 'TRANSPORT_ERROR' }))
    await mount()
    expect(loadRounds(s.win.sessionStorage)).toHaveLength(1)
    expect(s.button(t(MARK))).toBeUndefined()
    expect(gate()).toBe('blocked')
  })
  it('a visit to the signer that brought no answer closes nothing', async () => {
    const asked = { ...round('spend', { selection: {} }), answer: undefined }
    for (const [answer, expected, button] of [[PAY(), 'open', MARK], [DECIDE(), 'choose', PAY_ACTION], [{ ...DECIDE(), ...HELD }, 'hold', MARK]] as const) {
      saveRound(s.win.sessionStorage, asked)
      getSteps.mockResolvedValue(answer)
      await mount()
      expect(loadRounds(s.win.sessionStorage)).toHaveLength(1)
      expect(gate()).toBe(expected)
      expect(s.button(t(button))).toBeDefined()
      expect(submitSpend).not.toHaveBeenCalled()
      await s.unmount()
    }
  })
  it('while the signed refund waits, a failed read does not speak of a mark, with or without an earlier read', async () => {
    submitSpend.mockRejectedValue(Object.assign(new Error('lost'), { code: 'TRANSPORT_ERROR' }))
    for (const first of [{ ...DECIDE(), ...HELD }, null]) {
      back()
      if (first) getSteps.mockResolvedValue(first)
      else getSteps.mockRejectedValue(new Error('unreachable'))
      await mount()
      getSteps.mockRejectedValue(new Error('unreachable'))
      await timer()
      expect(gate()).toBe('blocked')
      expect(s.text()).not.toContain(t(PAID))
      await s.unmount()
    }
  })
  it('what was read before the answer is not shown when the read after it fails', async () => {
    back()
    const [early, sent] = [late<unknown>(), late<unknown>()]
    getSteps.mockReturnValueOnce(early.promise)
    submitSpend.mockReturnValueOnce(sent.promise)
    await mount()
    await s.act(async () => { early.answer(DECIDE()) }) // the page's own read, started before the node had the answer
    getSteps.mockRejectedValue(new Error('unreachable'))
    await s.act(async () => { sent.answer({}) })
    expect(s.button(t(PAY_ACTION))).toBeUndefined()
    expect(s.text()).toContain(t('escrow.gen2.checkUnavailable'))
    expect(gates).toEqual(['blocked'])
    getSteps.mockResolvedValue(SIGNED())
    await timer()
    expect(gate()).toBe('refund')
  })
  it('a read started before the answer and still on its way is set aside too', async () => {
    back()
    const [early, sent, after] = [late<unknown>(), late<unknown>(), late<unknown>()]
    getSteps.mockReturnValueOnce(early.promise)
    submitSpend.mockReturnValueOnce(sent.promise)
    await mount()
    getSteps.mockReturnValueOnce(after.promise)
    await s.act(async () => { sent.answer({}) })
    await s.act(async () => { early.answer(DECIDE()) }) // between the answer sent and the read that follows it
    await s.act(async () => { after.fail() })
    expect(s.button(t(PAY_ACTION))).toBeUndefined()
    expect(gate()).toBe('blocked')
  })
  it('not confirmed by the node: the answer waits in this tab, and no payment is offered while it does', async () => {
    back()
    submitSpend.mockRejectedValue(Object.assign(new Error('lost'), { code: 'TRANSPORT_ERROR' }))
    getSteps.mockResolvedValue(DECIDE())
    await mount()
    expect(loadRounds(s.win.sessionStorage)).toHaveLength(1)
    expect(s.text()).toContain(t('escrow.gen2.sendUnconfirmed'))
    expect(gate()).toBe('blocked')
    expect(s.button(t(PAY_ACTION))).toBeUndefined()
    await timer()
    expect(gate()).toBe('blocked')
  })
  it('refused for good: the answer is dropped and the buyer can follow with the payment', async () => {
    back()
    submitSpend.mockRejectedValue(Object.assign(new Error('no'), { code: 'GEN2_REFUND_SIGNATURE_NOT_RECORDED', statusCode: 409 }))
    getSteps.mockResolvedValue(DECIDE())
    await mount()
    expect(loadRounds(s.win.sessionStorage)).toHaveLength(0)
    expect(gate()).toBe('choose')
    await click(PAY_ACTION)
    expect(gate()).toBe('open')
  })
  it('the node already moved past that step: the answer is dropped and the payment follows the node at once', async () => {
    back()
    submitSpend.mockRejectedValue(new Error('no'))
    getSteps.mockResolvedValue(PAY())
    await mount()
    expect(loadRounds(s.win.sessionStorage)).toHaveLength(0)
    expect(gate()).toBe('open')
  })
  it('the same, when the node takes a while to say so: closed until then, open right after, with no wait for the next timed read', async () => {
    back()
    submitSpend.mockRejectedValue(new Error('no'))
    const said = late<unknown>()
    let readsAfter = 0
    getSteps.mockImplementation(() => (submitSpend.mock.calls.length && ++readsAfter === 2 ? said.promise : Promise.resolve(PAY())))
    await mount()
    expect(readsAfter).toBe(2)
    expect(gate()).toBe('blocked')
    await s.act(async () => { said.answer(PAY()) })
    expect(loadRounds(s.win.sessionStorage)).toHaveLength(0)
    expect(gate()).toBe('open')
  })
})

describe('more than one answer waiting', () => {
  it('a final refusal drops only the answer that was refused', async () => {
    saveRound(s.win.sessionStorage, round('spend', { selection: {} }))
    saveRound(s.win.sessionStorage, round('deposit'))
    submitSpend.mockRejectedValue(Object.assign(new Error('no'), { code: 'GEN2_REFUND_SIGNATURE_NOT_RECORDED', statusCode: 409 }))
    recordRecoveryFile.mockRejectedValue(Object.assign(new Error('lost'), { code: 'TRANSPORT_ERROR' }))
    getSteps.mockResolvedValue(DECIDE())
    await mount()
    expect(loadRounds(s.win.sessionStorage).map((r) => r.kind)).toEqual(['deposit'])
  })
  it('the recovery file fails and the payout address is accepted: the failure is told, never as "nothing was changed"', async () => {
    saveRound(s.win.sessionStorage, round('deposit'))
    saveRound(s.win.sessionStorage, round('destination', { address: 'bcrt1q' }))
    recordRecoveryFile.mockRejectedValue(new Error('no'))
    getSteps.mockResolvedValue(PAY())
    await mount()
    expect(authorizeDestination).toHaveBeenCalledTimes(1)
    expect(loadRounds(s.win.sessionStorage).map((r) => r.kind)).toEqual(['deposit'])
    expect(s.text()).toContain(t('escrow.gen2.sendUnconfirmed'))
    expect(s.text()).not.toContain(t('escrow.gen2.sendFailed'))
  })
})

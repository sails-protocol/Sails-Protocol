/**
 * Gen-2 escrow (external signing): the state read from the node (GET steps), the one next step this person can take in
 * the signer, and two separate facts side by side: the BTC deposit on the network and the payment between the parties.
 * After closing and reopening the tab everything is read from the node again; a step already done is never offered again.
 */
import { signerUrlFor } from '../../lib/signerUrl'
import { useCallback, useEffect, useRef, useState } from 'react'
import type { EscrowStepsView } from '@satsails/p2p-trading-sdk'
import { escrowSigningFragment } from '../../../../sails-sdk/src/modules/escrow-signing-transport'
import { sailsClient } from '../../lib/sailsClient'
import { depositTotalParts, depositTotalValid } from '../../lib/depositTotal'
import { afterFailedRead, afterSuccessfulRead, bindOpen, gen2View, isReleaseSpend, isTerminalStatus, nodeActors, payGate, shownPayGate, paymentLine, spendActionKey, decisionAgainstMe, dueSpend, markPaymentOpen, markRefusal, recoveryUi, refundAgreement, refundDecision, refundHeld, releaseCheckOpen, type RefundSigning, releaseIsFinal, roundObsolete, REFUND_SELECTION, signedSpendCount, spendSelection, spendTurn, waitsForOtherDestination, waitsForPayment, type Gen2Next, type Gen2Steps } from '../../lib/gen2Steps'
import { sendRoundAnswer, startRound, type Gen2Api } from '../../lib/gen2Actions'
import { loadRounds, removeRound, type Gen2RoundKind, type StoredRound } from '../../lib/gen2Return'
import { Button } from '../ui/button'
import { Input } from '../ui/input'
import { Alert } from '../ui/alert'
import { ConfirmActionDialog } from '../ui/ConfirmActionDialog'
import { CopyButton } from '../ui/CopyButton'
import { getLocale, t, type MessageKey } from '../../i18n'
import { markPaidNoteKey, releaseCheckKeys } from '../../lib/paymentCheck'
import { refusalFromNode, refusalKeys } from '../../lib/spendRefusal'
import { signRequestLine } from '../../lib/signRequestExpiry'
import { formatDateTime } from '../../lib/format'
import { depositLine, depositMismatchLine } from '../../lib/depositDetected'
import { isFinalRoundRefusal, roundFailureText } from '../../lib/roundFailure'
import { SpendReportChannel } from './SpendReportChannel'
import { startPolling } from '../../lib/polling'

const SIGNER_URL = signerUrlFor(import.meta.env.VITE_ESCROW_SIGNER_URL as string | undefined, typeof location === 'undefined' ? '' : location.hostname)
const KIND_OF_NEXT: Record<string, Gen2RoundKind | undefined> = {
  'register-key': 'key', 'prove-possession': 'possession', 'confirm-descriptor': 'policy',
  'authorize-destination': 'destination', 'sign-spend': 'spend',
}

/** How often the panel reads the steps while visible: the other party advances (possession, payment, signature) without anyone pressing Atualizar. */
export const REFRESH_MS = 10_000

export function Gen2EscrowPanel({ tradeId, escrowId, role, partiesPaid, payoutAddress, onReleaseSent, onSpendSeen, onRefundRecorded, onMySignTurn, onPayGate, onActors, onTerminal, onMarkPaid, escrowStatus, decisionRuling, paymentMethod, canDispute }: {
  tradeId: string; /** The arbiter's recorded ruling, once there is one: tells the other party before the node has a spend plan. */ decisionRuling?: string | null; escrowId: string; role: 'BUYER' | 'SELLER'; partiesPaid: boolean; payoutAddress?: string; onReleaseSent?: (sent: boolean) => void; /** The node's own sighting of the spend (spend.seen), for the page's refusal texts. */ onSpendSeen?: (seen: boolean) => void; /** A refund spend of the locked funds is stored (seen or not): the page stops saying it waits for the payment mark. */ onRefundRecorded?: (recorded: boolean) => void; onMySignTurn?: (turn: boolean) => void
  /** The node closed the escrow (any terminal status) and the page still shows another one: the page reads it again. */
  onTerminal?: () => void
  /** Where the buyer stands before paying, from the node's own next step (see payGate). */
  /** Who the node asks to act now (its own next step per role), for the page's turn marker. */
  onActors?: (actors: Array<'buyer' | 'seller'>) => void
  onPayGate?: (gate: 'open' | 'mine' | 'other' | 'refund' | 'choose' | 'wait' | 'hold' | 'blocked' | 'unproven' | 'refundSigned' | 'signedByMe') => void // never 'loading': that is the page's state before this is called
  /** Opens the page's confirmation dialog (the same one the other escrows use); the page records the mark itself. */
  onMarkPaid?: () => void; escrowStatus?: string
  /** The trade's payment method: the bank-specific lines show only for bank methods (lib/paymentCheck.ts). */
  paymentMethod?: string | null
  /** The page's own answer on whether a dispute is offered to this role in this state. */
  canDispute?: boolean
}) {
  const [steps, setSteps] = useState<EscrowStepsView | null>(null)
  const [message, setMessage] = useState<string | null>(null)
  // A refusal from the node after the signer's answer: the message takes the focus (see the effect below).
  const [focusMessage, setFocusMessage] = useState(false)
  const messageRef = useRef<HTMLDivElement>(null)
  const [busy, setBusy] = useState(false)
  // 'Fazer depois' is kept per negotiation on this device: the offer never comes back for it, and nothing waits for the file.
  const skipKey = `sails.recoverySkipped.${escrowId}`
  const [skipped, setSkipped] = useState(() => localStorage.getItem(skipKey) === '1')
  const [address, setAddress] = useState(payoutAddress ?? '')
  const [asking, setAsking] = useState(false)
  const [chosePayment, setProceed] = useState(false) // the buyer chose to follow with the payment and the node was read again
  const [checkingPay, setCheckingPay] = useState(false)
  // Heard by a screen reader on arrival from the signer, once the answer was sent and the state read again.
  const [returnedNote, setReturnedNote] = useState('')
  const [focusSection, setFocusSection] = useState(false)
  // Back from the signer with an answer waiting: nothing is shown from a steps read taken before that answer reached the node
  // (a stale read would offer, for an instant, what the node now refuses, like marking the payment after signing a refund).
  const [returning, setReturning] = useState(() => loadRounds(sessionStorage).some((r) => r.request.escrowId === escrowId && !!r.answer))
  const api = sailsClient.settlement.gen2 as unknown as Gen2Api

  // The last read of the steps failed, by any path (timer, button, after an action): what is on screen is an older answer.
  const [readFailed, setReadFailed] = useState(false)
  // Several paths read at once (timer, page change, button, return from the signer) and the answers can arrive in another order: each read takes
  // its turn when it starts, and one that ends after a later read has already ended changes nothing on screen, whether it answered or failed.
  const readsStarted = useRef(0)
  const lastSettled = useRef(0)
  /** The node's answer, or null when a later read already ended: that one speaks for this one too, and its failure is no news. */
  const read = useCallback(async () => {
    const turn = ++readsStarted.current
    const inOrder = () => { if (turn <= lastSettled.current) return false; lastSettled.current = turn; return true }
    try {
      const fresh = await sailsClient.settlement.getSteps(escrowId)
      if (!inOrder()) return null
      setSteps(fresh); setReadFailed(false); setMessage((m) => afterSuccessfulRead(m, t('escrow.gen2.checkUnavailable')))
      return fresh
    } catch (e) {
      if (!inOrder()) return null
      setReadFailed(true); throw e
    }
  }, [escrowId])

  // `quiet`: a background read never replaces what is on screen with an error line.
  const refresh = useCallback(async (quiet = false) => {
    try { await read() } catch { if (!quiet) setMessage(t('escrow.gen2.checkUnavailable')) }
  }, [read])

  // Always fresh, within the node's request limit: one read every 10 s while the tab is visible, one more when it comes back to the front
  // (and right after each action, below). One at a time, and quiet after a 429 until the time the node asked for (see startPolling).
  // It stops once the node closed the escrow (nothing left to change).
  const closedRef = useRef(false)
  useEffect(() => startPolling(read, { intervalMs: REFRESH_MS, enabled: () => !closedRef.current }), [read])
  useEffect(() => { if (partiesPaid) void refresh(true) }, [partiesPaid, refresh])
  // The page changed the escrow (for example after its confirmation dialog): read the steps again at once.
  useEffect(() => { if (escrowStatus) void refresh(true) }, [escrowStatus, refresh])

  // On arrival (also after the return from the signer): send a checked answer once, then read the state again.
  const sending = useRef(false)
  const sectionRef = useRef<HTMLElement>(null)
  useEffect(() => {
    // Strict Mode runs effects twice in development: a second send of the same answer would be refused.
    if (sending.current) return
    sending.current = true
    void (async () => {
      let failed = false
      let failure: unknown
      let answered = false
      const refused: Array<{ round: StoredRound; error: unknown }> = []
      const waiting = () => loadRounds(sessionStorage).filter((r) => r.request.escrowId === escrowId && r.answer).length
      const before = waiting()
      try { answered = await sendRoundAnswer(api, sessionStorage, escrowId, (round, error) => refused.push({ round, error })) } catch (e) { failed = true; failure = e }
      const someAccepted = waiting() < before
      answered = answered || failed
      // The node may have changed with that answer: whatever was read before it, on screen or still on its way, no longer counts.
      if (answered) { lastSettled.current = readsStarted.current; setSteps(null) }
      try { await refresh() } finally { setReturning(false) } // whatever the read does, the panel never stays blank
      if (answered) { setFocusSection(true); if (!failed) { setReturnedNote(''); window.setTimeout(() => setReturnedNote(t('escrow.gen2.returned')), 50) } } // emptied first: the same text set twice in a row is not announced twice // back from the signer: land on this step, not at the top of the page, and say so
      if (failed) {
        // A repeated return is refused by the node as already recorded: if the node is past that step, it is done, not a failure.
        const s = await sailsClient.settlement.getSteps(escrowId).catch(() => null)
        const next = s?.roles.find((r) => r.role === role)?.next as Gen2Next | undefined
        const stale = next ? loadRounds(sessionStorage).filter((r) => r.request.escrowId === escrowId && r.answer && roundObsolete(r.kind, next)) : []
        stale.forEach((r) => removeRound(sessionStorage, r))
        if (stale.length) void refresh(true) // that answer no longer waits: what it kept closed follows the node again
        const left = refused.filter((x) => !stale.some((r) => r.kind === x.round.kind))
        if (left.length || !refused.length) {
          // The node's own code says why (the payment was marked first, the refund no longer stands): say that, and drop an answer that can never be accepted (only that one).
          left.filter((x) => isFinalRoundRefusal(x.error)).forEach((x) => removeRound(sessionStorage, x.round))
          failure = left[0]?.error ?? failure
          setMessage(roundFailureText(failure, s?.spend?.seen === true, someAccepted)); setFocusMessage(true); setFocusSection(false)
        }
      }
    })()
  }, [api, escrowId, refresh, role])

  // The section is not in the page while the panel is still "returning": focus it once it is there, never on a node that is not mounted yet (focus would fall to the body).
  useEffect(() => { if (focusSection && steps && !returning && !focusMessage) { sectionRef.current?.focus(); setFocusSection(false) } }, [focusSection, steps, returning, focusMessage])

  // Back from the signer with a refusal: land on the message (it is also announced as an alert), not on the section.
  useEffect(() => { if (focusMessage && message) { messageRef.current?.focus(); setFocusMessage(false) } }, [focusMessage, message, steps, returning])

  // Tell the page when the release is on the network (so its headline follows) and stop polling once the escrow is closed.
  const sent = !!steps && isReleaseSpend(steps.status) && steps.spend?.seen === true // only the node's sighting says "sent" (a stored spend is not)
  useEffect(() => { onReleaseSent?.(sent) }, [sent, onReleaseSent])
  const spendSeen = steps?.spend?.seen === true
  useEffect(() => { onSpendSeen?.(spendSeen) }, [spendSeen, onSpendSeen])
  const refundRecorded = !!steps && steps.status === 'FUNDS_LOCKED' && !!steps.spend
  useEffect(() => { onRefundRecorded?.(refundRecorded) }, [refundRecorded, onRefundRecorded])
  const mySignTurn = !!steps && steps.status === 'PAYMENT_PENDING' && steps.roles.find((r) => r.role === role)?.next === 'sign-spend'
  useEffect(() => { onMySignTurn?.(mySignTurn) }, [mySignTurn, onMySignTurn])
  const myRole = steps?.roles.find((r) => r.role === role)
  // The refund by agreement, read only from the node's own answer for this role (see refundAgreement).
  const refundSigning = (steps as { refundSigning?: RefundSigning } | null)?.refundSigning
  const agreement = refundAgreement(steps?.status, role, myRole, refundSigning)
  // With the refund spend already stored nothing is left to sign: no "waiting for a signature" line for either side (the neutral spend line speaks).
  const shownAgreement = refundRecorded ? 'none' : agreement
  // The node says not to pay now: there is no payment to choose, so the refund request stands next to the mark for a buyer who already paid.
  const markRefused = steps?.allowed?.canMark === false
  const payHeld = steps?.allowed?.canPay === false || markRefused
  const proceed = chosePayment || payHeld
  // The refund the seller may not ask for or sign yet stays in its place, off, with the reason and until when.
  const held = refundHeld(shownAgreement, steps?.allowed, steps?.deadlines)
  const heldText = held && (held === 'now' ? t('escrow.refund.heldNow') : t(shownAgreement === 'continue' ? 'escrow.refund.heldSignUntil' : 'escrow.refund.heldUntil', { date: formatDateTime(held.until) }))
  const refusal = markRefusal(myRole?.next, steps?.allowed, refundSigning)
  const decision = refundDecision(steps?.allowed)
  // The buyer signed the refund and the node has not confirmed it: the answer waits in this tab and goes again on reload, so nothing here may lead to a payment.
  const refundWaiting = role === 'BUYER' && steps?.status !== 'PAYMENT_PENDING' && loadRounds(sessionStorage).some((r) => r.request.escrowId === escrowId && r.kind === 'spend' && !!r.answer)
  const payShut = readFailed || refundWaiting
  const nodeStep = payGate(role, steps?.status, myRole?.next as Gen2Next | undefined, agreement, proceed, refundRecorded, steps?.allowed?.canPay, steps?.allowed?.canMark)
  const step = shownPayGate(nodeStep, { role, steps: steps?.status, page: escrowStatus, readFailed, refundWaiting })
  const gate = step === 'blocked' && refusal ? refusal : step
  useEffect(() => { if (steps && !returning) onPayGate?.(gate) }, [steps, gate, onPayGate, returning])
  // No steps to show and the read failed: the page never keeps a gate opened by an earlier answer.
  useEffect(() => { if (!steps && readFailed && !returning) onPayGate?.(gate) }, [steps, readFailed, gate, onPayGate, returning])
  // A step the node lists but does not take now is nobody's turn: the plan of an earlier decision, or a payment mark it refuses.
  const spendMine = !!steps && !!myRole && spendTurn(steps.status, role, myRole.next as Gen2Next, signedSpendCount(myRole.signed), steps)
  const idle = (myRole?.next === 'sign-spend' && !spendMine) || (myRole?.next === 'mark-payment' && markRefused)
  const actorsKey = steps ? nodeActors(steps.roles.filter((r) => r.role !== role || !idle)).join(',') : ''
  useEffect(() => { if (steps) onActors?.(actorsKey ? (actorsKey.split(',') as Array<'buyer' | 'seller'>) : []) }, [steps, actorsKey, onActors])
  closedRef.current = isTerminalStatus(steps?.status)
  // The page reads the escrow on its own: tell it once when this panel sees the end first, so both show the same outcome.
  const onTerminalRef = useRef(onTerminal)
  onTerminalRef.current = onTerminal
  const terminalSeen = isTerminalStatus(steps?.status) && steps?.status !== escrowStatus
  useEffect(() => { if (terminalSeen) onTerminalRef.current?.() }, [terminalSeen])

  // Mounted from the first render, so a screen reader hears the text when it is set later (a region that appears with its text is often missed).
  const returnedLive = <p className="sr-only" role="status" aria-live="polite">{returnedNote}</p>
  // The read failed, so the mark is closed: a buyer who already paid must not pay again. It does not promise the mark: the node may no longer take it.
  const unread = t('escrow.gen2.checkUnavailable')
  const paidNote = <Alert tone="warning" live>{unread} {t('escrow.gen2.checkUnavailable.paid')}</Alert>
  const paidOpen = readFailed && !refundWaiting && role === 'BUYER' && (steps ? markPaymentOpen(myRole?.next as Gen2Next, role, agreement, proceed, refundRecorded) && !markRefused : escrowStatus === 'FUNDS_LOCKED')
  const shownMessage = paidOpen && message === unread ? null : message // one notice, not the same sentence twice
  if (!steps || returning) return <>{returnedLive}{shownMessage ? <div ref={messageRef} tabIndex={-1}><Alert tone="warning" live>{shownMessage}</Alert></div> : null}{paidOpen && !returning ? paidNote : null}</>
  const mine = steps.roles.find((r) => r.role === role)
  const shown = steps as unknown as Gen2Steps
  const view = gen2View(readFailed ? afterFailedRead(shown) : shown, role, null, Math.floor(Date.now() / 1000))
  // Only the buyer paid outside Sails, so only the buyer's text adds "do not repeat the payment"; neither text says anything is being sent.
  const recordedKey = role === 'BUYER' ? 'escrow.gen2.spend.recordedBuyer' : 'escrow.gen2.spend.recorded'
  const unavailableKey = role === 'BUYER' ? 'escrow.gen2.spend.unavailableBuyer' : 'escrow.gen2.spend.unavailable'
  // After a decision for the other party, neither a receiving address nor a signature is this party's step: no field, no button, one line saying why.
  const due = dueSpend(steps)
  const lostDecision = (mine?.next === 'authorize-destination' || (mine?.next === 'sign-spend' && !spendMine)) && decisionAgainstMe(due, role, decisionRuling)
  const kind = mine && !lostDecision ? (spendMine ? 'spend' : mine.next === 'sign-spend' ? undefined : KIND_OF_NEXT[mine.next]) : undefined
  const pendingRound = loadRounds(sessionStorage).find((r) => r.request.escrowId === escrowId && !r.answer)
  const pending = !!pendingRound

  const open = async (k: Gen2RoundKind | undefined = kind) => {
    if (!k) return
    setBusy(true); setMessage(null)
    try {
      const url = await startRound({ api, storage: sessionStorage, signerUrl: SIGNER_URL, returnTo: `${location.origin}/trade`, fragment: escrowSigningFragment }, k, tradeId, escrowId, role,
        k === 'destination' ? { address } : k === 'spend' ? { selection: agreement === 'offer' || agreement === 'continue' || agreement === 'decide' ? { ...REFUND_SELECTION } : spendSelection(due) } : {})
      if (url) location.assign(url); else setMessage(t('escrow.gen2.noRequest'))
    } catch { setMessage(t('escrow.gen2.noRequest')) }
    setBusy(false)
  }

  const next = mine?.next as Gen2Next | undefined
  // The node's own role rules: only the seller records the deposit (this also starts the escrow deadline), only the buyer marks the payment.
  const act = async (call: () => Promise<unknown>) => {
    setBusy(true); setMessage(null)
    try { await call(); await refresh() } catch { setMessage(t('trade.toast.actionFailed')) }
    setBusy(false)
  }
  const final = releaseIsFinal(view) || partiesPaid
  // A closed escrow (released, refunded, split) has nothing left to recover with a new file.
  const ended = isTerminalStatus(steps.status)
  const payment = paymentLine(steps.status)
  // Recommended, never a step: offered right before the payout address while the signer has not confirmed generating it.
  const rui = recoveryUi(view.recovery, next ?? 'wait-for-other-keys', skipped)
  const promptOn = rui === 'prompt' && kind === 'destination'
  // "Follow with the payment": read the node again first; the payment details show only if the refund request still stands and this buyer has not signed it.
  const followWithPayment = async () => {
    setCheckingPay(true)
    try {
      const fresh = await read() ?? await read() // null: a later read ended first, so ask once more; the choice never rests on an answer that was set aside
      if (!fresh) { setMessage(t('escrow.gen2.checkUnavailable')); return }
      if (refundAgreement(fresh.status, role, fresh.roles.find((r) => r.role === role), (fresh as { refundSigning?: RefundSigning }).refundSigning) === 'decide') {
        setProceed(true)
        window.setTimeout(() => { const el = document.getElementById('payment-instructions'); el?.scrollIntoView({ block: 'center' }); el?.focus() }, 300)
      }
    } catch { setMessage(t('escrow.gen2.checkUnavailable')) } finally { setCheckingPay(false) }
  }
  const skip = () => { localStorage.setItem(skipKey, '1'); setSkipped(true) }
  const depositText = depositLine(view.deposit, steps.depositObserved, view.depositUnknown)
  return (
    <>
    {returnedLive}
    <section ref={sectionRef} tabIndex={-1} aria-label={t('escrow.gen2.title')} className="mt-4 rounded-md bg-brand-surface p-3 flex flex-col gap-3">
      <div className="flex items-start justify-between gap-2">
        <h3 className="text-sm font-semibold text-brand-text">{t('escrow.gen2.title')}</h3>
        <Button variant="outline" onClick={() => void refresh()} className="h-auto min-h-9 text-sm">{t('escrow.gen2.refresh')}</Button>
      </div>
      <dl className="flex flex-col gap-2 text-sm">
        <div><dt className="text-caption text-brand-text-muted">{t('escrow.gen2.deposit')}</dt><dd className="text-brand-text">{depositText}</dd></div>
        {!final && payment && !refundRecorded && !(next && waitsForPayment(next, role)) && <div><dt className="text-caption text-brand-text-muted">{t('escrow.gen2.parties')}</dt><dd className="text-brand-text">{t(payment === 'marked' ? (role === 'BUYER' ? 'escrow.gen2.parties.yesSelf' : 'escrow.gen2.parties.yes') : (role === 'BUYER' ? 'escrow.gen2.parties.noSelf' : 'escrow.gen2.parties.no'))}</dd></div>}
      </dl>
      {view.depositTo && depositTotalValid(view.depositTo.amount) && (
        <div className="flex flex-col gap-1 text-sm">
          <p className="text-brand-text">{(() => { const d = depositTotalParts(view.depositTo.amount, getLocale()); return d.sats ? t('escrow.gen2.deposit.totalExactSats', { amount: d.amount, asset: view.depositTo.asset, sats: d.sats }) : t('escrow.gen2.deposit.totalExact', { amount: d.amount, asset: view.depositTo.asset }) })()}</p>
          {steps.depositMismatch && <Alert tone="warning">{t('escrow.gen2.deposit.mismatchDoNotSend')}</Alert>}
          <p className="text-caption text-brand-text-muted">{t('escrow.funding.address')}</p>
          <div className="flex items-center gap-2"><code className="min-w-0 break-all font-mono text-sm text-brand-text">{view.depositTo.address}</code><CopyButton value={view.depositTo.address} ariaLabel={t('escrow.funding.copyAddress')} /></div>
        </div>
      )}
      {view.depositNotChecked && <Alert tone="warning" live>{t(`escrow.gen2.deposit.notChecked.${view.depositNotChecked}`)}</Alert>}
      {view.doNotResend && <Alert tone="info">{t('escrow.gen2.deposit.doNotResend')}</Alert>}
      {depositMismatchLine(steps.depositMismatch, getLocale()) && <Alert tone="warning" live>{depositMismatchLine(steps.depositMismatch, getLocale())}</Alert>}
      {next && bindOpen(next, role) && !steps.depositMismatch && (
        <>
          <p className="text-sm text-brand-text-secondary">{t('escrow.gen2.deposit.confirm.note')}</p>
          <Button onClick={() => void act(() => sailsClient.settlement.lock(escrowId))} loading={busy} className="min-h-11 whitespace-normal">{t('escrow.gen2.deposit.confirm.action')}</Button>
        </>
      )}
      {next && markPaymentOpen(next, role, agreement, proceed, refundRecorded) && !markRefused && !payShut && (
        <>
          <p className="text-sm text-brand-text-secondary">{t('escrow.gen2.markPaid.hint')}</p>
          <p className="text-sm text-brand-text">{t(markPaidNoteKey(paymentMethod))}</p>
          <Button onClick={() => (onMarkPaid ? onMarkPaid() : void act(() => sailsClient.settlement.markPaymentSent(escrowId)))} loading={busy} className="min-h-11 whitespace-normal">{t('escrow.action.markPaid.label')}</Button>
        </>
      )}
      {next && waitsForPayment(next, role) && !refundRecorded && <p role="status" className="text-sm text-brand-text-secondary">{t('escrow.gen2.markPaid.waiting')}</p>}
      {(() => { const r = refusalFromNode(steps.spendFee, steps.depositRefusal); const keys = r ? refusalKeys(r) : []; return keys.length > 0 ? <Alert tone="warning" live>{keys.map((k) => t(k as MessageKey)).join(' ')}</Alert> : null })()}
      {paidOpen ? paidNote : (view.chainCheckUnavailable || (readFailed && role === 'BUYER' && steps.status === 'FUNDS_LOCKED' && message !== t('escrow.gen2.checkUnavailable'))) && <p role="status" className="text-sm text-brand-text-secondary">{t('escrow.gen2.checkUnavailable')}</p>}
      {view.otherSpend !== 'none' && <p role="status" className="text-sm text-brand-text">{view.otherSpend === 'recorded' ? t(view.buyerRefund ? 'escrow.gen2.spend.recordedBuyerRefund' : recordedKey) : view.otherSpend === 'unavailable' ? t(view.buyerRefund ? 'escrow.gen2.spend.unavailableBuyerRefund' : unavailableKey) : view.otherSpend === 'other' ? t('escrow.gen2.spendSent') : view.otherSpendProgress ? t('escrow.gen2.refundSentProgress', { n: view.otherSpendProgress.confirmations, required: view.otherSpendProgress.required }) : t('escrow.gen2.refundSent')} {(view.otherSpend === 'refund' || view.otherSpend === 'other') && view.txids.release && <span className="font-mono [overflow-wrap:anywhere]">{t('escrow.gen2.txid')}: {view.txids.release}</span>}</p>}
      {view.release !== 'none' && <p role="status" className="text-sm text-brand-text">{view.release === 'confirmed' ? t('escrow.gen2.release.confirmed') : view.release === 'recorded' ? t(recordedKey) : view.release === 'unavailable' ? t(unavailableKey) : view.releaseFinalizing ? t('escrow.gen2.release.finalizing') : view.releaseProgress ? t('escrow.gen2.releasedProgress', { n: view.releaseProgress.confirmations, required: view.releaseProgress.required }) : t('escrow.gen2.released')} {(view.release === 'sent' || view.release === 'confirmed') && view.txids.release && <span className="font-mono [overflow-wrap:anywhere]">{t('escrow.gen2.txid')}: {view.txids.release}</span>}</p>}
      {/* The way to report a case stays in sight in every spend state (sent, recorded, not readable): never only after a refusal. */}
      {(view.release === 'sent' || view.release === 'recorded' || view.release === 'unavailable' || view.otherSpend !== 'none') && <SpendReportChannel />}
      {promptOn && (
        <div className="flex flex-col gap-2">
          <p className="text-sm font-medium text-brand-text">{t('escrow.gen2.recovery.optional')}</p>
          <p className="text-sm text-brand-text-secondary">{t('escrow.gen2.recovery.offer')}</p>
          <div className="flex flex-wrap gap-2">
            <Button onClick={() => void open('deposit')} loading={busy} className="min-h-11">{t('escrow.gen2.recovery.generate')}</Button>
            <Button variant="outline" onClick={skip} className="min-h-11">{t('escrow.gen2.recovery.later')}</Button>
          </div>
        </div>
      )}
      {kind === 'destination' && (
        <label className="flex flex-col gap-1 text-sm text-brand-text">{t('escrow.gen2.address')}
          <Input value={address} onChange={(e) => setAddress(e.target.value)} className="font-mono" autoComplete="off" spellCheck={false} />
        </label>
      )}
      {releaseCheckOpen(role, kind, agreement, due) && <div className="flex flex-col gap-1">{releaseCheckKeys(paymentMethod, { panel: true, canDispute: !!canDispute }).map((k) => <p key={k} className="text-sm text-brand-text-secondary">{t(k)}</p>)}</div>}
      {kind && (!promptOn || kind === 'destination') && agreement !== 'decide' && agreement !== 'continue' && <Button onClick={() => void open()} loading={busy} disabled={kind === 'destination' && !address} className="min-h-11 whitespace-normal">{t(kind === 'spend' ? spendActionKey(due) : (`escrow.gen2.action.${kind}` as MessageKey))}</Button>}
      {shownAgreement === 'offer' && (
        <div className="flex flex-col gap-2">
          <p className="text-sm text-brand-text-secondary">{t('escrow.refund.ask.hint')}</p>
          {heldText && <p id={`${escrowId}-refund-held`} className="text-sm text-brand-text">{heldText}</p>}
          <Button variant="outline" onClick={() => setAsking(true)} loading={busy} disabled={!!held} aria-describedby={held ? `${escrowId}-refund-held` : undefined} className="min-h-11 self-start whitespace-normal">{t('escrow.refund.ask.label')}</Button>
          <ConfirmActionDialog
            open={asking} onOpenChange={setAsking} title={t('escrow.refund.dialog.title')} consequence={t('escrow.refund.dialog.body')}
            confirmLabel={t('escrow.refund.dialog.confirm')} cancelLabel={t('escrow.refund.dialog.back')} busy={busy}
            onConfirm={() => { setAsking(false); void open('spend') }}
          />
        </div>
      )}
      {shownAgreement === 'continue' && (
        <div className="flex flex-col gap-2">
          <p className="text-sm text-brand-text">{t('escrow.refund.continue')}</p>
          {heldText && <p id={`${escrowId}-refund-held`} className="text-sm text-brand-text">{heldText}</p>}
          <Button onClick={() => void open('spend')} loading={busy} disabled={!!held} aria-describedby={held ? `${escrowId}-refund-held` : undefined} className="min-h-11 self-start whitespace-normal">{t('escrow.refund.continue.action')}</Button>
        </div>
      )}
      {shownAgreement === 'decide' && (
        <div className="flex flex-col gap-2">
          <h4 className="text-sm font-semibold text-brand-text">{t('escrow.refund.decide.title')}</h4>
          <p className="text-sm text-brand-text-secondary">{t('escrow.refund.decide.body')}</p>
          {decision !== 'closed' && (
            <>
              <Alert tone="warning">{t(decision === 'dont-sign' ? 'escrow.action.refundStarted.alreadyPaid' : payHeld ? 'escrow.refund.decide.warningPaid' : 'escrow.refund.decide.warning')}</Alert>
              <p className="text-sm text-brand-text-secondary">{t('escrow.refund.decide.signWarning')}</p>
              <Button onClick={() => void open('spend')} loading={busy} className="min-h-11 self-start whitespace-normal">{t('escrow.refund.decide.action')}</Button>
            </>
          )}
          {!payHeld && !refundWaiting && <p className="text-sm text-brand-text-secondary">{t('escrow.refund.decide.pay')}</p>}
          {!payHeld && !refundWaiting && <Button variant="outline" loading={checkingPay} onClick={() => void followWithPayment()} className="min-h-11 self-start whitespace-normal">{t('escrow.refund.decide.payAction')}</Button>}
          {decision !== 'closed' && <p className="text-caption text-brand-text-muted">{t('escrow.refund.decide.window')}</p>}
        </div>
      )}
      {shownAgreement === 'seller-signed' && <p role="status" className="text-sm text-brand-text">{t('escrow.refund.sellerSigned')}</p>}
      {shownAgreement === 'buyer-signed' && <p role="status" className="text-sm text-brand-text">{t('escrow.refund.buyerSigned')}</p>}
      {shownAgreement === 'buyer-signed' && refusal === 'signedByMe' && <p className="text-sm text-brand-text">{t('escrow.error.refundSignedByBuyer')}</p>}
      {shownAgreement === 'dead' && <p role="status" className="text-sm text-brand-text">{t('escrow.refund.dead')}</p>}
      {/* The refund button is gone once the payment is marked: say why, and where the way out is. */}
      {role === 'SELLER' && steps.status === 'PAYMENT_PENDING' && agreement === 'none' && <p role="status" className="text-sm text-brand-text">{t('escrow.refund.unavailable')}</p>}
      {view.recovery === 'generated' && <p role="status" className="text-sm text-brand-text-secondary">{t('escrow.gen2.recovery.generated')}</p>}
      {view.recovery === 'notConfirmed' && !promptOn && !final && !ended && steps.status !== 'DISPUTED' && <p role="status" className="text-sm text-brand-text-secondary">{t('escrow.gen2.recovery.notConfirmed')}</p>}
      {rui === 'regenerate' && !(final && view.recovery !== 'generated') && !ended && steps.status !== 'DISPUTED' && <Button variant="outline" onClick={() => void open('deposit')} loading={busy} className="min-h-11 self-start">{t(view.recovery === 'generated' ? 'escrow.gen2.recovery.again' : 'escrow.gen2.recovery.generate')}</Button>}
      {kind && pending && <p role="status" className="text-sm text-brand-text-secondary">{t('escrow.gen2.pending')}</p>}
      {kind && pendingRound && (() => { const l = signRequestLine(pendingRound.request.expiresAt, Date.now(), getLocale()); return l ? <p role="status" className="text-sm text-brand-text-secondary">{l}</p> : null })()}
      {next && waitsForOtherDestination(next) && <p role="status" className="text-sm text-brand-text-secondary">{t(role === 'BUYER' ? 'escrow.gen2.waitDestination.buyer' : 'escrow.gen2.waitDestination.seller')}</p>}
      {lostDecision && <p role="status" className="text-sm text-brand-text-secondary">{t('escrow.gen2.decisionOther')}</p>}
      {next === 'wait-for-other-keys' && <p role="status" className="text-sm text-brand-text-secondary">{t('escrow.gen2.waitKeys')}</p>}
      {!kind && !final && !lostDecision && next !== 'wait-for-other-keys' && view.action === 'wait' && !(next && (waitsForPayment(next, role) || waitsForOtherDestination(next))) && <p role="status" className="text-sm text-brand-text-secondary">{t('escrow.gen2.wait')}</p>}
      {shownMessage && <div ref={messageRef} tabIndex={-1}><Alert tone={message === t('escrow.gen2.checkUnavailable') ? 'warning' : 'danger'} live>{message}</Alert></div>}
    </section>
    </>
  )
}

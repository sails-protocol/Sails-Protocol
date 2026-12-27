/**
 * Gen-2 escrow, slice 1: what the screen shows and offers, read ONLY from the node's
 * GET .../escrows/:id/steps. After closing and reopening the tab the screen is rebuilt from this answer alone.
 * The steps answer carries no signing request (by design): the one from the last POST lives only in the tab.
 * Names below are the ones that exist at the bridge SHA; fields marked HOOK are not decided yet.
 */
export type Gen2Next =
  | 'register-key' | 'prove-possession' | 'wait-for-other-keys' | 'confirm-descriptor' | 'wait-for-funding'
  | 'authorize-destination' | 'request-spend' | 'sign-spend' | 'wait-for-spend' | 'wait-for-confirmations' | 'done'
  // PROVISIONAL (node contract not frozen): the deposit seen but not bound, the buyer's payment mark
  | 'bind-deposit' | 'mark-payment' | 'wait-for-payment' | 'wait-for-other-destination'

export interface Gen2Role { role: string; next: Gen2Next; recoveryFile?: 'not-generated' | 'generated' } // parties only (node contract); it means the signer CONFIRMED generating it, not that a copy was kept
export interface Gen2Steps {
  status?: string // the escrow's own status; the release counts as complete only when the node closed the escrow
  policyReady: boolean
  deposit?: { address: string; amount: string; asset: string } | null // PROVISIONAL: with the policy ready; amount is a decimal string in the asset's own unit
  funded: { txid: string; vout: number } | null
  depositMismatch?: { expectedSats: string; seenSats: string[] } | null // seller only: a CONFIRMED output of another value; the deposit registration is NOT offered
  depositObserved?: 'detected' | 'confirmed' | null // node field (all roles): detected = exact-value output seen, unconfirmed; confirmed = confirmed, not yet bound
  depositCheckUnavailable?: boolean // node field: the deposit address could not be read now, so an empty depositObserved means "not known", never "no deposit"; absent on an older node
  depositRefusal?: { code: string } | null // node field: why it gives no deposit address now
  // seen === true: the network shows the deposit spent by exactly this txid (the ONLY state that may say "sent"). seen false/absent: recorded for sending, not seen yet.
  // unavailable: the network could not be read, which proves neither the sending nor its absence.
  spend: { txid: string; seen?: boolean; unavailable?: boolean } | null
  roles: Gen2Role[]
  // Provisional names (shape not final yet). confirmations null = explorer unavailable (not an error);
  // the count may FALL after a reorg, so nothing here is sticky. Expiry is NOT in steps: it comes from the request.
  depositChain?: { confirmations: number | null; required: number } | null
  release?: { state: 'not-broadcast' | 'broadcast' | 'confirmed'; txid: string | null; confirmations: number | null; required: number }
}
export interface LastRequest { digest: string; expiresAt: number } // from the last POST, kept in the tab only

export type Gen2Action = 'open-signer' | 'wait' | 'none'
export interface Gen2View {
  action: Gen2Action
  awaitingSignature: { digest: string; expiresAt: number; expired: boolean } | null
  offerReopenSigner: boolean // same pending request, still valid
  offerNewRequest: boolean // asks the node for a new request (expired, or none after a reload)
  offerFileResponse: boolean // alternative return: send the signer's answer as a file
  offerRelease: boolean // never when a release already exists
  deposit: 'none' | 'seen' | 'confirmed' | 'unknown' // 'unknown' = bound but the count is null (explorer failed OR the tx vanished after a reorg: indistinguishable) // 'confirmed' only with a real confirmation count
  // 'recorded' = the full spend is stored for sending and not seen on the network yet; 'unavailable' = the network could not be read. Neither says "sent".
  release: 'none' | 'recorded' | 'unavailable' | 'sent' | 'confirmed'
  releaseProgress: { confirmations: number; required: number } | null // sent, seen on the network, still short of what closes the escrow
  releaseFinalizing: boolean // the network count is complete but the node has not closed the escrow yet (its reconciler runs on a timer)
  chainCheckUnavailable: boolean // show "could not check now" (a count of null), never as an error
  /** A spend that is not the cooperative release is on the network (the refund by agreement, a ruling's spend): the txid shows in txids.release. */
  otherSpend: 'none' | 'refund' | 'other' | 'recorded' | 'unavailable'
  otherSpendProgress: { confirmations: number; required: number } | null
  buyerRefund: boolean // either party looks at a refund spend of locked funds: the seller does not pay and the buyer did not, so "do not pay again" is left out of the uncertain texts
  txids: { deposit?: string; release?: string }
  depositTo: { address: string; amount: string; asset: string } | null // where and how much to deposit, only while nothing is bound or seen yet
  doNotResend: boolean // the seller's exact deposit was already seen and is not bound yet: no address and no amount, so nobody deposits twice
  depositUnknown: boolean // the node could not read the deposit address and nothing is bound: no address, no amount and never "no deposit"
  depositNotChecked: 'seller' | 'buyer' | 'other' | null // the text for that: each party has its own, anyone else a neutral one; none once the escrow is closed
  recovery: 'none' | 'generated' | 'notConfirmed' // parties only; never blocks anything
}

const SIGNER_STEPS: Gen2Next[] = ['register-key', 'prove-possession', 'confirm-descriptor', 'authorize-destination', 'sign-spend']

/**
 * "Release" wording is for the cooperative release only. Any other spend on the escrow (a refund, a ruling after a dispute)
 * must not read as a release, so it counts only while the escrow is awaiting its release or closed by it.
 */
export const isReleaseSpend = (status: string | undefined): boolean => status === undefined || status === 'PAYMENT_PENDING' || status === 'COMPLETED'

/** A read that worked takes away the "could not check" notice and nothing else (an action's own error stays). */
export const afterSuccessfulRead = (message: string | null, readWarning: string): string | null => (message === readWarning ? null : message)

/**
 * The steps still on screen after a whole read of them failed: the last answer no longer says what the deposit address shows,
 * so before the deposit is bound it counts as not checked (no address, no amount). A deposit already seen stays seen.
 */
export const afterFailedRead = <T extends Pick<Gen2Steps, 'deposit' | 'depositRefusal' | 'depositCheckUnavailable'>>(steps: T): T =>
  (steps.deposit || steps.depositRefusal) ? { ...steps, depositCheckUnavailable: true } : steps

export function gen2View(steps: Gen2Steps, myRole: string, last: LastRequest | null, nowSec: number): Gen2View {
  const mine = steps.roles.find((r) => r.role === myRole)
  const next = mine?.next ?? 'wait-for-other-keys'
  const needsSigner = SIGNER_STEPS.includes(next)
  const awaiting = needsSigner && last ? { ...last, expired: last.expiresAt <= nowSec } : null
  const dc = steps.depositChain
  const rel = steps.release
  const releaseTxid = rel?.txid ?? steps.spend?.txid
  const isRelease = isReleaseSpend(steps.status)
  const depositUnknown = !steps.funded && !steps.depositObserved && steps.depositCheckUnavailable === true
  // "Sent" only with the node's own sighting; a stored spend that was not seen (or an old node with no field) is never "sent".
  const seen = steps.spend?.seen === true
  const started = !!steps.spend || rel?.state === 'broadcast' || rel?.state === 'confirmed'
  const uncertain: 'none' | 'recorded' | 'unavailable' = !started || seen ? 'none' : steps.spend?.unavailable ? 'unavailable' : 'recorded'
  const release: Gen2View['release'] = !isRelease ? 'none' : (rel?.state === 'confirmed' && (steps.status === undefined || steps.status === 'COMPLETED')) || (!rel && !!steps.spend && next === 'done') ? 'confirmed'
      : seen ? 'sent' : uncertain
  const otherSpend: Gen2View['otherSpend'] = !isRelease && !isTerminalStatus(steps.status) && started ? (!seen ? uncertain : steps.status === 'FUNDS_LOCKED' ? 'refund' : 'other') : 'none'
  // A stored spend the node could not read has its own text: no second "could not check" line, but only when that text is on screen
  // (a closed escrow shows none, so it keeps the generic line).
  const spendTextShown = release === 'unavailable' || otherSpend === 'unavailable'
  return {
    action: needsSigner ? 'open-signer' : next === 'done' ? 'none' : 'wait',
    awaitingSignature: awaiting,
    offerReopenSigner: !!awaiting && !awaiting.expired,
    offerNewRequest: needsSigner && (!awaiting || awaiting.expired),
    offerFileResponse: !!awaiting && !awaiting.expired,
    offerRelease: next === 'sign-spend' && !steps.spend && (rel?.state ?? 'not-broadcast') === 'not-broadcast',
    deposit: !steps.funded ? 'none' : !dc || dc.confirmations === null ? 'unknown' : dc.confirmations >= dc.required ? 'confirmed' : 'seen',
    // 'confirmed' (complete) only once the node closed the escrow; a confirmed-but-open release is still "sent, waiting".
    release,
    releaseProgress: isRelease && seen && rel && rel.state !== 'not-broadcast' && rel.confirmations !== null && steps.status !== undefined && steps.status !== 'COMPLETED' ? { confirmations: rel.confirmations, required: rel.required } : null,
    releaseFinalizing: isRelease && seen && !!rel && rel.state !== 'not-broadcast' && rel.confirmations !== null && rel.confirmations >= rel.required && steps.status !== undefined && steps.status !== 'COMPLETED',
    chainCheckUnavailable: !spendTextShown && ((!!steps.funded && !!dc && dc.confirmations === null) || (seen && rel?.state === 'broadcast' && rel.confirmations === null)), // a stored or unreadable spend has its own text: no second "could not check" line
    otherSpend,
    buyerRefund: (myRole === 'BUYER' || myRole === 'SELLER') && !isRelease && steps.status === 'FUNDS_LOCKED',
    otherSpendProgress: !isRelease && seen && !isTerminalStatus(steps.status) && rel && rel.state !== 'not-broadcast' && rel.confirmations !== null ? { confirmations: rel.confirmations, required: rel.required } : null,
    txids: { deposit: steps.funded?.txid, release: releaseTxid ?? undefined },
    // Only the seller deposits, and the network text names Bitcoin: no block for the buyer or another asset.
    // Nor once the agreed value was seen there. Another value does not hide it: anyone could send dust to that address.
    depositTo: steps.deposit && !steps.funded && !steps.depositObserved && !steps.depositCheckUnavailable && myRole === 'SELLER' && steps.deposit.asset === 'BTC' ? steps.deposit : null,
    doNotResend: !steps.funded && !!steps.depositObserved && myRole === 'SELLER',
    depositUnknown,
    depositNotChecked: !depositUnknown || isTerminalStatus(steps.status) ? null : myRole === 'SELLER' ? 'seller' : myRole === 'BUYER' ? 'buyer' : 'other',
    // recoveryFile absent (the node does not report it yet) is 'not confirmed', never 'generated'.
    recovery: !steps.funded ? 'none' : mine?.recoveryFile === 'generated' ? 'generated' : 'notConfirmed',
  }
}

/** Two separate facts, two separate texts: the BTC deposit (chain) and the payment between the parties (trade). */
export type Gen2Facts = { depositState: Gen2View['deposit']; partiesPaid: boolean }

/** The cooperative refund by agreement (before the payment is marked): the buyer and the seller sign the same transaction; the seller receives. */
export const REFUND_SELECTION = { kind: 'REFUND', cooperative: true } as const

/**
 * The refund by agreement, read ONLY from the node's own answer for this role (its next step and the plans it lists as signed or
 * waiting for this role's signature). The node has no cancel or refuse route and shows a party only its own signatures, so:
 * 'offer' = the seller may ask (nothing asked yet); 'continue' = a plan exists and this seller has not signed it (the signer
 * request expired or the tab was closed); 'seller-signed' = this seller signed, whether the buyer did is not shown to the seller;
 * 'decide' = a plan exists and the buyer has not signed; 'buyer-signed' = the buyer signed, the node closes it at its next tick;
 * 'dead' = the seller signed and the payment was marked first (the node refuses that refund). Only locked funds with no payment
 * marked can have an agreement; anything else is 'none'.
 */
export type RefundAgreement = 'none' | 'offer' | 'continue' | 'seller-signed' | 'decide' | 'buyer-signed' | 'dead'
type PlanRef = { kind: string }
/** The node's own refund-signing block (steps.refundSigning): only the two parties' signatures; null when there is none to show. Absent on an older node. */
export type RefundSigning = { kind: 'REFUND'; path: 'BILATERAL'; txid: string; signedBy: readonly string[]; awaitingParties: readonly string[] } | null | undefined
export function refundAgreement(status: string | undefined, role: string, mine: { next: string; signed: readonly PlanRef[]; pending: readonly PlanRef[] } | undefined, refundSigning?: RefundSigning): RefundAgreement {
  if (!mine || (role !== 'BUYER' && role !== 'SELLER')) return 'none'
  // The node's block when it sends one (never deduced locally); the per-role plan lists only for a node that does not send it yet.
  // With the block null in locked funds the node has already recorded the spend and closed the signing: this role's own signed list is the only evidence left.
  const signed = !refundSigning ? mine.signed.some((p) => p.kind === 'REFUND') : refundSigning.signedBy.includes(role)
  const waiting = refundSigning === undefined ? mine.pending.some((p) => p.kind === 'REFUND') : !!refundSigning && refundSigning.awaitingParties.includes(role)
  // After the payment mark the node sends refundSigning null: 'dead' comes from the status plus this role's own plan list.
  if (status === 'PAYMENT_PENDING') return role === 'SELLER' && mine.signed.some((p) => p.kind === 'REFUND') ? 'dead' : 'none'
  if (status !== 'FUNDS_LOCKED') return 'none'
  if (waiting) return role === 'SELLER' ? 'continue' : 'decide'
  if (signed) return role === 'SELLER' ? 'seller-signed' : 'buyer-signed'
  return role === 'SELLER' && (mine.next === 'wait-for-payment' || mine.next === 'wait-for-other-destination') ? 'offer' : 'none'
}

/**
 * Whether the seller's side of the refund by agreement is held back now, read only from the node: asking for it (allowed.canRequestRefund)
 * or signing the one already asked for (allowed.canSignRefund). 'until' = the buyer can still pay, with the end of that window; 'now' = the
 * node says no for another reason. Only an explicit false holds it: an older node does not send the field.
 */
export function refundHeld(agreement: RefundAgreement, allowed?: { canRequestRefund?: boolean; canSignRefund?: boolean }, deadlines?: { windowEndsAt: string; windowOpen: boolean } | null): { until: string } | 'now' | null {
  const can = agreement === 'offer' ? allowed?.canRequestRefund : agreement === 'continue' ? allowed?.canSignRefund : undefined
  if (can !== false) return null
  return deadlines?.windowOpen ? { until: deadlines.windowEndsAt } : 'now'
}

/** The cooperative release the panel asks the node for: the node refuses a spend request without an explicit kind. */
export const RELEASE_SELECTION = { kind: 'RELEASE', cooperative: true } as const

/**
 * The node records the spend plan on the first spend request. When it says next = 'request-spend' this role is the one that
 * asks (the seller for the cooperative release, the favoured party after a ruling; the node says so only with the fee fitting now),
 * whatever the status and whatever this role signed before (a refund that died when the payment was marked does not count).
 * An older node that answers 'wait-for-spend' keeps the previous rule: release started and nothing signed yet.
 */
export function spendStepOpen(status: string, next: Gen2Next, signedCount: number): boolean {
  if (next === 'request-spend') return true
  return next === 'wait-for-spend' && status === 'PAYMENT_PENDING' && signedCount === 0
}

/** The plans of the due spend this role signed: a refund signed before the payment was marked is dead and is not one of them. */
export const signedSpendCount = (signed: readonly { kind: string }[]): number => signed.filter((p) => p.kind !== 'REFUND').length

/**
 * The spend due now, read only from the node: spendFee while no plan of it exists, spendSigning once one does (the node then sends spendFee null).
 * A decided spend keeps its own path after the plan is created, so leaving the signer and coming back asks for the same spend.
 */
export const dueSpend = (steps: { spendFee?: { kind: string; path: string } | null; spendSigning?: { kind: string; path: string } | null }): { kind: string; path: string } | null => steps.spendFee ?? steps.spendSigning ?? null

/**
 * Whether the due spend is this role's to ask for or sign. With a plan, only a party it still waits for: the role's own list may carry the plan of an earlier decision.
 * In a dispute without a plan, only the favored party the node asks to start it. With neither field set the node has no spend to ask for; an older node sends none of them.
 */
export function spendTurn(status: string, role: string, next: Gen2Next, signedCount: number, steps: { spendFee?: { kind: string; path: string } | null; spendSigning?: { awaitingParties: readonly string[] } | null }): boolean {
  if (next !== 'sign-spend' && !spendStepOpen(status, next, signedCount)) return false
  if (status !== 'PAYMENT_PENDING' && status !== 'DISPUTED') return true // the refund by agreement has its own reading (refundAgreement)
  if (steps.spendSigning) return steps.spendSigning.awaitingParties.includes(role)
  if (status === 'DISPUTED') return next === 'request-spend' && !!steps.spendFee && steps.spendFee.kind === (role === 'BUYER' ? 'RELEASE' : 'REFUND')
  return !(steps.spendFee === null && steps.spendSigning === null)
}

/** The seller checks the payment before signing a release by agreement, also after a refund request that the payment mark closed ('dead'). A decided spend asks for no such check. */
export const releaseCheckOpen = (role: string, kind: string | undefined, agreement: RefundAgreement, due: { path: string } | null): boolean =>
  role === 'SELLER' && kind === 'spend' && (agreement === 'none' || agreement === 'dead') && (!due || due.path === 'BILATERAL')

/** The signing button names what is signed: a refund is not a release (the signer already says which). */
export const spendActionKey = (fee: { kind: string } | null | undefined): 'escrow.gen2.action.spend' | 'escrow.gen2.action.spendRefund' => (fee?.kind === 'REFUND' ? 'escrow.gen2.action.spendRefund' : 'escrow.gen2.action.spend')

/**
 * A decision went to the other party. Read from the node's own spend plan once it exists (REFUND pays the seller, RELEASE the buyer; the cooperative
 * BILATERAL path is never a decision), and before the plan exists from the recorded ruling of the arbiter (SPLIT favors nobody).
 */
export const decisionAgainstMe = (fee: { kind: string; path: string } | null | undefined, role: 'BUYER' | 'SELLER', ruling?: string | null): boolean => {
  if (fee && fee.path === 'BILATERAL') return false
  const kind = fee ? fee.kind : ruling
  return (kind === 'REFUND' && role === 'BUYER') || (kind === 'RELEASE' && role === 'SELLER')
}

/**
 * What the spend request names. The cooperative release (both parties) names its kind and says so; a spend decided by a ruling names only
 * its kind: the node refuses it if the decision is another one by then, and cooperative would ask for the path that needs the loser's signature.
 */
export function spendSelection(fee: { kind: string; path: string } | null | undefined): { kind?: 'RELEASE' | 'REFUND'; cooperative?: boolean } {
  if (fee && fee.path !== 'BILATERAL') return { kind: fee.kind === 'REFUND' ? 'REFUND' : 'RELEASE' }
  return fee?.kind === 'REFUND' ? { ...REFUND_SELECTION } : { ...RELEASE_SELECTION }
}

/**
 * What the screen may say about the payment between the parties. Sails never confirms a fiat payment: the only
 * fact is the buyer's own recorded action. The node moves the escrow to PAYMENT_PENDING only when the buyer marks it sent, so
 * that status is the recorded mark; before it (FUNDS_LOCKED) the buyer has not marked it. Any other status says nothing
 * (never "confirmed", and never derived from COMPLETED).
 */
export const paymentLine = (status: string | undefined): 'marked' | 'notMarked' | null => status === 'PAYMENT_PENDING' ? 'marked' : status === 'FUNDS_LOCKED' ? 'notMarked' : null

/**
 * One reading of "the node closed this escrow", for both roles, the panel and the page. The page and the panel read the
 * escrow separately, so either one may see the end first: whichever does, both must then show the same outcome.
 */
export const isTerminalStatus = (status: string | undefined): boolean => status === 'COMPLETED' || status === 'REFUNDED' || status === 'SPLIT'

/** The release is confirmed on the network: the "waiting for the other party" and "payment not confirmed" lines no longer apply. */
export const releaseIsFinal = (v: Gen2View) => v.release === 'confirmed'

const KIND_NEXT: Record<string, Gen2Next[]> = {
  key: ['register-key'], possession: ['prove-possession'], policy: ['confirm-descriptor'],
  destination: ['authorize-destination'], spend: ['request-spend', 'sign-spend', 'wait-for-spend'],
}
/** The node already moved this role past the step an answer was for (e.g. "already recorded" on a repeated return): the answer is done, not a failure. */
export const roundObsolete = (kind: string, next: Gen2Next): boolean => !!KIND_NEXT[kind] && !KIND_NEXT[kind].includes(next)

// Recovery file: a RECOMMENDED step the SCREEN offers right before the destination (the node never puts it in `next`).
// 'Do it later' (skipped, kept per negotiation) goes straight to the destination and the prompt never comes back for it.
// The generate/regenerate button stays available whenever the deposit is bound ('regenerate'); the node only says 'generated'.
export type RecoveryUi = 'none' | 'prompt' | 'regenerate'
export function recoveryUi(recovery: Gen2View['recovery'], next: Gen2Next, skipped: boolean): RecoveryUi {
  if (recovery === 'none') return 'none'
  if (recovery === 'notConfirmed' && next === 'authorize-destination' && !skipped) return 'prompt'
  return 'regenerate'
}

// Who may do what in the panel (the node's own role rules: only the seller binds the deposit, only the buyer marks the payment).
export const bindOpen = (next: Gen2Next, role: string) => next === 'bind-deposit' && role === 'SELLER'
export const markPaymentOpen = (next: Gen2Next, role: string, agreement: RefundAgreement = 'none', proceed = false, refundRecorded = false) => role === 'BUYER' && !refundRecorded && agreement !== 'buyer-signed' && (next === 'mark-payment' || (next === 'sign-spend' && agreement === 'decide' && proceed)) // a pending refund plan puts 'sign-spend' ahead of the mark in the node's order; the buyer may still pay; after the buyer signed the refund the node refuses the mark, so it is not offered
/**
 * Whether the buyer may be guided to pay (the node's own rule: both destinations authorized, which is when its next step for
 * the buyer is to mark the payment). 'mine' = the buyer's own destination is the missing one, 'other' = the seller's is.
 * Anyone else, and a buyer whose escrow moved past locked funds (already marked or closed), is never held back by this.
 */
/**
 * 'hold' = the buyer's step is the payment, but the node says not to pay now (allowed.canPay false: the payment window ended, for example).
 * 'blocked' = nor does it take the payment mark (allowed.canMark false), so nothing on the screen may tell the buyer to mark it.
 */
export type PayGate = 'open' | 'mine' | 'other' | 'refund' | 'choose' | 'wait' | 'hold' | 'blocked' | 'unproven' | 'refundSigned' | 'signedByMe'

/**
 * Why the node takes no payment mark, only where its own answer leaves one reason. 'signedByMe' = the buyer already signed the refund by agreement;
 * 'refundSigned' = only the seller did (that alone never closes the mark: the deposit is not proven now, and the buyer must not sign).
 * 'unproven' = its next step is still the mark, which it says only with an active trade, both destinations, no spend and no buyer's signature on
 * the refund: what is left is a deposit it could not prove now. Anything else has no reason to show. Both texts name the dispute, so it must be open.
 */
export const markRefusal = (next: string | undefined, allowed: { canMark?: boolean; canDispute?: boolean } | undefined, refundSigning: RefundSigning): 'unproven' | 'refundSigned' | 'signedByMe' | null =>
  allowed?.canMark !== false || !allowed.canDispute ? null : refundSigning?.signedBy.includes('BUYER') ? 'signedByMe' : refundSigning?.signedBy.length ? 'refundSigned' : next === 'mark-payment' ? 'unproven' : null

/**
 * What the buyer who has not signed is told next to the refund request. 'pay' = the mark is taken (or the node does not say): the usual warning.
 * 'dont-sign' = no mark now, so whoever already paid must not sign and opens a dispute; nothing there may offer or order the payment mark.
 * 'closed' = neither the mark nor the dispute: no signature is offered until the next reading.
 */
export const refundDecision = (allowed: { canMark?: boolean; canDispute?: boolean } | undefined): 'pay' | 'dont-sign' | 'closed' =>
  allowed?.canMark !== false ? 'pay' : allowed.canDispute ? 'dont-sign' : 'closed'
export function payGate(role: string, status: string | undefined, next: Gen2Next | undefined, agreement: RefundAgreement = 'none', proceed = false, refundRecorded = false, canPay?: boolean, canMark?: boolean): PayGate {
  if (role !== 'BUYER' || status !== 'FUNDS_LOCKED') return 'open'
  // A refund spend of these funds is already stored (whatever else the node says): nobody is guided to pay or to mark a payment.
  if (refundRecorded) return 'refund'
  // The buyer signed the refund: the node now refuses the payment mark, so no payment guidance. While the buyer has NOT signed, the
  // two choices stay, but the payment details stay hidden until the buyer picks "follow with the payment" and the panel has read
  // from the node that this is still possible (proceed).
  if (agreement === 'buyer-signed') return 'refund'
  // Only an explicit false closes it: an older node does not send the field, and its own next step keeps the rule.
  const pay = canMark === false ? 'blocked' : canPay === false ? 'hold' : 'open'
  if (agreement === 'decide') return pay === 'open' && !proceed ? 'choose' : pay
  if (next === 'mark-payment') return pay
  // Fail closed: only the node's own 'mark-payment' opens the payment details; 'other' only when it says the other destination is missing (or its answer is absent);
  // any other next step shows no payment instruction and no 'waiting for the address' title ('wait').
  if (next === 'authorize-destination') return 'mine'
  return next === 'wait-for-other-destination' || next === undefined ? 'other' : 'wait'
}

/**
 * What the page may show the buyer from that gate. The payment opens only on the node's last answer: after a failed read, or while a refund
 * the buyer signed waits in this tab for the node, it is closed; and when the page and the steps disagree about the funds being locked, one of
 * the two is older, so nobody is guided until they agree.
 */
export function shownPayGate(gate: PayGate, now: { role: string; steps: string | undefined; page: string | undefined; readFailed: boolean; refundWaiting: boolean }): PayGate {
  if (now.role !== 'BUYER' || (now.steps && now.steps !== 'FUNDS_LOCKED' && now.page !== 'FUNDS_LOCKED')) return gate
  if (now.refundWaiting && (gate === 'open' || gate === 'hold' || gate === 'choose')) return 'blocked'
  if (now.readFailed && (gate === 'open' || gate === 'hold')) return 'blocked'
  return now.page === 'FUNDS_LOCKED' && now.steps !== 'FUNDS_LOCKED' ? 'wait' : gate
}

const ACTIONABLE: Gen2Next[] = ['register-key', 'prove-possession', 'confirm-descriptor', 'authorize-destination', 'request-spend', 'sign-spend', 'bind-deposit', 'mark-payment']
/** The parties the node itself asks to act now (its next step for that role is something the person does). Never deduced from the status. */
export function nodeActors(roles: readonly { role: string; next: string }[]): Array<'buyer' | 'seller'> {
  const out: Array<'buyer' | 'seller'> = []
  for (const r of roles) if ((r.role === 'BUYER' || r.role === 'SELLER') && (ACTIONABLE as string[]).includes(r.next)) out.push(r.role === 'BUYER' ? 'buyer' : 'seller')
  return out
}

/** This role already authorized its own destination and the node waits for the other one's: the only thing missing. */
export const waitsForOtherDestination = (next: Gen2Next) => next === 'wait-for-other-destination'
export const waitsForPayment = (next: Gen2Next, role: string) => next === 'wait-for-payment' && role === 'SELLER'

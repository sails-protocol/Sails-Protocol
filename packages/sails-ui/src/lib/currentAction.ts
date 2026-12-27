/**
 * Who must act now, and what the next permitted action is, from the
 * viewer's point of view. Gating is identical to the former
 * EscrowActions.tsx (which mirrored escrow.service.ts's ownership rules):
 * seller + CREATED -> lock, buyer + FUNDS_LOCKED -> mark payment sent,
 * seller + PAYMENT_PENDING -> release; either party may open a dispute
 * unless the status is COMPLETED, DISPUTED or REFUNDED.
 */
import type { EscrowStatus } from '../types'
import { t } from '../i18n'

export type CurrentActionKind = 'createEscrow' | 'lock' | 'markPaymentSent' | 'release' | 'expiryRecovery'

export interface CurrentAction {
  tone: 'action' | 'waiting' | 'terminal' | 'attention'
  actorLabel: string
  title: string
  description: string
  primary?: { action: CurrentActionKind; label: string }
  canDispute: boolean
}

// `releaseUnavailable`: the escrow type needs a signing round this interface cannot sign
// (LIGHTNING_HODL / SAFE_GUARD_EVM), so no release is offered — it would dead-end.
// `releaseInPanel` (Gen-2): the deposit record, the payment mark and the release are done in the escrow panel; the old buttons would duplicate it (and "Liberar fundos" would be refused by the node).
// `signingUnavailable`: a release signing round exists but this interface cannot offer the signature
// (MULTISIG_SIGNING_HOLD, unverified terms): never ask the seller to "Liberar" next to a blocked round.
// `send` (funded MULTISIG in a closed status): whether the node has recorded the payout transaction. It never says
// "confirmed": the node exposes no confirmation depth.
// `deadlinePassed`: FUNDS_LOCKED past escrow.expiresAt but the node has not recorded the expiry yet; never urge a payment then.
export function deriveCurrentAction({ status, isBuyer, isSeller, releaseUnavailable = false, releaseInPanel = false, signingUnavailable = false, deadlinePassed = false, releaseSent = false, mySignTurn = false, refundRecorded = false, payGate = 'open', send }: { payGate?: 'open' | 'mine' | 'other' | 'refund' | 'choose' | 'wait' | 'hold' | 'blocked' | 'unproven' | 'refundSigned' | 'signedByMe' | 'loading'; refundRecorded?: boolean; releaseSent?: boolean; mySignTurn?: boolean; send?: 'recorded' | 'unrecorded'; status: EscrowStatus; isBuyer: boolean; isSeller: boolean; releaseUnavailable?: boolean; releaseInPanel?: boolean; signingUnavailable?: boolean; deadlinePassed?: boolean }): CurrentAction {
  const canDispute = (isBuyer || isSeller) && status !== 'COMPLETED' && status !== 'DISPUTED' && status !== 'REFUNDED' && status !== 'SPLIT'
  const party = isBuyer || isSeller

  const watching = () => t(party ? 'escrow.actor.waiting' : 'escrow.actor.following')

  if (send === 'unrecorded' && (status === 'COMPLETED' || status === 'REFUNDED' || status === 'SPLIT')) {
    return { tone: 'attention', actorLabel: t('escrow.actor.waiting'), title: t('escrow.action.sendUnrecorded.title'), description: t('escrow.action.sendUnrecorded.description'), canDispute }
  }
  const closed = () => t(send === 'recorded' ? 'escrow.action.sendRecorded' : 'escrow.action.noMoreActions')

  switch (status) {
    case 'CREATED':
      return isSeller
        ? { tone: 'action', actorLabel: t('escrow.actor.sellerNeeded'), title: t('escrow.action.lock.title'), description: t('escrow.action.lock.description'), ...(releaseInPanel ? {} : { primary: { action: 'lock' as const, label: t('escrow.action.lock.label') } }), canDispute }
        : { tone: 'waiting', actorLabel: watching(), title: t('escrow.action.waitLock.title'), description: t('escrow.action.noPaymentBeforeLock'), canDispute }
    case 'FUNDS_LOCKED':
      if (party && deadlinePassed) {
        return isBuyer
          ? { tone: 'attention', actorLabel: t('escrow.actor.buyer'), title: t('escrow.state.expired'), description: t('escrow.action.deadline.buyer'), canDispute }
          : { tone: 'attention', actorLabel: t('escrow.actor.seller'), title: t('escrow.state.expired'), description: t('escrow.action.deadline.seller'), canDispute }
      }
      // Gen-2: the node asks the buyer to pay only once both destinations are authorized; until then say which one is missing.
      // The node's first answer has not arrived: guide neither to pay nor to wait for anyone.
      if (isBuyer && payGate === 'loading') return { tone: 'waiting', actorLabel: watching(), title: t('common.loading'), description: '', canDispute }
      if (isBuyer && payGate === 'mine') return { tone: 'action', actorLabel: t('escrow.actor.buyerNeeded'), title: t('escrow.action.authDestination.title'), description: t('escrow.action.authDestination.description'), canDispute }
      // A refund request by agreement is open for these funds: neither pay nor wait for a payment; the escrow panel says what to do.
      // The seller asked for a refund by agreement and the buyer has not chosen yet: no payment details; the panel offers both choices.
      if (isBuyer && payGate === 'choose') return { tone: 'action', actorLabel: t('escrow.actor.buyerNeeded'), title: t('escrow.action.refundChoose.title'), description: t('escrow.action.refundChoose.description'), canDispute }
      if (isBuyer && payGate === 'refund') return { tone: 'waiting', actorLabel: watching(), title: t('escrow.action.refundRequested.title'), description: t('escrow.action.refundRequested.description'), canDispute }
      // The node says not to pay now (its payment window ended, for example); a buyer who already paid can still say so in the panel.
      if (isBuyer && payGate === 'hold') return { tone: 'attention', actorLabel: t('escrow.actor.buyer'), title: t('escrow.action.payHold.title'), description: t('escrow.action.payHold.description'), canDispute }
      // Nor does it take the payment mark: no order to mark it, and no button for it in the panel.
      if (isBuyer && (payGate === 'blocked' || payGate === 'unproven' || payGate === 'refundSigned' || payGate === 'signedByMe')) return { tone: 'attention', actorLabel: t('escrow.actor.buyer'), title: t('escrow.action.payHold.title'),
        description: payGate === 'unproven' ? t('escrow.action.payHold.depositUnconfirmed') : payGate === 'refundSigned' ? t('escrow.action.refundStarted.alreadyPaid') : payGate === 'signedByMe' ? t('escrow.error.refundSignedByBuyer') : '', canDispute }
      // Neutral, no instruction: the unknown next step of the buyer, and the seller once a refund spend is stored (nobody waits for the payment mark).
      if ((isBuyer && payGate === 'wait') || (isSeller && refundRecorded)) return { tone: 'waiting', actorLabel: watching(), title: t('escrow.gen2.wait'), description: '', canDispute }
      if (isBuyer && payGate === 'other') return { tone: 'waiting', actorLabel: watching(), title: t('escrow.action.waitDestination.title'), description: t('escrow.action.waitDestination.description'), canDispute }
      return isBuyer
        ? { tone: 'action', actorLabel: t('escrow.actor.buyerNeeded'), title: t('escrow.action.markPaid.title'), description: t('escrow.action.markPaid.description'), ...(releaseInPanel ? {} : { primary: { action: 'markPaymentSent' as const, label: t('escrow.action.markPaid.label') } }), canDispute }
        : { tone: 'waiting', actorLabel: watching(), title: t('escrow.action.waitMarkPaid.title'), description: t('escrow.action.waitMarkPaid.description'), canDispute }
    case 'PAYMENT_PENDING':
      if (party && signingUnavailable) {
        return { tone: 'attention', actorLabel: t(isSeller ? 'escrow.actor.seller' : 'escrow.actor.buyer'), title: t('escrow.action.signingUnavailable.title'), description: t('escrow.action.signingUnavailable.description'), canDispute }
      }
      if (isSeller && releaseUnavailable) {
        return { tone: 'attention', actorLabel: t('escrow.actor.seller'), title: t('escrow.action.releaseUnavailable.title'), description: t('escrow.action.releaseUnavailable.description'), canDispute }
      }
      // Gen-2: the release is already on the network (reported by the escrow panel): nobody is "waiting for the seller" any more.
      if (party && releaseSent) return { tone: 'waiting', actorLabel: watching(), title: t('escrow.action.releaseSent.title'), description: t('escrow.action.releaseSent.description'), canDispute }
      // Gen-2 cooperative release: the node asks THIS party (either side) for a signature, so it is not "waiting for the seller".
      if (party && mySignTurn) return { tone: 'action', actorLabel: t(isSeller ? 'escrow.actor.sellerNeeded' : 'escrow.actor.buyerNeeded'), title: t('escrow.action.signRelease.title'), description: t('escrow.action.signRelease.description'), canDispute }
      return isSeller
        ? { tone: 'action', actorLabel: t('escrow.actor.sellerNeeded'), title: t('escrow.action.release.title'), description: t('escrow.action.release.description'), ...(releaseInPanel ? {} : { primary: { action: 'release' as const, label: t('escrow.action.release.label') } }), canDispute }
        : releaseInPanel // Gen-2: the node does not say who is still missing, so never name the seller
          ? { tone: 'waiting', actorLabel: watching(), title: t('escrow.action.waitSignatures.title'), description: t('escrow.action.waitSignatures.description'), canDispute }
          : { tone: 'waiting', actorLabel: watching(), title: t('escrow.action.waitRelease.title'), description: t('escrow.action.waitRelease.description'), canDispute }
    case 'COMPLETED':
      return { tone: 'terminal', actorLabel: t('escrow.actor.closed'), title: t('escrow.state.completed'), description: closed(), canDispute }
    case 'REFUNDED':
      return { tone: 'terminal', actorLabel: t('escrow.actor.closed'), title: t('escrow.state.refunded'), description: closed(), canDispute }
    case 'SPLIT':
      return { tone: 'terminal', actorLabel: t('escrow.actor.outcome'), title: t('escrow.state.split'), description: t('escrow.action.split.description'), canDispute }
    case 'DISPUTED':
      return { tone: 'attention', actorLabel: t('escrow.state.disputed'), title: t('escrow.action.disputed.title'), description: t('escrow.action.disputed.description'), canDispute }
    case 'EXPIRED':
      // The node lets only the seller ask for this (initiateExpiryRecovery): it opens a dispute, so no second dispute link.
      if (isSeller) {
        return { tone: 'action', actorLabel: t('escrow.actor.sellerNeeded'), title: t('escrow.state.expired'), description: t('escrow.action.expired.seller'), primary: { action: 'expiryRecovery', label: t('escrow.action.expired.recover') }, canDispute: false }
      }
      return { tone: 'attention', actorLabel: t('escrow.actor.deadlinePassed'), title: t('escrow.state.expired'), description: t(isBuyer ? 'escrow.action.expired.buyer' : 'escrow.action.expired.description'), canDispute }
  }
}

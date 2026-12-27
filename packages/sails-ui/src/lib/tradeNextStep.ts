import type { EscrowStatus } from '../types'
import { deriveCurrentAction, type CurrentActionKind } from './currentAction'
import { t } from '../i18n'

// One message per action: lower-casing a translated title breaks German nouns and word order.
const YOUR_TURN = {
  createEscrow: 'escrow.nextStep.createEscrow',
  lock: 'escrow.nextStep.lock',
  markPaymentSent: 'escrow.nextStep.markPaymentSent',
  release: 'escrow.nextStep.release',
  expiryRecovery: 'escrow.nextStep.expiryRecovery',
} as const satisfies Record<CurrentActionKind, string>

export interface TradeNextStep {
  yourTurn: boolean
  text: string
}

/**
 * The viewer's next step for a trade row in a list. `escrowStatus` is
 * `undefined` when the trade has no escrow yet (Trade.tsx's own rule:
 * the seller creates it) and `null` when an escrow exists but its status
 * could not be loaded, in which case there is no honest next step to show.
 */
/**
 * `ctx.gen2`: the escrow is a Gen-2 one, whose real steps (keys, deposit, destination, signatures) are finer than its status,
 * so the status would name the wrong step: the row only points to the trade. `ctx.agreement`: the payment agreement comes
 * before any escrow, so "create the escrow" is not yet the next step. Neither claims a turn it cannot know.
 */
export function tradeNextStep(escrowStatus: EscrowStatus | null | undefined, role: { isBuyer: boolean; isSeller: boolean }, ctx: { gen2?: boolean; agreement?: boolean } = {}): TradeNextStep | null {
  if (escrowStatus === null) return null
  if (ctx.gen2 && escrowStatus !== undefined && escrowStatus !== 'COMPLETED' && escrowStatus !== 'DISPUTED') return { yourTurn: false, text: t('escrow.nextStep.openTrade') }
  if (escrowStatus === undefined && ctx.agreement) return { yourTurn: false, text: t('escrow.nextStep.agreement') }
  if (escrowStatus === undefined) {
    return role.isSeller ? { yourTurn: true, text: t(YOUR_TURN.createEscrow) } : { yourTurn: false, text: t('escrow.action.waitCreate.title') }
  }
  const action = deriveCurrentAction({ status: escrowStatus, ...role })
  if (action.tone === 'action' && action.primary) return { yourTurn: true, text: t(YOUR_TURN[action.primary.action]) }
  return { yourTurn: false, text: action.title }
}

import { t } from '../i18n'

/** Title of the dispute reason: names who wrote it, and falls back to the plain title when the opener is not recorded. */
export const disputeReasonTitle = (openedBy: string | null | undefined, partyLabel: (participantId: string) => string): string =>
  openedBy ? t('trade.dispute.reasonBy', { party: partyLabel(openedBy) }) : t('trade.dispute.reason')

/** Phrase for "dispute opened {by whom}": the preposition is part of it, so no language gets a capital in mid-sentence ("por Vendedor"). */
export const disputeOpenedByKey = (openedBy: string | null | undefined, who: { userId?: string; buyerId?: string; sellerId?: string }) =>
  (openedBy && openedBy === who.userId ? 'trade.dispute.byYou'
    : openedBy && openedBy === who.buyerId ? 'trade.dispute.byBuyer'
    : openedBy && openedBy === who.sellerId ? 'trade.dispute.bySeller'
    : 'trade.dispute.byOther') as 'trade.dispute.byYou' | 'trade.dispute.byBuyer' | 'trade.dispute.bySeller' | 'trade.dispute.byOther'

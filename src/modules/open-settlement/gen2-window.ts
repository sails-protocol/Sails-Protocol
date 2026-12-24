/**
 * The Gen-2 payment window (prazos v6 §1.2), derived from recorded facts only: nothing is written for it.
 *
 * - Its length is `paymentWindowMinutes` of the escrow's committed V3 terms (both parties signed it). A V2 pair has no
 *   window: the behaviour is the one before the window existed.
 * - It starts at the later of the two payout-address authorizations (BUYER and SELLER) for the escrow's bound deposit;
 *   with only one, or none, there is no window. The deposit is never re-bound, so a reorg never restarts it.
 * - Open while the escrow is FUNDS_LOCKED, its funding is certain and the database clock is before the end.
 *
 * The window only changes what is allowed (the seller's refund signature, the screen's instructions). Its end moves no
 * BTC, changes no row and never closes the dispute.
 */
import { Prisma } from '@prisma/client'
import { prisma } from '../../common/database'
import { escrowFundingEvidenceService } from './escrow-funding-evidence.service'

type Db = Prisma.TransactionClient | typeof prisma

export interface Gen2PaymentWindow {
  minutes: number
  startsAt: Date
  endsAt: Date
  /** Open now, by the database clock read in the caller's transaction. */
  open: boolean
}

/** The window of this escrow, or null when it has none (V2 terms, an authorization missing, no bound deposit). */
export async function gen2PaymentWindow(escrowId: string, db: Db = prisma): Promise<Gen2PaymentWindow | null> {
  const escrow = await db.escrow.findUnique({
    where: { id: escrowId },
    select: { type: true, status: true, txLockId: true, txLockVout: true, commitmentPair: { select: { trade: true } } },
  })
  const terms = (escrow?.commitmentPair?.trade ?? null) as { commitmentVersion?: unknown; paymentWindowMinutes?: unknown } | null
  if (!escrow || !terms || terms.commitmentVersion !== 3 || typeof terms.paymentWindowMinutes !== 'number' || !Number.isInteger(terms.paymentWindowMinutes)) return null
  if (!escrow.txLockId || escrow.txLockVout === null || escrow.txLockVout === undefined) return null
  const authorizations = await db.gen2DestinationAuthorization.findMany({
    where: { escrowId, fundingTxid: escrow.txLockId, fundingVout: escrow.txLockVout, role: { in: ['BUYER', 'SELLER'] } },
    select: { role: true, createdAt: true },
  })
  if (!['BUYER', 'SELLER'].every((role) => authorizations.some((a) => a.role === role))) return null
  const startsAt = new Date(Math.max(...authorizations.map((a) => a.createdAt.getTime())))
  const endsAt = new Date(startsAt.getTime() + terms.paymentWindowMinutes * 60_000)
  const [{ t }] = await db.$queryRaw<Array<{ t: Date }>>`SELECT clock_timestamp() AS t`
  const certain = !(await escrowFundingEvidenceService.isFundingUnproven({ id: escrowId, type: escrow.type }, db === prisma ? undefined : db as Prisma.TransactionClient))
  return { minutes: terms.paymentWindowMinutes, startsAt, endsAt, open: escrow.status === 'FUNDS_LOCKED' && certain && t.getTime() < endsAt.getTime() }
}

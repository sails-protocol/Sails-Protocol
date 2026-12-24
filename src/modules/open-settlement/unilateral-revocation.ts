/**
 * When a party may cancel a trade on its own: only while no deposit exists for it. `Escrow.status === CREATED` does not
 * say that: a Bitcoin address can be paid before the node records it, and a wallet transfer can have left. Past that
 * point the trade ends through payment, refund or dispute.
 *
 * Bitcoin escrows with an address are read on the chain first, outside any lock (`readBeforeCancel`); then the escrow is
 * read again under its lock (`revocationBlocker`). A deposit that arrives between the two, or later, is not lost: the
 * settlement reconciliation records it (reconcileInterruptedLocks) and it can be refunded.
 */
import type { Prisma } from '@prisma/client'
import { prisma } from '../../common/database'
import { AppError } from '../../common/errors'
import { childLogger } from '../../common/logger'
import { btcDecimalToSats } from './btc-amount'
import { DEPOSIT_RECORDING_TYPES } from './escrow-funding-evidence.service'

const log = childLogger('open-settlement')

type RevocableEscrow = { id: string; type: string; status: string; multisigAddr: string | null; txLockId: string | null }

/** The address a deposit could be sent to, as committed (a Gen-2 address counts from its policy, before it is shown). */
export async function committedAddress(db: Prisma.TransactionClient, escrow: { id: string; type: string; multisigAddr: string | null }): Promise<string | null> {
  if (escrow.type !== 'MULTISIG_TAPROOT') return escrow.multisigAddr
  const where = { where: { escrowId: escrow.id }, select: { address: true } } as const
  return ((await db.gen2EscrowPolicy.findUnique(where)) ?? (await db.gen2EscrowPublicPolicy.findUnique(where)))?.address ?? null
}

/** The outputs at a Gen-2 address. On signet, only once the explorer is known to serve the public signet: another chain answers "empty". On regtest nothing is compared. */
export async function gen2OutputsAt(address: string) {
  await (await import('./gen2-escrow.service')).assertGen2Chain()
  return (await import('./multisig.provider')).fetchAddressUtxos(address)
}

/** Reads the address's outputs, unconfirmed included. Refuses with one or more of the exact amount, and when it cannot read. Returns the address read, null when there is none. */
export async function readBeforeCancel(escrow: RevocableEscrow & { tradeId: string; lockedAmount: unknown }): Promise<string | null> {
  if (!DEPOSIT_RECORDING_TYPES.has(escrow.type) || escrow.status !== 'CREATED' || escrow.txLockId) return null
  const address = await committedAddress(prisma, escrow)
  if (!address) return null
  // Loaded only here: nothing else a trade does needs the Bitcoin provider.
  const { multisigProvider } = await import('./multisig.provider')
  let exact: boolean
  let others: number
  try {
    if (escrow.type === 'MULTISIG') {
      const view = await multisigProvider.observeDeposits({ ...escrow } as unknown as Parameters<typeof multisigProvider.observeDeposits>[0])
      if (!view.source.available) throw new Error('explorer unavailable')
      exact = view.deposits.some((d) => d.classification === 'EXACT_CANDIDATE')
      others = view.deposits.filter((d) => d.classification === 'AMOUNT_MISMATCH').length
    } else {
      const expected = btcDecimalToSats(String(escrow.lockedAmount))
      const values = (await gen2OutputsAt(address)).map((u) => u.value)
      exact = values.includes(expected)
      others = values.length
    }
  } catch (err) {
    log.warn({ escrowId: escrow.id, err: err instanceof Error ? err.message : err }, 'cancel refused: the deposit address could not be read')
    throw new AppError(`Trade ${escrow.tradeId} was not cancelled: its deposit address could not be read, so a deposit cannot be ruled out. Try again in a few minutes.`, 503, 'TRADE_DEPOSIT_UNREADABLE')
  }
  if (exact) {
    throw new AppError(
      `Trade ${escrow.tradeId} cannot be cancelled: its deposit was already sent. Once it is recorded, the trade ends through payment or refund. ` +
      "A refund is not automatic: it needs the buyer's signature or a dispute ruling, and either party can open the dispute.",
      409, 'TRADE_DEPOSIT_FOUND')
  }
  // Another value never blocks (anyone could send dust to stop a cancel). The reconciliation reports it for review on every pass.
  if (others) log.warn({ escrowId: escrow.id, outputs: others }, 'trade cancelled with another amount at its deposit address: manual review')
  return address
}

/**
 * WdkTransferAttempt states that prove transfer() was never submitted or delivered nothing (wdk-execution-truth.ts).
 * Every other state, or any future one, means funds may have moved.
 */
const WDK_NOTHING_MOVED: ReadonlySet<string> = new Set(['PREPARED', 'FAILED_BEFORE_SUBMISSION', 'REVERTED'])

/** Why the trade can no longer be cancelled by one party, or null while it can. Call it under the escrow lock. */
export async function revocationBlocker(tx: Prisma.TransactionClient, escrow: RevocableEscrow, readAddress: string | null): Promise<string | null> {
  if (escrow.status !== 'CREATED') return `its escrow is ${escrow.status}`
  if (escrow.txLockId) return 'its escrow already has a recorded deposit'
  switch (escrow.type) {
    case 'MOCK':
      return null
    case 'MULTISIG':
    case 'MULTISIG_TAPROOT':
      return (await committedAddress(tx, escrow)) === readAddress ? null : 'its deposit address was created meanwhile; reload and try again'
    case 'LIGHTNING_HODL':
      return escrow.multisigAddr ? 'its escrow has a funding address, which may already hold funds' : null
    case 'WDK_USDT_EVM': {
      const attempts = await tx.wdkTransferAttempt.findMany({ where: { escrowId: escrow.id }, select: { status: true } })
      const moved = attempts.find((a) => !WDK_NOTHING_MOVED.has(a.status))
      return moved ? `its escrow has a ${moved.status} transfer attempt, so funds may have moved` : null
    }
    default:
      return `its escrow type ${escrow.type} has no proof that it is unfunded`
  }
}

/** A cancelled trade takes no key and creates no address. Call it under the escrow lock, the one a cancel takes. */
export async function assertTradeNotCancelled(tx: Prisma.TransactionClient, tradeId: string): Promise<void> {
  const trade = await tx.trade.findUnique({ where: { id: tradeId }, select: { status: true } })
  if (trade?.status === 'CANCELLED') throw new AppError(`Trade ${tradeId} is cancelled: its escrow takes no key and gives no deposit address. Do not send a deposit.`, 409, 'TRADE_CANCELLED')
}

/** The address of a cancelled trade is not given out while nothing is recorded there. A finished escrow keeps its own. */
export function hideCancelledAddress<E extends { multisigAddr: string | null; txLockId: string | null } | null>(tradeStatus: string | undefined, escrow: E): E {
  return escrow && tradeStatus === 'CANCELLED' && !escrow.txLockId ? { ...escrow, multisigAddr: null } : escrow
}

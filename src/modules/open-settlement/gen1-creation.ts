import { AppError } from '../../common/errors'

/**
 * Gen-1 escrows (MULTISIG, the P2WSH escrow): new creation is closed by this code constant, changed only by a reviewed
 * commit, never by environment. Every existing Gen-1 escrow keeps all its steps (lock, payment, release, refund,
 * dispute, recovery): only creation reads this, through escrow.service.ts's resolveEscrowType(). A BTC request without
 * a type takes its committed pair's rail; on a MULTISIG pair, or with no committed pair, it resolves to MULTISIG and is
 * refused here too. A Gen-1 request is never switched to MULTISIG_TAPROOT.
 */
export const GEN1_CREATION_OPEN = false

export function assertGen1CreationOpen(type: string): void {
  if (type === 'MULTISIG' && !GEN1_CREATION_OPEN) {
    throw new AppError('New Gen-1 (MULTISIG) escrows are closed: create a MULTISIG_TAPROOT escrow, asked for by name.', 409, 'GEN1_CREATION_CLOSED')
  }
}

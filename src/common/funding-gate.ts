/**
 * Funding is closed unless the operator opens it explicitly: FUNDING_OPEN=true (the literal "true" only).
 *
 * While closed, no NEW funding can start:
 *   - createEscrow() refuses, so no new escrow is born;
 *   - submitParticipantKey() refuses, so no deposit address is derived or recorded;
 *   - lockFunds() refuses for custodial types, whose lock itself moves funds;
 *   - a Gen-2 escrow's steps hold its deposit address back until the escrow amount is seen there.
 *
 * Still available while closed: reading an escrow and the deposits at an address already recorded, recording a deposit
 * already sent to that address (non-custodial and Gen-2 lock, rescan, reconciliation), and the existing exits (release, refund,
 * dispute).
 */
import { AppError } from './errors'
import { config } from '../config'

export class FundingClosedError extends AppError {
  constructor(step: string) {
    super(`Funding is closed on this deployment (${step}). The operator opens it with FUNDING_OPEN=true.`, 409, 'FUNDING_CLOSED', [{ step }])
  }
}

/** Throws FundingClosedError unless FUNDING_OPEN=true. Call it before any write. */
export function assertFundingOpen(step: string): void {
  if (config.features.fundingOpen !== true) throw new FundingClosedError(step)
}

/**
 * Sails Console access (#885): invitations, role grants and suspension. The Console is operator access only; nothing
 * here signs, moves funds or rules on a dispute, and no console role stands in for a participant's own key.
 */
import { createHash, randomBytes } from 'crypto'
import type { Prisma } from '@prisma/client'
import { prisma } from '../../common/database'
import { ForbiddenError, NotFoundError, ValidationError } from '../../common/errors'

export const CONSOLE_ROLES = ['WALLET_INTEGRATOR', 'ARBITER', 'NODE_OPERATOR', 'TREASURY_VIEW', 'ADMIN'] as const
export type ConsoleRole = (typeof CONSOLE_ROLES)[number]
/** Roles with no data owner. Every other role is bound to exactly one scope. */
export const UNSCOPED_ROLES: readonly ConsoleRole[] = ['TREASURY_VIEW', 'ADMIN']

export const sha256Hex = (value: string): string => createHash('sha256').update(value, 'utf8').digest('hex')

export async function createInvite(actorId: string, input: { role: ConsoleRole; scopeId: string; ttlHours: number }) {
  if (UNSCOPED_ROLES.includes(input.role) !== (input.scopeId === '')) {
    throw new ValidationError(`${input.role} ${input.scopeId === '' ? 'requires' : 'does not accept'} a scopeId`)
  }
  // A scope is a participant: its id is the User.id that payouts and statements are keyed by (DistributionRecipient.identityKey).
  if (input.scopeId !== '' && !(await prisma.user.findUnique({ where: { id: input.scopeId }, select: { id: true } }))) {
    throw new ValidationError('scopeId is not a registered participant')
  }
  const token = randomBytes(32).toString('hex')
  const expiresAt = new Date(Date.now() + input.ttlHours * 3_600_000)
  const invite = await prisma.$transaction(async (tx) => {
    const row = await tx.consoleInvite.create({
      data: { tokenHash: sha256Hex(token), role: input.role, scopeId: input.scopeId, createdBy: actorId, expiresAt },
    })
    await tx.consoleAuditEvent.create({ data: { actorId, action: 'INVITE_CREATED', targetId: row.id } })
    return row
  })
  // The only time the token exists outside the invitee's hands.
  return { inviteId: invite.id, token, expiresAt }
}

/**
 * Spends an invitation exactly once. With `accountId` it adds the role to that signed-in account; with `displayName`
 * it creates the account (registration, next slice). One refusal for unknown, used and expired alike.
 */
export async function acceptInvite(
  token: string,
  who: { accountId: string } | { displayName: string },
  /** Runs in the same transaction, so a failure here leaves the invitation unspent. */
  inTransaction?: (tx: Prisma.TransactionClient, accountId: string) => Promise<void>,
) {
  return prisma.$transaction(async (tx) => {
    const invite = await tx.consoleInvite.findUnique({ where: { tokenHash: sha256Hex(token) } })
    const spent = invite && await tx.consoleInvite.updateMany({
      where: { id: invite.id, usedAt: null, expiresAt: { gt: new Date() } },
      data: { usedAt: new Date() },
    })
    if (!invite || spent?.count !== 1) throw new ForbiddenError('Invitation is not valid')

    const account = 'accountId' in who
      ? await tx.consoleAccount.findUnique({ where: { id: who.accountId } })
      : await tx.consoleAccount.create({ data: { displayName: who.displayName } })
    if (!account || account.status !== 'ACTIVE') throw new ForbiddenError('Invitation is not valid')

    const key = { accountId: account.id, role: invite.role, scopeId: invite.scopeId }
    const grant = await tx.consoleGrant.upsert({
      where: { accountId_role_scopeId: key },
      create: { ...key, grantedBy: invite.createdBy },
      update: { revokedAt: null, grantedBy: invite.createdBy },
    })
    await tx.consoleInvite.update({ where: { id: invite.id }, data: { usedBy: account.id } })
    await inTransaction?.(tx, account.id)
    await tx.consoleAuditEvent.create({ data: { actorId: account.id, action: 'INVITE_ACCEPTED', targetId: grant.id } })
    return { accountId: account.id, grantId: grant.id, role: grant.role, scopeId: grant.scopeId }
  })
}

export async function suspendAccount(actorId: string, accountId: string): Promise<void> {
  // An administrator cannot lock the Console by suspending itself.
  if (actorId === accountId) throw new ForbiddenError('You cannot suspend your own account')
  await prisma.$transaction(async (tx) => {
    const result = await tx.consoleAccount.updateMany({ where: { id: accountId }, data: { status: 'SUSPENDED' } })
    if (result.count !== 1) throw new NotFoundError('ConsoleAccount', accountId)
    await tx.consoleAuditEvent.create({ data: { actorId, action: 'ACCOUNT_SUSPENDED', targetId: accountId } })
  })
}

export async function revokeGrant(actorId: string, grantId: string): Promise<void> {
  await prisma.$transaction(async (tx) => {
    const grant = await tx.consoleGrant.findUnique({ where: { id: grantId } })
    if (!grant) throw new NotFoundError('ConsoleGrant', grantId)
    if (grant.accountId === actorId) throw new ForbiddenError('You cannot revoke your own role')
    const now = new Date()
    await tx.consoleGrant.updateMany({ where: { id: grantId, revokedAt: null }, data: { revokedAt: now } })
    // The grant's live wallet link leaves in the same transaction: no moment with a revoked grant and a live link. The row
    // stays as REPLACED, so the history (bindingAt) of payouts already authorized is unchanged.
    await tx.consoleWalletBinding.updateMany({ where: { grantId, status: 'ACTIVE' }, data: { status: 'REPLACED', replacedAt: now } })
    await tx.consoleAuditEvent.create({ data: { actorId, action: 'GRANT_REVOKED', targetId: grantId } })
  })
}

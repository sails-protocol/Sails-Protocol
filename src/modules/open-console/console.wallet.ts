/**
 * Console wallet link (#885, J1): a console grant proves it controls the key behind its receiving address by signing a
 * one-use message with it (BIP-137, verified by common/bitcoin-message.ts). The server stores only the public address
 * and the proof; it never asks for, derives or keeps a seed or a key. The link is for receiving: it is not an arbitral
 * signing key and only the three receiving roles may link (treasury and reserve addresses are not linkable here).
 */
import { randomBytes } from 'crypto'
import type { Prisma } from '@prisma/client'
import { prisma } from '../../common/database'
import { verifyBitcoinMessage, type MessageNetwork } from '../../common/bitcoin-message'
import { config } from '../../config'
import { AppError, ForbiddenError, ValidationError } from '../../common/errors'
import type { ConsoleContext } from './console.session'
import { storeChallenge, takeChallenge } from './console.webauthn'

export const LINKING_ROLES = ['WALLET_INTEGRATOR', 'ARBITER', 'NODE_OPERATOR'] as const
/** Replacing a live link needs a passkey presented within this window. */
export const FRESH_AUTH_MS = 5 * 60_000
const REFUSED = 'Wallet link refused'

/** v1: BTC on the node's own network, P2WPKH only. Other assets and address types are added by decision, not by default. */
export function walletOptions(): { asset: string; network: MessageNetwork; addressType: string }[] {
  return [{ asset: 'BTC', network: config.multisig.network as MessageNetwork, addressType: 'P2WPKH' }]
}

const fresh = (ctx: ConsoleContext) => Date.now() - ctx.authAt <= FRESH_AUTH_MS
const liveLink = (scopeId: string, asset: string, network: string) =>
  prisma.consoleWalletBinding.findFirst({ where: { scopeId, asset, network, status: 'ACTIVE' } })
/** Treasury, reserve and admin grants (no scope, not a receiving role) can never hold a link, whatever route reaches this code. */
const mayLink = (ctx: ConsoleContext) => (LINKING_ROLES as readonly string[]).includes(ctx.role) && ctx.scopeId !== ''
/** The node's own collection (treasury) address can never be a participant's receiving link. */
const isNodeAddress = (address: string) => {
  const collection = config.settlement?.protocolFeeCollectionAddress
  return !!collection && collection.toLowerCase() === address.toLowerCase()
}
const reauth = () => new AppError('This change needs a new login', 403, 'REAUTH_REQUIRED')

export async function beginWalletLink(ctx: ConsoleContext, input: { asset: string; network: string; address: string }) {
  if (!walletOptions().some((o) => o.asset === input.asset && o.network === input.network)) {
    throw new ValidationError('That asset and network cannot be linked on this node')
  }
  if (!mayLink(ctx) || isNodeAddress(input.address)) throw new ForbiddenError(REFUSED)
  // Every link, the first included, needs a login made in the last FRESH_AUTH_MS.
  if (!fresh(ctx)) throw reauth()
  const current = await liveLink(ctx.scopeId, input.asset, input.network)
  const operation = current ? 'REPLACE' : 'LINK'
  const expiresAt = new Date(Date.now() + 5 * 60_000)
  const message = [
    'sails-console-wallet-binding-v1',
    `operation:${operation}`,
    `account:${ctx.accountId}`,
    `grant:${ctx.grantId}`,
    `asset:${input.asset}`,
    `network:${input.network}`,
    `address:${input.address}`,
    `nonce:${randomBytes(16).toString('hex')}`,
    `expires:${expiresAt.toISOString()}`,
  ].join('\n')
  const challengeId = await storeChallenge({
    kind: 'wallet', accountId: ctx.accountId, grantId: ctx.grantId, asset: input.asset, network: input.network,
    address: input.address, operation, message,
  })
  return { challengeId, message, expiresAt }
}

export async function finishWalletLink(ctx: ConsoleContext, input: { challengeId: string; address: string; signature: string }) {
  const c = await takeChallenge(input.challengeId)
  if (c?.kind !== 'wallet' || c.accountId !== ctx.accountId || c.grantId !== ctx.grantId || c.address !== input.address) {
    throw new ForbiddenError(REFUSED)
  }
  if (!verifyBitcoinMessage(c.message, input.address, input.signature, c.network as MessageNetwork)) throw new ForbiddenError(REFUSED)

  return prisma.$transaction((tx) => applyBinding(tx, ctx, c, input))
}

type Challenge = { asset: string; network: string; operation: 'LINK' | 'REPLACE'; message: string }

/**
 * The database half of a link, in the caller's transaction. The old link leaves and the new one arrives at the SAME
 * instant (one clock read), so exactly one of them answers for any moment (bindingAt). The partial unique indexes decide
 * races: of two concurrent replacements, one hits the index and is refused.
 */
export async function applyBinding(tx: Prisma.TransactionClient, ctx: ConsoleContext, c: Challenge, input: { address: string; signature: string }) {
  if (!mayLink(ctx) || isNodeAddress(input.address)) throw new ForbiddenError(REFUSED)
  // The session read the grant at the start of the request. Lock it now: this waits for a revocation in flight and then
  // sees it, and a revocation that comes after waits for this transaction and ends the link it creates.
  const live = await tx.$queryRaw<{ id: string }[]>`SELECT "id" FROM "console_grants" WHERE "id" = ${ctx.grantId} AND "revokedAt" IS NULL FOR UPDATE`
  if (live.length === 0) throw new ForbiddenError(REFUSED)
  const now = new Date()
  const current = await tx.consoleWalletBinding.findFirst({ where: { scopeId: ctx.scopeId, asset: c.asset, network: c.network, status: 'ACTIVE' } })
  if ((current ? 'REPLACE' : 'LINK') !== c.operation) throw new ForbiddenError(REFUSED)
  if (!fresh(ctx)) throw reauth()
  if (current) {
    if (current.address === input.address) throw new ForbiddenError(REFUSED)
    await tx.consoleWalletBinding.updateMany({ where: { id: current.id, status: 'ACTIVE' }, data: { status: 'REPLACED', replacedAt: now } })
  }
  const created = await tx.consoleWalletBinding.create({
    data: { grantId: ctx.grantId, scopeId: ctx.scopeId, asset: c.asset, network: c.network, address: input.address, message: c.message, signature: input.signature, provedAt: now },
  }).catch((e: { code?: string }) => { throw e?.code === 'P2002' ? new ForbiddenError(REFUSED) : e })
  await tx.consoleAuditEvent.create({ data: { actorId: ctx.accountId, action: current ? 'WALLET_REPLACED' : 'WALLET_LINKED', targetId: created.id } })
  return { id: created.id, address: created.address, asset: created.asset, network: created.network, provedAt: created.provedAt }
}

export const listWalletLinks = (ctx: ConsoleContext) =>
  prisma.consoleWalletBinding.findMany({
    where: { scopeId: ctx.scopeId },
    select: { id: true, asset: true, network: true, address: true, status: true, provedAt: true, replacedAt: true },
  })

/** For the payout side: the live receiving address of a scope (the integrator, arbiter or node User.id), or null. Revoking the grant ends the link (revokeGrant), so a live link always belongs to a live grant. */
export async function activeBinding(scopeId: string, asset: string, network: string) {
  const row = await liveLink(scopeId, asset, network)
  return row ? { id: row.id, address: row.address, provedAt: row.provedAt } : null
}

/** The address that was live at `at`; a link replaced later still answers for the moment it was live. */
export async function bindingAt(scopeId: string, asset: string, network: string, at: Date) {
  const rows = await prisma.consoleWalletBinding.findMany({ where: { scopeId, asset, network } })
  // Half-open [provedAt, replacedAt): at the instant of a replacement only the new link answers.
  const row = rows.find((r: { provedAt: Date; replacedAt: Date | null }) => r.provedAt <= at && (r.replacedAt === null || r.replacedAt > at))
  return row ? { id: row.id, address: row.address, provedAt: row.provedAt } : null
}

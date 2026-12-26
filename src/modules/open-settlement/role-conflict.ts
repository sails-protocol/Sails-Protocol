/**
 * A trade's buyer and seller, the holder of its ruling key and its operators must be different participants. Checked
 * wherever a trade can still stop before a deposit address exists (terms, signatures, escrow creation, keys). It is never
 * asked on an escrow that already has a deposit: recording a deposit, destinations, spends and recovery do not call it.
 */
import type { Prisma } from '@prisma/client'
import { prisma } from '../../common/database'
import { RoleConflictError } from '../../common/errors'
import type { ArbitrationCommitmentV1 } from '../open-p2p/arbitration-commitment'
import { isTradeCommitmentV2, type TradeCommitmentV1 } from '../open-p2p/trade-commitment'
import { GEN2_RAIL, gen2OperatorSetOf } from './gen2-gate'

type Db = Pick<Prisma.TransactionClient, 'user' | 'commitmentPair' | 'gen2OperatorSet'>
export type RoleConflict = 'PARTY_DECIDES' | 'PARTY_OPERATES' | 'DECIDER_OPERATES' | 'DECIDER_WITHOUT_ACCOUNT' | 'SCRIPT_ARBITER_NOT_AGREED'

export interface TradeRoles {
  partyIds: readonly string[]
  /** The Ed25519 key that signs rulings (a key, not an account). */
  arbiterRef?: string
  /** Gen-2: the three operators the policy names. */
  operators?: { operatorIds: readonly string[]; operatorPublicKeys: readonly string[] }
  /** MULTISIG: the arbiter in the script, and whether the signed terms (V2) say it holds arbiterRef. */
  scriptArbiter?: { id: string; agreed: boolean }
}

export async function roleConflictsOf(roles: TradeRoles, db: Pick<Db, 'user'> = prisma): Promise<RoleConflict[]> {
  const { partyIds, operators, scriptArbiter } = roles
  const ref = roles.arbiterRef?.toLowerCase()
  const users = ref === undefined ? [] : await db.user.findMany({
    where: { OR: [{ id: { in: [...partyIds] } }, { publicKey: ref }] }, select: { id: true, publicKey: true },
  })
  const partyKeys = users.filter((u) => partyIds.includes(u.id)).map((u) => u.publicKey.toLowerCase())
  const deciderId = users.find((u) => u.publicKey.toLowerCase() === ref)?.id
  const operatorKeys = operators?.operatorPublicKeys.map((k) => k.toLowerCase()) ?? []
  const found: RoleConflict[] = []
  if ((ref && partyKeys.includes(ref)) || (scriptArbiter && partyIds.includes(scriptArbiter.id))) found.push('PARTY_DECIDES')
  // By id and by key: the recorded set keeps the key each operator had when the pair was made.
  if (partyIds.some((id) => operators?.operatorIds.includes(id)) || partyKeys.some((k) => operatorKeys.includes(k))) found.push('PARTY_OPERATES')
  if (operators && ((ref && operatorKeys.includes(ref)) || (deciderId && operators.operatorIds.includes(deciderId)))) found.push('DECIDER_OPERATES')
  if (operators && !deciderId) found.push('DECIDER_WITHOUT_ACCOUNT')
  if (scriptArbiter?.agreed && deciderId !== scriptArbiter.id) found.push('SCRIPT_ARBITER_NOT_AGREED')
  return found
}

export async function assertNoRoleConflict(roles: TradeRoles, db: Pick<Db, 'user'> = prisma): Promise<void> {
  if ((await roleConflictsOf(roles, db)).length > 0) throw new RoleConflictError()
}

/** The roles a trade's signed pair fixes, never the current configuration; `scriptArbiterId` is given for a MULTISIG address. */
export async function rolesOfPair(pairId: string | null | undefined, trade: { buyerId: string; sellerId: string }, db: Db = prisma, scriptArbiterId?: string): Promise<TradeRoles> {
  const pair = pairId
    ? await db.commitmentPair.findUnique({ where: { id: pairId }, select: { rail: true, policy: true, trade: true, arbitration: true } })
    : null
  // A MULTISIG escrow from before the pairs has only its script's arbiter to compare. A Gen-2 one without a pair is refused below.
  const operators = scriptArbiterId === undefined && (!pair || pair.rail === GEN2_RAIL) ? await gen2OperatorSetOf(pair, db) : undefined
  return {
    partyIds: [trade.buyerId, trade.sellerId],
    arbiterRef: (pair?.arbitration as unknown as ArbitrationCommitmentV1 | undefined)?.arbiterRef,
    operators,
    // V1 terms do not bind the arbiter by key (dispute.service.ts resolveDispute follows the same line).
    scriptArbiter: scriptArbiterId === undefined ? undefined
      : { id: scriptArbiterId, agreed: !!pair && isTradeCommitmentV2(pair.trade as unknown as TradeCommitmentV1) },
  }
}

export async function assertPairRolesClear(pairId: string | null | undefined, trade: { buyerId: string; sellerId: string }, db: Db = prisma, scriptArbiterId?: string): Promise<void> {
  await assertNoRoleConflict(await rolesOfPair(pairId, trade, db, scriptArbiterId), db)
}

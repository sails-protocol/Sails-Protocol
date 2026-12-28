/**
 * Read-only: the escrows still open, on every rail, whose recorded roles need the node operator's attention. Runs at each
 * node start and from scripts/check-escrow-roles.ts; it changes nothing and refuses nothing.
 */
import { prisma } from '../../common/database'
import { GEN2_RAIL } from './gen2-gate'
import { roleConflictsOf, rolesOfPair, type RoleConflict } from './role-conflict'

export type RoleFinding = RoleConflict | 'QUORUM_SHORT' | 'RULING_WITHOUT_SPEND' | 'UNREADABLE'
export interface EscrowRoleReport { escrowId: string; type: string; status: string; findings: RoleFinding[] }

export async function findEscrowsWithRoleFindings(): Promise<EscrowRoleReport[]> {
  const escrows = await prisma.escrow.findMany({
    where: { status: { notIn: ['COMPLETED', 'REFUNDED', 'SPLIT'] } },
    select: {
      id: true, type: true, status: true, commitmentPairId: true, txReleaseId: true,
      trade: { select: { buyerId: true, sellerId: true } },
      participantKeys: { where: { role: 'arbiter' }, select: { participantId: true } },
      disputes: { select: { arbiterId: true, ruling: true } },
      gen2SpendBroadcast: { select: { txid: true } },
    },
    orderBy: { createdAt: 'asc' },
  })
  const reports: EscrowRoleReport[] = []
  for (const e of escrows) {
    const found = new Set<RoleFinding>()
    const parties = [e.trade.buyerId, e.trade.sellerId]
    if (e.disputes.some((d) => d.arbiterId && parties.includes(d.arbiterId))) found.add('PARTY_DECIDES')
    if (e.disputes.some((d) => d.ruling) && !e.txReleaseId && !e.gen2SpendBroadcast) found.add('RULING_WITHOUT_SPEND')
    if (e.type === GEN2_RAIL || e.type === 'MULTISIG') {
      try {
        const roles = await rolesOfPair(e.commitmentPairId, e.trade, prisma, e.type === 'MULTISIG' ? e.participantKeys[0]?.participantId ?? '' : undefined)
        // Before its address a MULTISIG escrow has no arbiter in the script: only the signed key is compared.
        if (roles.scriptArbiter?.id === '') roles.scriptArbiter = undefined
        for (const c of await roleConflictsOf(roles)) found.add(c)
        const ref = roles.arbiterRef?.toLowerCase()
        if (!ref || !(await prisma.user.findUnique({ where: { publicKey: ref }, select: { id: true } }))) found.add('DECIDER_WITHOUT_ACCOUNT')
        const operators = roles.operators
        if (operators && new Set(operators.operatorPublicKeys.filter((_, i) => !parties.includes(operators.operatorIds[i])).map((k) => k.toLowerCase())).size < 2) found.add('QUORUM_SHORT')
      } catch {
        found.add('UNREADABLE')
      }
    }
    if (found.size > 0) reports.push({ escrowId: e.id, type: e.type, status: e.status, findings: [...found] })
  }
  return reports
}

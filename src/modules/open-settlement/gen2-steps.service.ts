/**
 * Gen-2 escrow steps (regtest candidate): what the caller has done and what it is asked to do next, so a screen or a
 * wallet can resume the same escrow after an interruption. Read-only and derived from the recorded tables; it returns
 * only the caller's own roles, never another participant's keys, proofs, signatures or destination. Refused off
 * regtest like every Gen-2 route (loadEscrow); the creation flag does not apply to an escrow that already exists.
 */
import { prisma } from '../../common/database'
import { EscrowError, ForbiddenError } from '../../common/errors'
import { assertActsFor, GEN2_ROLES, loadEscrow, loadPolicyEscrow } from './gen2-escrow.service'
import { gen2DepositOutpoint, type Gen2Role } from './gen2-btc'
import { fetchTransactionHex } from './multisig.provider'

export type Gen2NextStep =
  | 'register-key' | 'prove-possession' | 'wait-for-other-keys' | 'confirm-descriptor' | 'wait-for-funding'
  | 'authorize-destination' | 'sign-spend' | 'wait-for-spend' | 'wait-for-confirmations' | 'done'

const isParty = (role: Gen2Role) => role === 'BUYER' || role === 'SELLER'
const TERMINAL = ['COMPLETED', 'REFUNDED', 'SPLIT']

/** The roles the participant holds in the escrow; none is a refusal. */
async function rolesOf(escrow: Awaited<ReturnType<typeof loadEscrow>>, participantId: string): Promise<Gen2Role[]> {
  const mine: Gen2Role[] = []
  for (const role of GEN2_ROLES) {
    try {
      await assertActsFor(escrow, role, participantId)
      mine.push(role)
    } catch (e) {
      if (!(e instanceof ForbiddenError)) throw e // only "not this role" is skipped; a lookup failure is not a 403
    }
  }
  if (mine.length === 0) throw new ForbiddenError('Not a participant of this escrow.')
  return mine
}

export async function gen2StepsFor(escrowId: string, participantId: string) {
  const escrow = await loadEscrow(escrowId)
  const mine = await rolesOf(escrow, participantId)

  const own = { escrowId, role: { in: mine } }
  const [policyV1, policyV2, accountKeys, leafKeys, possessions, confirmations, destinations, plans, broadcast] = await Promise.all([
    prisma.gen2EscrowPolicy.findUnique({ where: { escrowId }, select: { escrowId: true } }),
    prisma.gen2EscrowPublicPolicy.findUnique({ where: { escrowId }, select: { escrowId: true } }),
    prisma.gen2EscrowKey.findMany({ where: own, select: { role: true } }),
    prisma.gen2EscrowLeafKey.findMany({ where: own, select: { role: true, slot: true } }),
    prisma.gen2KeyPossession.findMany({ where: own, select: { role: true } }),
    prisma.gen2DescriptorConfirmation.findMany({ where: own, select: { role: true } }),
    prisma.gen2DestinationAuthorization.findMany({ where: own, select: { role: true, address: true, fundingTxid: true, fundingVout: true } }),
    prisma.gen2SpendPlan.findMany({ where: { escrowId }, select: { kind: true, path: true, txid: true } }),
    prisma.gen2SpendBroadcast.findUnique({ where: { escrowId }, select: { txid: true } }),
  ])
  const signatures = await prisma.gen2SpendSignature.findMany({ where: own, select: { role: true, txid: true } })
  const funded = escrow.txLockId && escrow.txLockVout !== null && escrow.txLockVout !== undefined ? { txid: escrow.txLockId, vout: escrow.txLockVout } : null
  const policy = policyV1 ?? policyV2
  const has = (rows: { role: string }[], role: Gen2Role) => rows.some((r) => r.role === role)
  // A role's keys are registered by its account key (version 1) or by both its leaf keys (version 2).
  const keys = [...accountKeys, ...GEN2_ROLES.filter((r) => [0, 2].every((slot) => leafKeys.some((k) => k.role === r && k.slot === slot))).map((role) => ({ role }))]
  const leafRoles = (path: string): Gen2Role[] => path === 'BILATERAL' ? ['BUYER', 'SELLER'] : [path === 'BUYER_WITH_QUORUM' ? 'BUYER' : 'SELLER', 'ARBITER_1', 'ARBITER_2', 'ARBITER_3']
  // Only the plans the caller can sign: kind, path and transaction id; the plan itself comes from the spend request.
  const myPlans = plans.filter((p) => leafRoles(p.path).some((r) => mine.includes(r)))

  const roles = mine.map((role) => {
    const destination = destinations.find((d) => d.role === role)
    const signed = myPlans.filter((p) => leafRoles(p.path).includes(role) && signatures.some((s) => s.role === role && s.txid === p.txid))
    const pending = myPlans.filter((p) => leafRoles(p.path).includes(role) && !signed.includes(p))
    let next: Gen2NextStep
    if (TERMINAL.includes(escrow.status)) next = 'done'
    else if (broadcast) next = 'wait-for-confirmations'
    else if (!has(keys, role)) next = 'register-key'
    else if (!policy) next = 'wait-for-other-keys'
    else if (!has(possessions, role)) next = 'prove-possession'
    else if (isParty(role) && !has(confirmations, role)) next = 'confirm-descriptor'
    else if (!funded) next = 'wait-for-funding'
    else if (isParty(role) && !destination) next = 'authorize-destination'
    else if (pending.length) next = 'sign-spend'
    else next = 'wait-for-spend'
    return {
      role,
      keyRegistered: has(keys, role),
      possessionVerified: has(possessions, role),
      ...(isParty(role) ? {
        descriptorConfirmed: has(confirmations, role),
        destination: destination ? { address: destination.address, funded: { txid: destination.fundingTxid, vout: destination.fundingVout } } : null,
      } : {}),
      signed: signed.map((p) => ({ kind: p.kind, path: p.path, txid: p.txid })),
      pending: pending.map((p) => ({ kind: p.kind, path: p.path, txid: p.txid })),
      next,
    }
  })
  return { escrowId, status: escrow.status, policyReady: policy !== null, funded, spend: broadcast ? { txid: broadcast.txid } : null, roles }
}

/**
 * The escrow's public policy for a participant: what its signer imports and its recovery file keeps, with no account
 * key of anyone (@5 is nobody's key). The participant checks it on its own (verifyGen2PublicPolicy) before importing,
 * signing or confirming. Refused to a non-participant; a conflict until all five keys are registered.
 */
export async function gen2PublicPolicyFor(escrowId: string, participantId: string) {
  await rolesOf(await loadEscrow(escrowId), participantId)
  const { publicPolicy } = await loadPolicyEscrow(escrowId)
  return { escrowId, ...publicPolicy }
}

/**
 * The deposit transaction for a party's signer to check and record (its recovery file needs it): the hex the explorer
 * serves for the escrow's recorded deposit, checked to pay the escrow's script at the recorded output. The hex alone
 * is not a proof that the deposit is confirmed; confirmations are read separately. Refused to anyone but a party.
 */
export async function gen2DepositTxFor(escrowId: string, participantId: string) {
  const escrow = await loadEscrow(escrowId)
  const mine = await rolesOf(escrow, participantId)
  if (!mine.some(isParty)) throw new ForbiddenError('Only a party of this escrow records the deposit.')
  const { publicPolicy } = await loadPolicyEscrow(escrowId)
  if (!escrow.txLockId || escrow.txLockVout === null || escrow.txLockVout === undefined) throw new EscrowError(`Escrow ${escrowId} has no recorded deposit yet.`)
  const txHex = await fetchTransactionHex(escrow.txLockId)
  const out = gen2DepositOutpoint(txHex, publicPolicy.outputScript)
  if (out.txid !== escrow.txLockId || out.vout !== escrow.txLockVout) throw new EscrowError(`Escrow ${escrowId}: the explorer's transaction is not the recorded deposit.`)
  return { escrowId, funded: { txid: out.txid, vout: out.vout }, txHex }
}

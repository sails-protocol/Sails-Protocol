/**
 * Gen-2 escrow steps (regtest candidate): what the caller has done and what it is asked to do next, so a screen or a
 * wallet can resume the same escrow after an interruption. Read-only and derived from the recorded tables; it returns
 * only the caller's own roles, never another participant's keys, proofs, signatures or destination. Refused off
 * regtest like every Gen-2 route (loadEscrow); the creation flag does not apply to an escrow that already exists.
 */
import { Prisma } from '@prisma/client'
import { config } from '../../config'
import { prisma } from '../../common/database'
import { EscrowError, ForbiddenError } from '../../common/errors'
import { assertActsFor, gen2DepositAddress, GEN2_ROLES, loadEscrow, loadPolicyEscrow } from './gen2-escrow.service'
import { gen2DepositOutpoint, gen2DepositRecordSigningRequest, gen2PolicyConfirmationSigningRequest, type Gen2Role } from './gen2-btc'
import { gen2Network, GEN2_SPEND_CONFIRMATIONS } from './gen2-gate'
import { fetchAddressUtxos, fetchChainTipHeight, fetchTransactionConfirmationStatus, fetchTransactionExistence, fetchTransactionHex } from './multisig.provider'

export type Gen2NextStep =
  | 'register-key' | 'prove-possession' | 'wait-for-other-keys' | 'confirm-descriptor' | 'wait-for-funding' | 'bind-deposit'
  | 'authorize-destination' | 'wait-for-other-destination' | 'mark-payment' | 'wait-for-payment' | 'sign-spend' | 'wait-for-spend' | 'wait-for-confirmations' | 'done'

/**
 * A transaction's confirmation count from the explorer, or null when it cannot be stated: the explorer failed, or it
 * does not know the transaction (its status read answers "unconfirmed" for an unknown txid, so existence is checked
 * before saying 0). A reorg can lower the count; it only reflects the explorer's view now.
 */
async function confirmationsOf(txid: string, tip: () => Promise<number>): Promise<number | null> {
  try {
    const status = await fetchTransactionConfirmationStatus(txid)
    if (status.confirmed && status.blockHeight !== null) return Math.max(0, (await tip()) - status.blockHeight + 1)
    if (status.confirmed) return null
    return (await fetchTransactionExistence(txid)).exists ? 0 : null
  } catch {
    return null // the steps read never fails because the explorer does
  }
}

const isParty = (role: Gen2Role) => role === 'BUYER' || role === 'SELLER'

/** Whether a confirmed output pays the escrow's address now; false when the explorer fails (the steps read never fails). */
async function confirmedDepositSeen(address: string): Promise<boolean> {
  try {
    return (await fetchAddressUtxos(address)).some((u) => u.status.confirmed)
  } catch {
    return false
  }
}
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
  const [policyV1, policyV2, accountKeys, leafKeys, possessions, confirmations, destinations, plans, broadcast, partyDestinations] = await Promise.all([
    prisma.gen2EscrowPolicy.findUnique({ where: { escrowId }, select: { escrowId: true } }),
    prisma.gen2EscrowPublicPolicy.findUnique({ where: { escrowId }, select: { escrowId: true } }),
    prisma.gen2EscrowKey.findMany({ where: own, select: { role: true } }),
    prisma.gen2EscrowLeafKey.findMany({ where: own, select: { role: true, slot: true } }),
    prisma.gen2KeyPossession.findMany({ where: own, select: { role: true } }),
    prisma.gen2DescriptorConfirmation.findMany({ where: own, select: { role: true } }),
    prisma.gen2DestinationAuthorization.findMany({ where: own, select: { role: true, address: true, fundingTxid: true, fundingVout: true } }),
    prisma.gen2SpendPlan.findMany({ where: { escrowId }, select: { kind: true, path: true, txid: true } }),
    prisma.gen2SpendBroadcast.findUnique({ where: { escrowId }, select: { txid: true } }),
    // Which parties authorized a payout address, as roles only (never another party's address).
    prisma.gen2DestinationAuthorization.findMany({ where: { escrowId }, select: { role: true } }),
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
  // The deposit check itself (every possession, both parties' confirmation of the policy's checksum), read without throwing.
  const depositAddress = policy !== null ? await gen2DepositAddress(escrowId) : null
  const deposit = depositAddress ? { address: depositAddress, amount: new Prisma.Decimal(String(escrow.lockedAmount)).toFixed(8), asset: String(escrow.asset) } : null
  // Both spend paths can be signed before the payment outside the escrow: both parties' payout addresses come first.
  const bothDestinations = has(partyDestinations, 'BUYER') && has(partyDestinations, 'SELLER')
  // Seen = a confirmed output at the address; binding it (the seller's lock) still checks the exact amount, script and depth.
  const depositSeen = deposit !== null && !funded && mine.includes('SELLER') ? await confirmedDepositSeen(deposit.address) : false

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
    else if (!funded) next = role === 'SELLER' && depositSeen ? 'bind-deposit' : 'wait-for-funding'
    else if (isParty(role) && !destination) next = 'authorize-destination'
    else if (pending.length) next = 'sign-spend'
    // The payment between the parties happens outside the escrow; the buyer marks it, which moves the escrow to PAYMENT_PENDING.
    else if (isParty(role) && escrow.status === 'FUNDS_LOCKED') next = !bothDestinations ? 'wait-for-other-destination' : role === 'BUYER' ? 'mark-payment' : 'wait-for-payment'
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
  // Chain reads for the deposit and the release (read-only). The payment between the parties is not read here: only its mark.
  // Two rules: the deposit binds at config.multisig's count; the escrow closes at the spend's own count.
  const required = config.multisig.requiredConfirmations
  let tipRead: Promise<number> | null = null
  const tip = () => (tipRead ??= fetchChainTipHeight())
  const [depositConfirmations, releaseConfirmations] = await Promise.all([
    funded ? confirmationsOf(funded.txid, tip) : null,
    broadcast ? confirmationsOf(broadcast.txid, tip) : 0,
  ])
  const depositChain = funded ? { confirmations: depositConfirmations, required } : null
  const release = {
    state: !broadcast ? 'not-broadcast' as const : releaseConfirmations !== null && releaseConfirmations >= GEN2_SPEND_CONFIRMATIONS ? 'confirmed' as const : 'broadcast' as const,
    txid: broadcast?.txid ?? null,
    confirmations: releaseConfirmations,
    required: GEN2_SPEND_CONFIRMATIONS,
  }
  return { escrowId, status: escrow.status, policyReady: policy !== null, deposit, funded, spend: broadcast ? { txid: broadcast.txid } : null, roles, depositChain, release }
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

/** The caller's party role (buyer or seller); an arbiter or a stranger is refused. */
async function partyRoleOf(escrow: Awaited<ReturnType<typeof loadEscrow>>, participantId: string, what: string): Promise<'BUYER' | 'SELLER'> {
  const party = (await rolesOf(escrow, participantId)).find(isParty)
  if (!party) throw new ForbiddenError(`Only a party of this escrow ${what}.`)
  return party as 'BUYER' | 'SELLER'
}

/** The explorer's transaction for the recorded deposit, checked to pay the escrow's script at the recorded output. */
async function recordedDepositTx(escrow: Awaited<ReturnType<typeof loadEscrow>>, outputScript: string) {
  if (!escrow.txLockId || escrow.txLockVout === null || escrow.txLockVout === undefined) throw new EscrowError(`Escrow ${escrow.id} has no recorded deposit yet.`)
  const txHex = await fetchTransactionHex(escrow.txLockId)
  const out = gen2DepositOutpoint(txHex, outputScript)
  if (out.txid !== escrow.txLockId || out.vout !== escrow.txLockVout) throw new EscrowError(`Escrow ${escrow.id}: the explorer's transaction is not the recorded deposit.`)
  return { funded: { txid: out.txid, vout: out.vout }, txHex }
}

/**
 * The deposit transaction for a party's signer to check and record (its recovery file needs it): the hex the explorer
 * serves for the escrow's recorded deposit, checked to pay the escrow's script at the recorded output. The hex alone
 * is not a proof that the deposit is confirmed; confirmations are read separately. Refused to anyone but a party.
 */
export async function gen2DepositTxFor(escrowId: string, participantId: string) {
  const escrow = await loadEscrow(escrowId)
  await partyRoleOf(escrow, participantId, 'records the deposit')
  const { publicPolicy } = await loadPolicyEscrow(escrowId)
  return { escrowId, ...(await recordedDepositTx(escrow, publicPolicy.outputScript)) }
}

// A set-up request is valid for as long as a node challenge; it carries no challenge, the signer checks it on its own.
const SETUP_REQUEST_TTL_SECONDS = 600
const setupOptions = () => ({ expiresAt: new Date(Date.now() + SETUP_REQUEST_TTL_SECONDS * 1000).toISOString() })

/** A version-2 escrow's public policy, or a refusal: set-up requests exist only for escrows built from leaf keys. */
async function leafKeyPolicy(escrowId: string) {
  const { publicPolicy, version } = await loadPolicyEscrow(escrowId)
  if (version !== 2) throw new EscrowError(`Escrow ${escrowId} registered account keys: its parties confirm the descriptor checksum directly.`)
  return publicPolicy
}

/**
 * The request a party's signer answers to confirm the escrow address built from its own keys (the answer is the public
 * checksum, sent to POST …/descriptor-confirmation). Only the public policy travels, no key and no return address:
 * the Market adds its own page. Read-only.
 */
export async function gen2PolicyConfirmationRequestFor(escrowId: string, participantId: string) {
  const escrow = await loadEscrow(escrowId)
  const role = await partyRoleOf(escrow, participantId, 'confirms the escrow address')
  const request = gen2PolicyConfirmationSigningRequest(escrowId, await leafKeyPolicy(escrowId), gen2Network(), role, setupOptions())
  return { escrowId, role, request }
}

/**
 * The request a party's signer answers to record the deposit and write its recovery file, with the deposit transaction
 * inside (no pasting). The signer checks the transaction itself; it does not show the deposit is confirmed. Read-only.
 */
export async function gen2DepositRecordRequestFor(escrowId: string, participantId: string) {
  const escrow = await loadEscrow(escrowId)
  const role = await partyRoleOf(escrow, participantId, 'records the deposit')
  const policy = await leafKeyPolicy(escrowId)
  const { txHex } = await recordedDepositTx(escrow, policy.outputScript)
  return { escrowId, role, request: gen2DepositRecordSigningRequest(escrowId, policy, gen2Network(), role, txHex, setupOptions()) }
}

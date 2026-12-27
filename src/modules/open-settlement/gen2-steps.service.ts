/**
 * Gen-2 escrow steps (regtest candidate): what the caller has done and what it is asked to do next, so a screen or a
 * wallet can resume the same escrow after an interruption. Read-only and derived from the recorded tables; it returns
 * only the caller's own roles, never another participant's keys, proofs, signatures or destination. Refused off
 * regtest like every Gen-2 route (loadEscrow); the creation flag does not apply to an escrow that already exists.
 */
import { Prisma } from '@prisma/client'
import { config } from '../../config'
import { prisma } from '../../common/database'
import { AppError, EscrowError, ForbiddenError, ValidationError } from '../../common/errors'
import { assertFundingOpen } from '../../common/funding-gate'
import { assertActsFor, assertDepositViable, gen2DepositAddress, paysEscrowAmount, GEN2_ROLES, loadEscrow, loadPolicyEscrow, tradeCancelled } from './gen2-escrow.service'
import { gen2DepositOutpoint, gen2DepositRecordSigningRequest, gen2PolicyConfirmationSigningRequest, type Gen2Role } from './gen2-btc'
import { gen2Network, GEN2_SPEND_CONFIRMATIONS, REFUNDABLE_STATUSES } from './gen2-gate'
import { btcDecimalToSats } from './btc-amount'
import { escrowFundingEvidenceService } from './escrow-funding-evidence.service'
import { fetchAddressUtxos, fetchChainTipHeight, fetchTransactionConfirmationStatus, fetchTransactionExistence, fetchTransactionHex } from './multisig.provider'

export type Gen2NextStep =
  | 'register-key' | 'prove-possession' | 'wait-for-other-keys' | 'confirm-descriptor' | 'wait-for-funding' | 'bind-deposit'
  | 'authorize-destination' | 'wait-for-other-destination' | 'mark-payment' | 'wait-for-payment' | 'request-spend' | 'sign-spend' | 'wait-for-spend' | 'wait-for-confirmations' | 'done'

/** What the explorer says of a transaction now: in a block, in the mempool, missing (a successful read that does not know it) or unknown (the read failed or was inconclusive). No state authorizes a new spend or a resend. */
type ChainState = 'confirmed' | 'unconfirmed' | 'missing' | 'unknown'

/**
 * A transaction's confirmation count from the explorer, or null when it cannot be stated: the explorer failed, or it
 * does not know the transaction (its status read answers "unconfirmed" for an unknown txid, so existence is checked
 * before saying 0). A reorg can lower the count; it only reflects the explorer's view now.
 */
async function chainReadOf(txid: string, tip: () => Promise<number>): Promise<{ confirmations: number | null; state: ChainState }> {
  try {
    const status = await fetchTransactionConfirmationStatus(txid)
    if (status.confirmed && status.blockHeight !== null) return { confirmations: Math.max(0, (await tip()) - status.blockHeight + 1), state: 'confirmed' }
    if (status.confirmed) return { confirmations: null, state: 'unknown' }
    return (await fetchTransactionExistence(txid)).exists ? { confirmations: 0, state: 'unconfirmed' } : { confirmations: null, state: 'missing' }
  } catch {
    return { confirmations: null, state: 'unknown' } // the steps read never fails because the explorer does
  }
}

const isParty = (role: Gen2Role) => role === 'BUYER' || role === 'SELLER'

/** The outputs paying the escrow's address now (value in sats, confirmed or not); null when the explorer fails (the steps read never fails). */
async function depositOutputs(address: string): Promise<{ value: number; confirmed: boolean }[] | null> {
  try {
    return (await fetchAddressUtxos(address)).map((u) => ({ value: u.value, confirmed: u.status.confirmed }))
  } catch {
    return null
  }
}
const TERMINAL = ['COMPLETED', 'REFUNDED', 'SPLIT']

/**
 * Who already signed the cooperative refund, as roles only, for the parties of its leaf: never a signature, the PSBT or
 * the other party's data. Only the recorded plan of THIS funded outpoint, while the refund can still happen (no spend
 * sent; FUNDS_LOCKED, EXPIRED or DISPUTED); null for anyone else (an operator) and for a plan of another outpoint.
 */
async function refundSigningFor(escrowId: string, status: string, funded: { txid: string; vout: number } | null, sent: boolean, mine: Gen2Role[]) {
  if (!funded || sent || status === 'DISPUTED' || !REFUNDABLE_STATUSES.includes(status) || !mine.some(isParty)) return null
  const [plan] = await prisma.gen2SpendPlan.findMany({ where: { escrowId, path: 'BILATERAL', kind: 'REFUND' }, select: { txid: true, psbt: true } })
  if (!plan) return null
  let input: { hash: Uint8Array; index: number } | undefined
  try { input = (require('bitcoinjs-lib') as typeof import('bitcoinjs-lib')).Psbt.fromBase64(plan.psbt).txInputs[0] } catch { return null } // eslint-disable-line @typescript-eslint/no-var-requires
  if (!input || Buffer.from(input.hash).reverse().toString('hex') !== funded.txid || input.index !== funded.vout) return null
  const rows = await prisma.gen2SpendSignature.findMany({ where: { escrowId, txid: plan.txid, path: 'BILATERAL', role: { in: ['BUYER', 'SELLER'] } }, select: { role: true } })
  const signedBy = (['BUYER', 'SELLER'] as const).filter((r) => rows.some((x) => x.role === r))
  return { kind: 'REFUND' as const, path: 'BILATERAL' as const, txid: plan.txid, signedBy: [...signedBy], awaitingParties: (['BUYER', 'SELLER'] as const).filter((r) => !signedBy.includes(r)) }
}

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
  const [policyV1, policyV2, accountKeys, leafKeys, possessions, confirmations, destinations, plans, broadcast, partyDestinations, recoveryFiles] = await Promise.all([
    prisma.gen2EscrowPolicy.findUnique({ where: { escrowId }, select: { escrowId: true } }),
    prisma.gen2EscrowPublicPolicy.findUnique({ where: { escrowId }, select: { escrowId: true } }),
    prisma.gen2EscrowKey.findMany({ where: own, select: { role: true } }),
    prisma.gen2EscrowLeafKey.findMany({ where: own, select: { role: true, slot: true } }),
    prisma.gen2KeyPossession.findMany({ where: own, select: { role: true } }),
    prisma.gen2DescriptorConfirmation.findMany({ where: own, select: { role: true } }),
    prisma.gen2DestinationAuthorization.findMany({ where: own, select: { role: true, address: true, fundingTxid: true, fundingVout: true } }),
    prisma.gen2SpendPlan.findMany({ where: { escrowId }, select: { kind: true, path: true, txid: true } }),
    prisma.gen2SpendBroadcast.findUnique({ where: { escrowId }, select: { txid: true } }),
    // Which parties authorized a payout address, as roles and outpoints only (never another party's address).
    prisma.gen2DestinationAuthorization.findMany({ where: { escrowId }, select: { role: true, fundingTxid: true, fundingVout: true } }),
    prisma.gen2RecoveryFileRecord.findMany({ where: own, select: { role: true } }),
  ])
  const signatures = await prisma.gen2SpendSignature.findMany({ where: own, select: { role: true, txid: true, path: true } })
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
  const ready = depositAddress ? { address: depositAddress, amount: new Prisma.Decimal(String(escrow.lockedAmount)).toFixed(8), asset: String(escrow.asset) } : null
  // Both spend paths can be signed before the payment outside the escrow: both parties' payout addresses come first.
  // Authorized for THIS funded outpoint: what markPaymentSent and the spend's facts() require.
  const authorizedFor = (role: 'BUYER' | 'SELLER') => !!funded && partyDestinations.some((r) => r.role === role && r.fundingTxid === funded.txid && r.fundingVout === funded.vout)
  const bothDestinations = authorizedFor('BUYER') && authorizedFor('SELLER')
  // What pays the address before the deposit is bound: 'detected' = an output of exactly the escrow amount, not yet
  // confirmed; 'confirmed' = such an output confirmed (the seller binds it; binding still checks amount, script and
  // depth). Confirmed outputs of another value are reported to the seller (expected and seen, in sats), not offered for binding.
  const outputs = ready !== null && !funded ? await depositOutputs(ready.address) : null
  const expectedSats = ready !== null ? btcDecimalToSats(ready.amount) : 0
  const confirmedValues = (outputs ?? []).filter((o) => o.confirmed).map((o) => o.value)
  const depositObserved = confirmedValues.includes(expectedSats) ? 'confirmed' as const : (outputs ?? []).some((o) => !o.confirmed && o.value === expectedSats) ? 'detected' as const : null
  // The read of the deposit address failed: the empty depositObserved and depositMismatch above then mean "not known", not
  // "nothing there". Only the fact, never the error; nothing here is decided by it.
  const depositCheckUnavailable = ready !== null && !funded && outputs === null
  const depositSeen = depositObserved === 'confirmed' && mine.includes('SELLER')
  const depositMismatch = mine.includes('SELLER') && confirmedValues.length > 0 && depositObserved !== 'confirmed' ? { expectedSats: String(expectedSats), seenSats: confirmedValues.map(String) } : null
  // The amount floor is checked again before the address is shown, never once the deposit is sent (one output of the
  // exact amount, detected or confirmed, or bound; dust or another value does not count): when it fails, no address and
  // the node's reason instead, before anyone is asked to send. An explorer failure (outputs null) counts as nothing
  // sent: the floor applies, the same rule as the address route (paysEscrowAmount). While funding is closed the address is
  // not given either, unless the exact amount is already there (once or more).
  // A cancelled trade gives no address at all: a deposit already sent is recorded and refunded, a new one must not be.
  const cancelled = tradeCancelled(escrow)
  const depositRefusal = cancelled && !funded ? { code: 'TRADE_CANCELLED', details: null } : ready !== null && !funded
    ? await depositHold(escrow, paysEscrowAmount((outputs ?? []).map((o) => o.value), expectedSats), depositObserved !== null)
    : null
  const deposit = depositRefusal ? null : ready

  // The spend due now and who still signs it, and before its plan exists, whether its fee fits now (the spend request
  // refuses the same way). Loaded only here: the spend module brings the escrow lifecycle, which nothing else needs.
  const { gen2SpendFeeView, gen2SpendSigningView } = require('./gen2-spend.service') as typeof import('./gen2-spend.service') // eslint-disable-line @typescript-eslint/no-var-requires
  const signing = funded && !broadcast ? await gen2SpendSigningView(escrowId) : null
  const spendFee = funded && !broadcast ? await gen2SpendFeeView(escrowId) : null
  // Who asks for the due spend while no plan exists: the seller for the cooperative release (it confirms the payment),
  // the favoured party after a ruling. Only with the fee read as fitting now (no button that leads to a refusal), never in EXPIRED.
  // The cooperative refund of THIS deposit and who signed it (the same plan markPaymentSent checks).
  const refundSigning = await refundSigningFor(escrowId, escrow.status, funded, !!broadcast, mine)
  const refundSignedByMe = (role: Gen2Role) => !!refundSigning?.signedBy.some((r) => r === role)
  const requester = signing && !signing.plan && spendFee?.state === 'ok' ? (signing.due.path === 'BILATERAL' ? 'SELLER' : signing.due.payee) : null
  const roles = mine.map((role) => {
    const destination = destinations.find((d) => d.role === role)
    const signed = myPlans.filter((p) => leafRoles(p.path).includes(role) && signatures.some((s) => s.role === role && s.txid === p.txid && s.path === p.path))
    // A refund is still to sign only while the escrow can refund (the payment mark closes it), and during a dispute only
    // the ruling's spend is: the node refuses the rest.
    const pending = myPlans.filter((p) => leafRoles(p.path).includes(role) && !signed.includes(p) && (p.kind !== 'REFUND' || REFUNDABLE_STATUSES.includes(escrow.status)) && !(p.path === 'BILATERAL' && escrow.status === 'DISPUTED'))
    let next: Gen2NextStep
    if (TERMINAL.includes(escrow.status)) next = 'done'
    else if (broadcast) next = 'wait-for-confirmations'
    else if (cancelled && !funded) next = role === 'SELLER' && depositSeen ? 'bind-deposit' : 'wait-for-funding'
    else if (!has(keys, role)) next = 'register-key'
    else if (!policy) next = 'wait-for-other-keys'
    else if (!has(possessions, role)) next = 'prove-possession'
    else if (isParty(role) && !has(confirmations, role)) next = 'confirm-descriptor'
    else if (!funded) next = role === 'SELLER' && depositSeen ? 'bind-deposit' : 'wait-for-funding'
    else if (isParty(role) && !destination) next = 'authorize-destination'
    else if (pending.length) next = 'sign-spend'
    // The payment between the parties happens outside the escrow; the buyer marks it, which moves the escrow to PAYMENT_PENDING.
    // A buyer who signed this deposit's refund cannot mark it any more (GEN2_REFUND_SIGNED_BY_BUYER): it waits for the refund.
    else if (isParty(role) && escrow.status === 'FUNDS_LOCKED') next = !bothDestinations ? 'wait-for-other-destination' : cancelled ? 'wait-for-spend' : role === 'BUYER' ? (refundSignedByMe(role) ? 'wait-for-spend' : 'mark-payment') : 'wait-for-payment'
    else next = role === requester ? 'request-spend' : 'wait-for-spend'
    return {
      role,
      keyRegistered: has(keys, role),
      possessionVerified: has(possessions, role),
      ...(isParty(role) ? {
        descriptorConfirmed: has(confirmations, role),
        // Recommended, never a step: the screen offers it before the payout address while 'not-generated'; nothing waits for it.
        recoveryFile: has(recoveryFiles, role) ? 'generated' as const : 'not-generated' as const,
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
  const [depositRead, releaseRead] = await Promise.all([
    funded ? chainReadOf(funded.txid, tip) : null,
    broadcast ? chainReadOf(broadcast.txid, tip) : null,
  ])
  const releaseConfirmations = releaseRead ? releaseRead.confirmations : 0
  const depositChain = funded && depositRead ? { confirmations: depositRead.confirmations, required, state: depositRead.state } : null
  // 'broadcast' means RECORDED FOR SENDING (the complete spend is stored before it is sent), never "sent": whether it is
  // on the network is spend.seen, from gen2SpendSeen (the same rule openDispute refuses on). The value is unchanged
  // for existing readers.
  const release = {
    state: !broadcast ? 'not-broadcast' as const : releaseConfirmations !== null && releaseConfirmations >= GEN2_SPEND_CONFIRMATIONS ? 'confirmed' as const : 'broadcast' as const,
    txid: broadcast?.txid ?? null,
    confirmations: releaseConfirmations,
    required: GEN2_SPEND_CONFIRMATIONS,
  }
  const spend = broadcast ? await spendViewOf(escrowId, broadcast.txid) : null
  // Prazos v6 §1.2-1.7: the payment window (V3 terms only; null otherwise) and what it allows now. Derived, never stored;
  // the signature guard (GEN2_PAYMENT_WINDOW_OPEN) decides under the lock, this is what the screen shows.
  const { gen2PaymentWindow } = require('./gen2-window') as typeof import('./gen2-window') // eslint-disable-line @typescript-eslint/no-var-requires
  const win = await gen2PaymentWindow(escrowId)
  const refundTxids = plans.filter((p) => p.kind === 'REFUND' && p.path === 'BILATERAL').map((p) => p.txid)
  const refundSigners = refundTxids.length
    ? (await prisma.gen2SpendSignature.findMany({ where: { escrowId, txid: { in: refundTxids }, path: 'BILATERAL', role: { in: ['BUYER', 'SELLER'] } }, select: { role: true } })).map((r) => r.role)
    : []
  const certain = funded ? !(await escrowFundingEvidenceService.isFundingUnproven(escrow)) : false
  const lockedCertain = escrow.status === 'FUNDS_LOCKED' && certain && !cancelled // nobody pays for a cancelled trade
  // The cooperative refund: never during a dispute (only the ruling's spend).
  const refundOpen = !!funded && !broadcast && escrow.status !== 'DISPUTED' && REFUNDABLE_STATUSES.includes(escrow.status)
  const allowed = {
    // Pay outside the escrow now: never with a refund signature recorded, uncertain funding or a closed window.
    canPay: lockedCertain && bothDestinations && !broadcast && refundSigners.length === 0 && (win ? win.open : true),
    canMark: lockedCertain && bothDestinations && !broadcast && !refundSigners.includes('BUYER'),
    // The seller's refund: not while the window is open, unless the buyer already signed it (the buyer gave up).
    // Both refund actions need the seller's (the payee's) authorization for the funded outpoint.
    canRequestRefund: refundOpen && authorizedFor('SELLER') && !win?.open,
    canSignRefund: refundOpen && authorizedFor('SELLER') && (!win?.open || refundSigners.includes('BUYER')),
    canDispute: ['FUNDS_LOCKED', 'PAYMENT_PENDING', 'EXPIRED'].includes(escrow.status) && !spend?.seen,
  }
  // v6 §5 `deadlines`: the window both parties signed, as the node derives it (no payment fact is read or claimed).
  const deadlines = win ? { windowMinutes: win.minutes, windowStartsAt: win.startsAt.toISOString(), windowEndsAt: win.endsAt.toISOString(), windowOpen: win.open } : null
  return { escrowId, status: escrow.status, policyReady: policy !== null, deposit, depositRefusal, depositMismatch, depositObserved, depositCheckUnavailable, funded, spend, spendSigning: signing?.plan ?? null, refundSigning, roles, depositChain, release, spendFee, deadlines, allowed }
}

/** The recorded spend with whether it is seen on the network (gen2SpendSeen); unavailable = the explorer could not be read. */
async function spendViewOf(escrowId: string, txid: string): Promise<{ txid: string; seen: boolean; unavailable: boolean }> {
  const { gen2SpendSeen } = require('./gen2-spend.service') as typeof import('./gen2-spend.service') // eslint-disable-line @typescript-eslint/no-var-requires
  return (await gen2SpendSeen(escrowId)) ?? { txid, seen: false, unavailable: false }
}

const HOLD_CODES = ['FUNDING_CLOSED', 'GEN2_FEE_TOO_HIGH_FOR_AMOUNT', 'GEN2_FEE_RATE_ABOVE_CAP', 'GEN2_FEE_ESTIMATE_UNAVAILABLE', 'GEN2_FEE_ESTIMATE_STALE']

/** The node's reason for holding the deposit address back, by its code (never parsed from a message); null when it may be shown. */
async function depositHold(escrow: { txLockId?: string | null; lockedAmount: unknown }, addressPaid: boolean, amountSeen: boolean): Promise<{ code: string; details: unknown } | null> {
  try {
    if (!amountSeen) assertFundingOpen('deposit address') // the same gate as the address route
    await assertDepositViable(escrow, addressPaid)
    return null
  } catch (e) {
    if (e instanceof AppError && HOLD_CODES.includes(e.code)) return { code: e.code, details: e.details }
    throw e
  }
}

/**
 * The escrow's public policy for a participant: what its signer imports and its recovery file keeps, with no account
 * key of anyone (@5 is nobody's key). The participant checks it on its own (verifyGen2PublicPolicy) before importing,
 * signing or confirming. Refused to a non-participant; a conflict until all five keys are registered.
 * `tradeCancelled`: no deposit must be sent. The policy is still answered: a deposit sent before the cancel is recorded and refunded with it.
 */
export async function gen2PublicPolicyFor(escrowId: string, participantId: string) {
  const escrow = await loadEscrow(escrowId)
  await rolesOf(escrow, participantId)
  const { publicPolicy } = await loadPolicyEscrow(escrowId)
  return { escrowId, ...publicPolicy, tradeCancelled: tradeCancelled(escrow) }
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
 * the Market adds its own page. Read-only. `tradeCancelled` as in the public policy.
 */
export async function gen2PolicyConfirmationRequestFor(escrowId: string, participantId: string) {
  const escrow = await loadEscrow(escrowId)
  const role = await partyRoleOf(escrow, participantId, 'confirms the escrow address')
  const request = gen2PolicyConfirmationSigningRequest(escrowId, await leafKeyPolicy(escrowId), gen2Network(), role, setupOptions())
  return { escrowId, role, request, tradeCancelled: tradeCancelled(escrow) }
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

/** A signer's answer to the deposit record request: the funded outpoint it recorded before writing the recovery file. */
export interface Gen2DepositRecordAnswer { txid: string; vout: number }

/**
 * Records that a party's signer generated the escrow recovery file for the bound deposit (its answer names the funded
 * outpoint). The node never receives the file and does not claim the person saved it; nothing waits for this record.
 * The answer carries no signature (it is a confirmation, not a key proof), so it is checked against the escrow's own
 * recorded deposit. Idempotent: a repeat, or a file generated again, returns the existing record.
 */
export async function recordGen2RecoveryFile(escrowId: string, role: 'BUYER' | 'SELLER', participantId: string, answer: Gen2DepositRecordAnswer) {
  if (!isParty(role)) throw new ForbiddenError('Only the buyer or the seller records a recovery file.')
  const escrow = await loadEscrow(escrowId)
  await assertActsFor(escrow, role, participantId)
  if (!escrow.txLockId || escrow.txLockVout === null || escrow.txLockVout === undefined) throw new EscrowError(`Escrow ${escrowId} has no recorded deposit yet.`)
  if (answer.txid !== escrow.txLockId || answer.vout !== escrow.txLockVout) throw new ValidationError('The answer names another deposit than the one recorded for this escrow.')
  const where = { escrowId_role: { escrowId, role } }
  const existing = await prisma.gen2RecoveryFileRecord.findUnique({ where })
  if (existing) return { escrowId, role, recoveryFile: 'generated' as const, created: false }
  try {
    await prisma.gen2RecoveryFileRecord.create({ data: { escrowId, role, fundingTxid: escrow.txLockId, fundingVout: escrow.txLockVout } })
  } catch (e) {
    if (!(e instanceof Prisma.PrismaClientKnownRequestError && e.code === 'P2002')) throw e
    return { escrowId, role, recoveryFile: 'generated' as const, created: false } // a concurrent repeat recorded it first
  }
  return { escrowId, role, recoveryFile: 'generated' as const, created: true }
}

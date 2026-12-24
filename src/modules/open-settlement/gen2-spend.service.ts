/**
 * Gen-2 Taproot escrow (MULTISIG_TAPROOT), regtest candidate: the escrow's one spend.
 *
 * - Cooperative (both parties sign the bilateral leaf): RELEASE pays the buyer from PAYMENT_PENDING, REFUND pays the
 *   seller from FUNDS_LOCKED or EXPIRED; during a dispute both parties may still agree on either, before or after a ruling.
 * - After a ruling: one designated person decides the dispute. To execute the decision, the favoured party and at least
 *   two of the three operators must sign; the operators do not vote on who is right. The node checks the decision and the
 *   destination before it finalizes (assertSpendAuthorized); the operators' own signing tool does not check them yet.
 *   RELEASE pays the buyer (buyer + quorum leaf), REFUND the seller (seller + quorum leaf). No split path.
 *
 * Each spend is planned once from recorded facts (the bound funding outpoint, the payee's write-once destination for
 * it, a fee that pays the cap) and the unsigned transaction is recorded before the first signature; every signature is
 * checked against that record, and a later configuration change never rebuilds it. One input, one output, no change.
 * The first complete spend is recorded before it is sent and closes every other path for the outpoint; a retry
 * re-sends or reconciles that same transaction, and the escrow moves only once the explorer shows the outpoint spent
 * by it. The node finalizes only a complete leaf, after re-reading the funding depth, and never holds a spend key.
 */
import * as bitcoin from 'bitcoinjs-lib'
import { Prisma } from '@prisma/client'
import { prisma } from '../../common/database'
import { AppError, EscrowError, ForbiddenError, ValidationError } from '../../common/errors'
import { config } from '../../config'
import { verifyAuthorityDecisionSignature, type AuthorityDecisionPayload } from './arbitration-authority'
import { claimEscrowTransition, publishEscrowTransition, recordEscrowTransition, VALID_TRANSITIONS, withEscrowFundingLock } from './escrow-lifecycle'
import { BroadcastRejected } from './broadcast-outcome'
import { broadcastRawTransaction, fetchChainTipHeight, fetchFeeRateSatsPerVByte, fetchOutpointSpendStatus, fetchTransactionConfirmationStatus } from './multisig.provider'
import { assertActsFor, gen2FundingDepth, loadEscrow, loadPolicyEscrow } from './gen2-escrow.service'
import { checkGen2SignedPsbt, finalizeGen2Psbt, Gen2FeeRefusal, gen2SpendFee, gen2SpendSigningRequest, gen2SpendPsbt, verifyGen2Destination, GEN2_MAX_FEE_PROPORTION_BPS, GEN2_MAX_FEE_RATE_SAT_PER_VB, type Gen2Role, type Gen2SpendPath, type Gen2SpendRequest } from './gen2-btc'
import { gen2Network, GEN2_SPEND_CONFIRMATIONS, REFUNDABLE_STATUSES } from './gen2-gate'
import { depositIsRefundOnly, refundOnlyRefusal } from './deposit-amount'
import { gen2FeeEstimate } from './gen2-floor'

export type Gen2SpendKind = 'RELEASE' | 'REFUND'
type Payee = 'BUYER' | 'SELLER'
type PolicyEscrow = Awaited<ReturnType<typeof loadPolicyEscrow>>
type Decision = { payload: AuthorityDecisionPayload; signature: string; arbiterRef: string }

interface Plan {
  id: string
  escrowId: string
  kind: Gen2SpendKind
  path: Gen2SpendPath
  payee: Payee
  request: Gen2SpendRequest
  feeSats: bigint
  txid: string
  psbt: string
  decision: Decision | null
  policy: PolicyEscrow
}

const network = gen2Network
const terminalOf = (kind: Gen2SpendKind) => (kind === 'RELEASE' ? 'COMPLETED' : 'REFUNDED')
// During a dispute only the ruling's spend is prepared, recorded or completed: a cooperative signature given before the
// dispute must not complete a spend against the ruling. Checked when the spend is asked for, when a signature is
// recorded and when it completes (under the escrow's lock).
const cooperativeDisputed = (escrowId: string) =>
  new AppError(`Escrow ${escrowId} is disputed: a cooperative spend is not accepted during a dispute; only the ruling's spend is.`, 409, 'GEN2_COOPERATIVE_SPEND_DISPUTED')

/**
 * The resolved ruling of a disputed escrow, verified: a decision v2 naming this funding outpoint and signed by the ruling
 * key of the escrow's commitment pair. Always checked from recorded facts; `refused` says why there is none usable.
 */
async function verifiedRuling(escrowId: string, row: { commitmentPairId: string | null }, funded: { txid: string; vout: number }): Promise<{ kind: Gen2SpendKind; decision: Decision } | { refused: string }> {
  const dispute = await prisma.dispute.findFirst({ where: { escrowId } })
  if (!dispute || dispute.status !== 'RESOLVED' || (dispute.ruling !== 'RELEASE' && dispute.ruling !== 'REFUND')) {
    return { refused: `Escrow ${escrowId} is disputed without a RELEASE or REFUND ruling: nothing can be spent before the ruling.` }
  }
  if (dispute.authorityDecisionVersion !== 2 || !dispute.authoritySignature || !dispute.authorityIssuedAt || !dispute.arbiterId) {
    return { refused: `The ruling of escrow ${escrowId} is not a decision v2 bound to its funding outpoint.` }
  }
  // The decision must still name this escrow's funding outpoint and verify against the ruling key of the signed pair.
  const payload: AuthorityDecisionPayload = {
    disputeId: dispute.id, escrowId, appealRound: dispute.appealRound, authorityId: dispute.arbiterId, outcome: dispute.ruling,
    buyerBps: null, issuedAt: dispute.authorityIssuedAt.toISOString(), version: 2, outpoint: `${funded.txid}:${funded.vout}`,
  }
  const pair = row.commitmentPairId ? await prisma.commitmentPair.findUnique({ where: { id: row.commitmentPairId }, select: { arbitration: true } }) : null
  const arbiterRef = (pair?.arbitration as { arbiterRef?: string } | undefined)?.arbiterRef
  if (!arbiterRef || !verifyAuthorityDecisionSignature(payload, dispute.authoritySignature, arbiterRef)) {
    return { refused: `The ruling of escrow ${escrowId} does not verify against the ruling key of its commitment pair for this funding outpoint.` }
  }
  return { kind: dispute.ruling, decision: { payload, signature: dispute.authoritySignature, arbiterRef } }
}

/** Which spend is asked for now, from recorded facts only; refused when anything is missing or inconsistent. */
async function facts(escrowId: string, kindInput: string | undefined, cooperative: boolean | undefined) {
  const row = await loadEscrow(escrowId)
  network() // refuses a node whose network Gen-2 does not run on, before anything is read or built
  if (!row.txLockId || row.txLockVout === null || row.txLockVout === undefined || !row.fundedAmount) {
    throw new EscrowError(`Escrow ${escrowId} has no bound funding: nothing to spend.`)
  }
  const funded = { txid: row.txLockId, vout: row.txLockVout, amountSats: BigInt(new Prisma.Decimal(row.fundedAmount).mul(1e8).toFixed(0)) }

  // The caller's `cooperative` only selects which spend to PREPARE: the bilateral one, or the ruling's. It grants
  // nothing: a spend is finalized and sent only after assertSpendAuthorized() verifies, from recorded facts, the
  // signatures its leaf requires on this very transaction and the payee's signed destination for this outpoint.
  let kind: Gen2SpendKind
  let path: Gen2SpendPath
  let decision: Decision | null = null
  if (row.status === 'DISPUTED' && cooperative === true) throw cooperativeDisputed(escrowId)
  const ruled = row.status === 'DISPUTED' ? await verifiedRuling(escrowId, row, funded) : null
  if (ruled) {
    if ('refused' in ruled) throw new EscrowError(ruled.refused)
    if (kindInput && kindInput !== ruled.kind) throw new ValidationError(`The ruling of escrow ${escrowId} is ${ruled.kind}, not ${kindInput}.`)
    kind = ruled.kind
    path = kind === 'RELEASE' ? 'BUYER_WITH_QUORUM' : 'SELLER_WITH_QUORUM'
    decision = ruled.decision
  } else {
    if (kindInput !== 'RELEASE' && kindInput !== 'REFUND') throw new ValidationError('kind must be RELEASE or REFUND')
    kind = kindInput
    const allowed = kind === 'RELEASE' ? ['PAYMENT_PENDING'] : REFUNDABLE_STATUSES.filter((s) => s !== 'DISPUTED')
    if (!allowed.includes(row.status)) {
      const message = `A cooperative ${kind} needs escrow ${escrowId} in ${allowed.join(' or ')}, not ${row.status}.`
      // The refund can no longer happen (the payment was marked, or it closed): the same code as a refusal under the lock.
      throw kind === 'REFUND' ? new AppError(message, 409, 'GEN2_REFUND_SIGNATURE_NOT_RECORDED') : new EscrowError(message)
    }
    path = 'BILATERAL'
  }
  if (kind === 'RELEASE' && depositIsRefundOnly(row)) throw refundOnlyRefusal(`Escrow ${escrowId}`)
  const payee: Payee = kind === 'RELEASE' ? 'BUYER' : 'SELLER'
  const destination = await prisma.gen2DestinationAuthorization.findUnique({ where: { escrowId_role: { escrowId, role: payee } } })
  if (!destination || destination.fundingTxid !== funded.txid || destination.fundingVout !== funded.vout) {
    throw new EscrowError(`The ${payee} has not authorized a payout destination for escrow ${escrowId}'s funding outpoint.`)
  }
  return { kind, path, payee, funded, address: destination.address, decision }
}

function refused<T>(build: () => T): T {
  try {
    return build()
  } catch (e) {
    if (e instanceof Gen2FeeRefusal) throw e
    throw new EscrowError(String((e as Error).message).replace(/^gen2 spend: /, 'Gen-2 spend refused: '))
  }
}

/**
 * A fee refusal of the plan as the node's own error: its code (503 only when there is no fee estimate), the figures it
 * was computed from and, only when no complete spend of this escrow is recorded, nothingSent. The caps never move.
 */
export async function gen2FeeHeld(escrowId: string, e: Gen2FeeRefusal): Promise<never> {
  const sent = await prisma.gen2SpendBroadcast.findUnique({ where: { escrowId }, select: { txid: true } })
  throw new AppError(e.message.replace(/^gen2 spend: /, 'Gen-2 spend refused: '), e.code === 'GEN2_FEE_ESTIMATE_UNAVAILABLE' ? 503 : 409, e.code, [{ ...e.details, ...(sent ? {} : { nothingSent: true }) }])
}

/** The fee estimate for a plan, read now; no estimate is a fee refusal of its own, never a guessed fee. */
async function planFeeRate(): Promise<number> {
  try {
    return await fetchFeeRateSatsPerVByte()
  } catch {
    throw new Gen2FeeRefusal('GEN2_FEE_ESTIMATE_UNAVAILABLE', 'gen2 spend: no usable fee estimate', { feeRateSatPerVb: NaN, maxFeeRateSatPerVb: GEN2_MAX_FEE_RATE_SAT_PER_VB })
  }
}
const txidOf = (psbtB64: string) => bitcoin.Transaction.fromBuffer(bitcoin.Psbt.fromBase64(psbtB64).data.getTransaction()).getId()

/**
 * For the steps: whether the spend the escrow now waits for (the RELEASE once the payment is marked, or a verified
 * ruling's spend) fits the fee caps at the shared fee estimate, before its plan exists. Null when no such spend is due,
 * or its plan or a complete spend is already recorded. Never reads the explorer per call and never throws for the
 * estimate or the fee: a refusal is reported by its code, with nothingSent (no complete spend is recorded here).
 */
export async function gen2SpendFeeView(escrowId: string): Promise<{ kind: Gen2SpendKind; path: Gen2SpendPath; state: 'ok' | Gen2FeeRefusal['code'] | 'GEN2_FEE_ESTIMATE_STALE'; nothingSent?: true; chain: Record<string, unknown> } | null> {
  const row = await loadEscrow(escrowId)
  if (row.status !== 'PAYMENT_PENDING' && row.status !== 'DISPUTED') return null
  let f: Awaited<ReturnType<typeof facts>>
  try {
    f = await facts(escrowId, row.status === 'PAYMENT_PENDING' ? 'RELEASE' : undefined, undefined)
  } catch {
    return null // no spend is due yet (no ruling, no destination): nothing to report
  }
  const [plan, sent] = await Promise.all([
    prisma.gen2SpendPlan.findUnique({ where: { escrowId_path_kind: { escrowId, path: f.path, kind: f.kind } }, select: { txid: true } }),
    prisma.gen2SpendBroadcast.findUnique({ where: { escrowId }, select: { txid: true } }),
  ])
  if (plan || sent) return null
  const caps = { maxFeeRateSatPerVb: GEN2_MAX_FEE_RATE_SAT_PER_VB, maxFeeProportionBps: GEN2_MAX_FEE_PROPORTION_BPS }
  const estimate = await gen2FeeEstimate()
  if (estimate.state !== 'ok') return { kind: f.kind, path: f.path, state: estimate.state === 'no-estimate' ? 'GEN2_FEE_ESTIMATE_UNAVAILABLE' : 'GEN2_FEE_ESTIMATE_STALE', nothingSent: true, chain: caps }
  const policy = await loadPolicyEscrow(escrowId)
  try {
    gen2SpendFee(policy.policy, network(), { funded: f.funded, path: f.path, address: f.address, ...caps, feeRateSatPerVb: estimate.rate })
    return { kind: f.kind, path: f.path, state: 'ok', chain: { ...caps, feeRateSatPerVb: estimate.rate } }
  } catch (e) {
    if (e instanceof Gen2FeeRefusal) return { kind: f.kind, path: f.path, state: e.code, nothingSent: true, chain: { ...e.details } }
    throw e
  }
}

/**
 * The spend due now and who still signs its recorded plan (read-only, roles and counts only). The due spend is chosen as
 * gen2SpendFeeView chooses it: the cooperative release in PAYMENT_PENDING, the ruling's path in DISPUTED; none in any
 * other status (EXPIRED included) or before the payee's destination. `plan` is null while no plan of that spend is
 * recorded; the whole view is null once a spend was sent. `signedBy` reads only the signature rows the node recorded
 * after checking them against the stored PSBT (submitGen2SpendSignature), never a "sent" signal.
 */
export async function gen2SpendSigningView(escrowId: string): Promise<{
  due: { kind: Gen2SpendKind; path: Gen2SpendPath; payee: 'BUYER' | 'SELLER' }
  plan: { kind: Gen2SpendKind; path: Gen2SpendPath; txid: string; signedBy: Gen2Role[]; awaitingParties: Gen2Role[]; operatorsNeeded: number } | null
} | null> {
  const row = await loadEscrow(escrowId)
  if (row.status !== 'PAYMENT_PENDING' && row.status !== 'DISPUTED') return null
  let f: Awaited<ReturnType<typeof facts>>
  try {
    f = await facts(escrowId, row.status === 'PAYMENT_PENDING' ? 'RELEASE' : undefined, undefined)
  } catch {
    return null // no spend is due yet (no ruling, no destination)
  }
  const [plan, sent] = await Promise.all([
    prisma.gen2SpendPlan.findUnique({ where: { escrowId_path_kind: { escrowId, path: f.path, kind: f.kind } }, select: { txid: true } }),
    prisma.gen2SpendBroadcast.findUnique({ where: { escrowId }, select: { txid: true } }),
  ])
  if (sent) return null
  const due = { kind: f.kind, path: f.path, payee: f.payee }
  if (!plan) return { due, plan: null }
  const leaf: Gen2Role[] = f.path === 'BILATERAL' ? ['BUYER', 'SELLER'] : [f.path === 'BUYER_WITH_QUORUM' ? 'BUYER' : 'SELLER', 'ARBITER_1', 'ARBITER_2', 'ARBITER_3']
  const rows = await prisma.gen2SpendSignature.findMany({ where: { escrowId, txid: plan.txid, path: f.path }, select: { role: true } })
  const signedBy = leaf.filter((r) => rows.some((x) => x.role === r))
  const operators = signedBy.filter((r) => r.startsWith('ARBITER')).length
  return {
    due,
    plan: {
      kind: f.kind, path: f.path, txid: plan.txid, signedBy,
      awaitingParties: leaf.filter((r) => (r === 'BUYER' || r === 'SELLER') && !signedBy.includes(r)),
      operatorsNeeded: f.path === 'BILATERAL' ? 0 : Math.max(0, 2 - operators),
    },
  }
}

/**
 * The spend's plan: recorded once per (escrow, path, kind) before the first signature, then only read back. The record
 * is rebuilt from its own stored values and must give the stored transaction, or nothing is signed or sent.
 */
async function planFor(escrowId: string, kindInput: string | undefined, cooperative: boolean | undefined): Promise<Plan> {
  const f = await facts(escrowId, kindInput, cooperative)
  const policy = await loadPolicyEscrow(escrowId)
  const net = network()
  const key = { escrowId_path_kind: { escrowId, path: f.path, kind: f.kind } }
  let stored = await prisma.gen2SpendPlan.findUnique({ where: key })
  if (!stored) {
    // Pilot rule: the network's current estimate proposes the fee, the receiver pays it, and it must stay within the
    // smaller of 25 sat/vB and 5% of the escrow. No estimate, or one above the limit: no plan, the caller retries later.
    const maxFeeRateSatPerVb = GEN2_MAX_FEE_RATE_SAT_PER_VB
    let feeSats: bigint
    try {
      const feeRateSatPerVb = await planFeeRate()
      feeSats = refused(() => gen2SpendFee(policy.policy, net, { funded: f.funded, path: f.path, address: f.address, maxFeeRateSatPerVb, maxFeeProportionBps: GEN2_MAX_FEE_PROPORTION_BPS, feeRateSatPerVb }))
    } catch (e) {
      if (e instanceof Gen2FeeRefusal) return gen2FeeHeld(escrowId, e)
      throw e
    }
    const request: Gen2SpendRequest = { funded: f.funded, path: f.path, outputs: [{ address: f.address, valueSats: f.funded.amountSats - feeSats }], maxFeeRateSatPerVb, maxFeeProportionBps: GEN2_MAX_FEE_PROPORTION_BPS }
    const psbt = refused(() => gen2SpendPsbt(policy.policy, net, request))
    await prisma.gen2SpendPlan.createMany({
      data: [{ escrowId, kind: f.kind, path: f.path, payee: f.payee, address: f.address, valueSats: request.outputs[0].valueSats, feeSats, maxFeeRateSatPerVb, txid: txidOf(psbt), psbt }],
      skipDuplicates: true, // a concurrent first request recorded it: read that one back
    })
    stored = await prisma.gen2SpendPlan.findUnique({ where: key })
    if (!stored) throw new EscrowError(`The spend plan of escrow ${escrowId} could not be recorded.`)
  }
  if (stored.address !== f.address || stored.payee !== f.payee) throw new EscrowError(`The recorded spend plan of escrow ${escrowId} no longer matches its authorized destination.`)
  const request: Gen2SpendRequest = { funded: f.funded, path: f.path, outputs: [{ address: stored.address, valueSats: BigInt(stored.valueSats) }], maxFeeRateSatPerVb: stored.maxFeeRateSatPerVb, maxFeeProportionBps: GEN2_MAX_FEE_PROPORTION_BPS }
  const psbt = refused(() => gen2SpendPsbt(policy.policy, net, request))
  if (psbt !== stored.psbt || txidOf(psbt) !== stored.txid) throw new EscrowError(`The recorded spend plan of escrow ${escrowId} does not rebuild to its own transaction: nothing is signed or sent.`)
  return { id: stored.id, escrowId, kind: f.kind, path: f.path, payee: f.payee, request, feeSats: BigInt(stored.feeSats), txid: stored.txid, psbt: stored.psbt, decision: f.decision, policy }
}

/** Roles a participant may sign for in this spend: the parties of its leaf, or the operators for a quorum leaf. */
async function rolesOf(escrowId: string, participantId: string, path: Gen2SpendPath): Promise<Gen2Role[]> {
  const row = await loadEscrow(escrowId)
  const leafRoles: Gen2Role[] = path === 'BILATERAL' ? ['BUYER', 'SELLER'] : [path === 'BUYER_WITH_QUORUM' ? 'BUYER' : 'SELLER', 'ARBITER_1', 'ARBITER_2', 'ARBITER_3']
  const mine: Gen2Role[] = []
  for (const role of leafRoles) {
    try { await assertActsFor(row, role, participantId); mine.push(role) } catch { /* not this role */ }
  }
  if (mine.length === 0) throw new ForbiddenError(`Not a signer of this escrow's ${path} spend.`)
  return mine
}

/** The complete spend already recorded for this escrow's outpoint, if any: it closes every other path. */
async function recordedSpend(escrowId: string) {
  return prisma.gen2SpendBroadcast.findUnique({ where: { escrowId }, include: { plan: true } })
}
/**
 * Whether this escrow's recorded spend is SEEN on the network: the explorer shows the funding outpoint spent by exactly
 * the recorded txid (the same test closeIfBuried closes on). The only rule for "sent": the steps' spend.seen and
 * openDispute's refusal both use it. null when no complete spend is recorded. seen is false when the outpoint is
 * unspent, spent by another transaction, or the explorer cannot be read; `unavailable` says the read failed, which
 * proves neither that the spend was sent nor that it was not.
 */
export async function gen2SpendSeen(escrowId: string): Promise<{ txid: string; seen: boolean; unavailable: boolean } | null> {
  const recorded = await prisma.gen2SpendBroadcast.findUnique({ where: { escrowId }, select: { txid: true } })
  if (!recorded) return null
  const row = await prisma.escrow.findUnique({ where: { id: escrowId }, select: { txLockId: true, txLockVout: true } })
  if (!row?.txLockId || row.txLockVout === null || row.txLockVout === undefined) return { txid: recorded.txid, seen: false, unavailable: false }
  try {
    const spend = await fetchOutpointSpendStatus(row.txLockId, row.txLockVout)
    return { txid: recorded.txid, seen: spend.spent && spend.spendingTxid === recorded.txid, unavailable: false }
  } catch {
    return { txid: recorded.txid, seen: false, unavailable: true }
  }
}

function refuseOtherPath(escrowId: string, recorded: { txid: string; plan: { path: string; kind: string } }, plan: { path: string; kind: string }) {
  if (recorded.plan.path !== plan.path || recorded.plan.kind !== plan.kind) {
    throw new EscrowError(`Escrow ${escrowId}'s funding outpoint already has a complete ${recorded.plan.kind} spend (${recorded.plan.path}, ${recorded.txid}): no other spend is accepted.`)
  }
}

/** The recorded unsigned PSBT a signer signs, with what it must check: path, destination, amount, fee and, after a ruling, the decision. */
export async function gen2SpendRequestFor(escrowId: string, participantId: string, kind?: string, cooperative?: boolean) {
  const f = await facts(escrowId, kind, cooperative)
  await rolesOf(escrowId, participantId, f.path)
  const recorded = await recordedSpend(escrowId)
  if (recorded) refuseOtherPath(escrowId, recorded, f)
  const p = await planFor(escrowId, kind, cooperative)
  const out = p.request.outputs[0]
  // The payee's signed destination travels with the request: a signer checks who the spend pays without trusting the node.
  const authorized = await prisma.gen2DestinationAuthorization.findUnique({ where: { escrowId_role: { escrowId, role: p.payee } }, select: { signature: true } })
  const spend = {
    escrowId, kind: p.kind, path: p.path, txid: p.txid, psbt: p.psbt,
    funded: { txid: p.request.funded.txid, vout: p.request.funded.vout, amountSats: p.request.funded.amountSats.toString() },
    destination: { role: p.payee, address: out.address, amountSats: out.valueSats.toString(), signature: authorized?.signature ?? null },
    feeSats: p.feeSats.toString(), maxFeeRateSatPerVb: p.request.maxFeeRateSatPerVb, maxFeeProportionBps: p.request.maxFeeProportionBps,
    decision: p.decision,
  }
  // The same spend as a request for the participant's signer (no return address: the Market adds its page). Without
  // the payee's signed address there is none: a signer checks who the spend pays without trusting the node.
  const { publicPolicy } = await loadPolicyEscrow(escrowId)
  const expiresAt = new Date(Date.now() + SPEND_REQUEST_TTL_SECONDS * 1000).toISOString()
  return { ...spend, request: spend.destination.signature ? gen2SpendSigningRequest(spend, publicPolicy, gen2Network(), { expiresAt }) : null }
}

// As long as a set-up request: the signer refuses it after this.
const SPEND_REQUEST_TTL_SECONDS = 600

/**
 * Records the caller's own checked signatures for the recorded plan; when the leaf is complete, re-reads the funding
 * depth, records the finalized transaction (the outpoint's one spend), sends it and moves the escrow once the spend is
 * seen. Once a complete spend is recorded, a call for it re-sends or reconciles it; any other spend is refused.
 */
export async function submitGen2SpendSignature(escrowId: string, participantId: string, signedPsbt: string, kind?: string, cooperative?: boolean) {
  const recorded = await recordedSpend(escrowId)
  if (recorded) {
    // Any signer of the recorded spend may re-drive it (no kind needed); a call naming another spend is refused.
    if (kind !== undefined || cooperative !== undefined) refuseOtherPath(escrowId, recorded, await facts(escrowId, kind, cooperative))
    await rolesOf(escrowId, participantId, recorded.plan.path as Gen2SpendPath)
    return reconcile(escrowId, recorded, participantId)
  }
  const f = await facts(escrowId, kind, cooperative)
  const mine = await rolesOf(escrowId, participantId, f.path)
  const p = await planFor(escrowId, kind, cooperative)
  const net = network()
  const check = checkGen2SignedPsbt(String(signedPsbt), p.policy.policy, net, p.request)
  if (!check.ok) throw new ValidationError(`Signature refused: ${check.reason}.`)
  const foreign = check.signers.filter((r) => !mine.includes(r))
  if (foreign.length) throw new ForbiddenError(`Signature refused: it carries the signature of ${foreign.join(', ')}, a role you do not hold.`)
  if (check.signers.length === 0) throw new ValidationError('Signature refused: no signature for this spend.')
  const sigs = bitcoin.Psbt.fromBase64(check.psbt).data.inputs[0].tapScriptSig ?? []
  const rows = sigs.flatMap((s) => {
    const role = roleOfKey(p, Buffer.from(s.pubkey).toString('hex'))
    return role ? [{ escrowId, txid: p.txid, path: p.path, role, pubkey: Buffer.from(s.pubkey).toString('hex'), signature: Buffer.from(s.signature).toString('hex') }] : []
  })
  // A refund signature is recorded under the escrow's lock, the same one markPaymentSent() takes: a payment marked first
  // refuses it here, and a signature recorded first is seen by the mark. Nothing is recorded once the refund is closed.
  await withEscrowFundingLock(escrowId, async (tx) => {
    await assertSpendSignaturesRecordable(tx, escrowId, p, rows.map((r) => r.role))
    await tx.gen2SpendSignature.createMany({ data: rows, skipDuplicates: true })
  })
  return completeIfReady(p, participantId)
}

/**
 * Under the escrow's lock (withEscrowFundingLock), before signatures of `roles` on plan `p` are recorded: no cooperative
 * signature while the escrow is DISPUTED (only the ruling's spend), a refund is recorded only while it can still happen
 * (FUNDS_LOCKED, EXPIRED or DISPUTED: a payment marked first refuses it), and,
 * prazos v6 §1.5, the seller's signature on the cooperative refund is refused while the payment window is open and the
 * buyer has not signed that refund (409 GEN2_PAYMENT_WINDOW_OPEN). Both read in `tx`, so an authorization, a buyer
 * signature or a mark recorded first is seen.
 */
export async function assertSpendSignaturesRecordable(tx: Prisma.TransactionClient, escrowId: string, p: { kind: string; path: string; txid: string }, roles: string[]): Promise<void> {
  const now = await tx.escrow.findUnique({ where: { id: escrowId }, select: { status: true } })
  if (p.path === 'BILATERAL' && now?.status === 'DISPUTED') throw cooperativeDisputed(escrowId)
  if (p.kind !== 'REFUND') return
  if (!now || !REFUNDABLE_STATUSES.includes(now.status)) throw new AppError(`Escrow ${escrowId} is ${now?.status ?? 'missing'} now: its refund signature is not recorded.`, 409, 'GEN2_REFUND_SIGNATURE_NOT_RECORDED')
  if (p.path !== 'BILATERAL' || !roles.includes('SELLER')) return
  const { gen2PaymentWindow } = require('./gen2-window') as typeof import('./gen2-window') // eslint-disable-line @typescript-eslint/no-var-requires
  const win = await gen2PaymentWindow(escrowId, tx)
  if (!win?.open) return
  const buyerSigned = roles.includes('BUYER') || (await tx.gen2SpendSignature.count({ where: { escrowId, txid: p.txid, path: p.path, role: 'BUYER' } })) > 0
  if (!buyerSigned) {
    throw new AppError(`Escrow ${escrowId}'s payment window is open until ${win.endsAt.toISOString()}: the seller's refund signature is not recorded while the buyer can still pay.`, 409, 'GEN2_PAYMENT_WINDOW_OPEN', { endsAt: win.endsAt.toISOString() })
  }
}

/** Which role's key (x-only, in this spend's leaf) a signature belongs to. */
function roleOfKey(p: Plan, pubkey: string): Gen2Role | null {
  // derivedKeys hold each role's leaf keys: [bilateral or buyer-quorum branch, seller-quorum branch] for operators,
  // [bilateral, own quorum branch] for parties (gen2-escrow.ts).
  const k = p.policy.escrow.derivedKeys
  const op = p.path === 'SELLER_WITH_QUORUM' ? 1 : 0
  const candidates: [Gen2Role, string][] = p.path === 'BILATERAL'
    ? [['BUYER', k.buyer[0]], ['SELLER', k.seller[0]]]
    : [[p.payee, p.payee === 'BUYER' ? k.buyer[1] : k.seller[1]], ['ARBITER_1', k.arbiters[0][op]], ['ARBITER_2', k.arbiters[1][op]], ['ARBITER_3', k.arbiters[2][op]]]
  return candidates.find(([, key]) => key === pubkey)?.[0] ?? null
}

/**
 * The server's authorization to finalize and send a spend, from recorded facts only (never from the caller's choice of
 * path). `signers` are the roles whose signatures verified on this plan's own transaction (checkGen2SignedPsbt over
 * the recorded PSBT). A bilateral spend needs BOTH parties; a ruling's spend needs its decision, the favoured party and
 * two operators. In every case the payee's destination must be the authorized one for this funded outpoint, and its
 * signature must verify against the escrow's policy now. Otherwise nothing is finalized, recorded or broadcast.
 */
async function assertSpendAuthorized(p: Plan, signers: Gen2Role[]): Promise<void> {
  const required: Gen2Role[] = p.path === 'BILATERAL' ? ['BUYER', 'SELLER'] : [p.payee]
  const missing = required.filter((r) => !signers.includes(r))
  if (missing.length) throw new EscrowError(`Escrow ${p.escrowId}'s ${p.path} spend is not authorized: no verified signature of ${missing.join(' and ')} on its transaction; nothing finalized or broadcast.`)
  if (p.path !== 'BILATERAL') {
    if (!p.decision) throw new EscrowError(`Escrow ${p.escrowId}'s ${p.path} spend has no verified ruling: nothing finalized or broadcast.`)
    if (signers.filter((r) => r.startsWith('ARBITER_')).length < 2) throw new EscrowError(`Escrow ${p.escrowId}'s ${p.path} spend needs two operators' signatures: nothing finalized or broadcast.`)
  }
  const out = p.request.outputs[0]
  const fields = { network: network(), escrowId: p.escrowId, role: p.payee, funded: { txid: p.request.funded.txid, vout: p.request.funded.vout }, address: out.address }
  const dest = await prisma.gen2DestinationAuthorization.findUnique({ where: { escrowId_role: { escrowId: p.escrowId, role: p.payee } } })
  if (!dest || dest.address !== out.address || dest.fundingTxid !== fields.funded.txid || dest.fundingVout !== fields.funded.vout || !verifyGen2Destination(fields, String(dest.signature), p.policy.escrow)) {
    throw new EscrowError(`Escrow ${p.escrowId}'s ${p.path} spend does not pay the ${p.payee}'s signed destination for this funding outpoint: nothing finalized or broadcast.`)
  }
}

async function completeIfReady(p: Plan, triggeredBy: string) {
  const net = network()
  // Only this plan's path: another path's plan can give the same txid (the txid has no witness), and its keys are not this leaf's.
  const rows = await prisma.gen2SpendSignature.findMany({ where: { escrowId: p.escrowId, txid: p.txid, path: p.path } })
  const psbt = bitcoin.Psbt.fromBase64(p.psbt)
  const leaf = psbt.data.inputs[0].tapBip32Derivation![0].leafHashes[0] // the chosen leaf, as the plan offered it
  if (rows.length) psbt.updateInput(0, { tapScriptSig: rows.map((r) => ({ pubkey: Buffer.from(r.pubkey, 'hex'), leafHash: leaf, signature: Buffer.from(r.signature, 'hex') })) })
  const check = checkGen2SignedPsbt(psbt.toBase64(), p.policy.policy, net, p.request)
  if (!check.ok) throw new EscrowError(`Recorded signatures for escrow ${p.escrowId} no longer check: ${check.reason}.`)
  if (!check.complete) return { escrowId: p.escrowId, txid: p.txid, path: p.path, signers: check.signers, complete: false as const }
  await assertSpendAuthorized(p, check.signers)

  // The funding must still have the required depth now; otherwise nothing is finalized, recorded or broadcast.
  const depth = await gen2FundingDepth(p.request.funded.txid)
  if (depth.depth < config.multisig.requiredConfirmations) {
    throw new EscrowError(`Funding of escrow ${p.escrowId} has ${depth.depth} of the required ${config.multisig.requiredConfirmations} confirmation(s) now: nothing finalized or broadcast.`)
  }
  const rawHex = finalizeGen2Psbt(psbt.toBase64(), p.policy.policy, net, p.request)
  const txid = bitcoin.Transaction.fromHex(rawHex).getId()
  // One spend per outpoint: the first complete spend is recorded before it is sent; a concurrent complete spend of
  // another path finds it and is refused. Under the escrow's lock, the escrow must still be able to reach this spend's
  // terminal status (markPaymentSent() takes the same lock and refuses once a spend is recorded): otherwise nothing is sent.
  await withEscrowFundingLock(p.escrowId, async (tx) => {
    const now = await tx.escrow.findUnique({ where: { id: p.escrowId }, select: { status: true } })
    const to = terminalOf(p.kind)
    if (p.path === 'BILATERAL' && now?.status === 'DISPUTED') throw cooperativeDisputed(p.escrowId)
    if (!now || (now.status !== to && !(VALID_TRANSITIONS[now.status] ?? []).includes(to))) {
      throw new EscrowError(`Escrow ${p.escrowId} is ${now?.status ?? 'missing'} now and cannot become ${to}: the ${p.kind} spend is not recorded or broadcast.`)
    }
    await tx.gen2SpendBroadcast.createMany({ data: [{ escrowId: p.escrowId, planId: p.id, txid, rawHex }], skipDuplicates: true })
  })
  const recorded = await recordedSpend(p.escrowId)
  if (!recorded) throw new EscrowError(`The complete spend of escrow ${p.escrowId} could not be recorded: nothing broadcast.`)
  refuseOtherPath(p.escrowId, recorded, p)
  return { ...(await reconcile(p.escrowId, recorded, triggeredBy)), signers: check.signers }
}

export { GEN2_SPEND_CONFIRMATIONS }

/**
 * Brings the escrow in line with its recorded spend: sends it while the funding outpoint is unspent, and moves the
 * escrow (once) only when the explorer shows the outpoint spent by exactly that transaction, with GEN2_SPEND_CONFIRMATIONS confirmations: a less buried
 * spend could still be replaced. The move records the escrow event the trade and its notifications follow and, for a
 * bilateral agreement during a dispute, closes that dispute without a ruling.
 */
type Recorded = { txid: string; rawHex: string; plan: { path: string; kind: string } }
type OutpointSpend = Awaited<ReturnType<typeof fetchOutpointSpendStatus>>

async function reconcile(escrowId: string, recorded: Recorded, triggeredBy: string) {
  const row = await loadEscrow(escrowId)
  const outpoint = { txid: row.txLockId!, vout: row.txLockVout! }
  let spend = await fetchOutpointSpendStatus(outpoint.txid, outpoint.vout)
  if (!spend.spent) {
    try {
      await broadcastRawTransaction(recorded.rawHex)
    } catch (err) {
      if (err instanceof BroadcastRejected) throw new EscrowError(`The network refused escrow ${escrowId}'s recorded spend ${recorded.txid}; it stays the outpoint's only spend and nothing moved: ${(err as Error).message}`)
      throw err // unknown outcome: a later call reconciles
    }
    spend = await fetchOutpointSpendStatus(outpoint.txid, outpoint.vout)
  }
  return closeIfBuried(row, recorded, triggeredBy, spend, true)
}

/**
 * Moves the escrow (once) when the outpoint is spent by exactly its recorded spend, buried GEN2_SPEND_CONFIRMATIONS
 * deep; otherwise it waits. Reads the explorer and the database only: it never builds, signs or sends a transaction,
 * which is why the node's own close (closeRecordedGen2Spends) may call it and nothing else. `spend` must be the
 * explorer's read of this escrow's funding outpoint, made by the caller; `sent` reports whether the caller sent the spend.
 */
export async function closeIfBuried(row: { id: string; status: string }, recorded: Recorded, triggeredBy: string, spend: OutpointSpend, sent: boolean) {
  const escrowId = row.id
  const result = { escrowId, txid: recorded.txid, path: recorded.plan.path as Gen2SpendPath }
  if (!spend.spent) return { ...result, complete: false as const, sent, status: row.status }
  if (spend.spendingTxid !== recorded.txid) {
    throw new EscrowError(`Escrow ${escrowId}'s funding outpoint was spent by ${spend.spendingTxid}, not by its recorded spend ${recorded.txid}: nothing moved.`)
  }
  // Pilot rule: the escrow closes only once its spend has GEN2_SPEND_CONFIRMATIONS confirmations; until then it waits.
  const mined = await fetchTransactionConfirmationStatus(recorded.txid)
  const confirmations = mined.confirmed && mined.blockHeight !== null ? Math.max(0, (await fetchChainTipHeight()) - mined.blockHeight + 1) : 0
  if (confirmations < GEN2_SPEND_CONFIRMATIONS) return { ...result, complete: false as const, sent, seen: true, confirmations, status: row.status }

  const to = terminalOf(recorded.plan.kind as Gen2SpendKind)
  const event = to === 'COMPLETED' ? 'settlement.escrow.released' : 'settlement.escrow.refunded'
  const moved = await withEscrowFundingLock(escrowId, async (tx) => {
    const now = await tx.escrow.findUnique({ where: { id: escrowId }, select: { status: true, tradeId: true } })
    if (!now || now.status === to) return null // already moved, in the same transaction as its event
    const from = now.status
    const dispute = await tx.dispute.findFirst({ where: { escrowId, status: { not: 'RESOLVED' } } })
    if (dispute && recorded.plan.path === 'BILATERAL') await tx.dispute.updateMany({ where: { id: dispute.id, status: { not: 'RESOLVED' } }, data: { status: 'RESOLVED', resolvedAt: new Date(), resolution: 'AGREEMENT' } })
    await claimEscrowTransition(escrowId, from, to, tx)
    await tx.escrow.update({ where: { id: escrowId }, data: { txReleaseId: recorded.txid, ...(to === 'COMPLETED' ? { releasedAt: new Date() } : {}) } })
    // A ruling's spend carries its dispute; a bilateral agreement does not (it is no ruling against either party).
    const ruled = recorded.plan.path !== 'BILATERAL' ? await tx.dispute.findFirst({ where: { escrowId, status: 'RESOLVED' }, select: { id: true } }) : null
    const extra = { txId: recorded.txid, ...(ruled ? { disputeId: ruled.id } : {}) }
    const transitionId = await recordEscrowTransition(tx, escrowId, from, to, triggeredBy, event, extra)
    return transitionId ? { transitionId, from, tradeId: now.tradeId, extra } : null
  })
  if (moved) await publishEscrowTransition(escrowId, moved.tradeId, moved.from, to, triggeredBy, event, moved.extra, moved.transitionId)
  return { ...result, complete: true as const, status: to }
}

/** The actor recorded on a transition the node makes on its own (not a participant: no participant id has this form). */
export const GEN2_CLOSE_ACTOR = 'system:gen2-close-reconciler'
const GEN2_CLOSE_BATCH = 50
const GEN2_CLOSE_TICK_BUDGET_MS = 15_000
let gen2CloseCursor: string | null = null

/** Test-only: restart the bounded close pass from the first escrow. */
export function resetGen2CloseCursor(): void {
  gen2CloseCursor = null
}

export interface Gen2CloseReport {
  gen2Closed: Array<{ escrowId: string; txid: string; status: string }>
  requiresManualReview: Array<{ escrowId: string; reason: string }>
  failed: Array<{ escrowId: string; error: string }>
}

/**
 * The node closes a Gen-2 escrow on its own once its recorded spend is buried: no participant has to come back.
 * Observe-only by construction: it follows the recorded transaction through closeIfBuried() and never calls
 * reconcile() or broadcastRawTransaction(), so it never signs, builds or sends anything (a spend that left the mempool
 * stays waiting until a participant's own call re-sends it). Idempotent: the move is made under the escrow's lock and
 * only from a non-terminal status. Bounded per tick (keyset cursor + time budget) so its explorer reads never delay the
 * settlement recovery passes that run before it.
 */
export async function closeRecordedGen2Spends(report: Gen2CloseReport): Promise<void> {
  const started = Date.now()
  const page = await prisma.escrow.findMany({
    where: {
      type: 'MULTISIG_TAPROOT',
      status: { notIn: ['COMPLETED', 'REFUNDED', 'SPLIT'] },
      gen2SpendBroadcast: { isNot: null },
      ...(gen2CloseCursor ? { id: { gt: gen2CloseCursor } } : {}),
    },
    orderBy: { id: 'asc' },
    take: GEN2_CLOSE_BATCH,
    select: { id: true },
  })
  gen2CloseCursor = page.length === GEN2_CLOSE_BATCH ? page[page.length - 1].id : null
  let lastChecked: string | null = null
  for (const { id } of page) {
    if (Date.now() - started > GEN2_CLOSE_TICK_BUDGET_MS) {
      gen2CloseCursor = lastChecked
      break
    }
    lastChecked = id
    try {
      const recorded = await recordedSpend(id)
      if (!recorded) continue
      const row = await loadEscrow(id)
      const spend = await fetchOutpointSpendStatus(row.txLockId!, row.txLockVout!)
      if (spend.spent && spend.spendingTxid !== recorded.txid) {
        report.requiresManualReview.push({ escrowId: id, reason: `GEN2_FOREIGN_SPEND: funding outpoint ${row.txLockId}:${row.txLockVout} was spent by ${spend.spendingTxid}, not by the recorded spend ${recorded.txid}; nothing moved.` })
        continue
      }
      const closed = await closeIfBuried(row, recorded, GEN2_CLOSE_ACTOR, spend, false)
      if (closed.complete) report.gen2Closed.push({ escrowId: id, txid: closed.txid, status: closed.status })
    } catch (err) {
      report.failed.push({ escrowId: id, error: err instanceof Error ? err.message : String(err) })
    }
  }
}

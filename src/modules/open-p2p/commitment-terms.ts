/**
 * E25/E26 F4: the node's side of the commitment pair (docs/E25_COMMITMENT_PAIR_API.md). The node supplies canonical
 * terms anchored on the Offer revision the trade accepted; each party verifies them and signs on its own device. The
 * pair itself is persisted and judged by commitment-pair.service.ts; this module only decides which rail, arbitration
 * policy and arbiter key a new pair may name, and who may act on a trade's pairs.
 */
import { prisma } from '../../common/database'
import { NotFoundError } from '../../common/errors'
import { assertRailOpen } from '../../common/day0-closed-rails'
import { config } from '../../config'
import { offerEnvelopeRepository } from '../open-liquidity/offer-envelope-repository'
import { feePolicyService } from '../open-settlement/fee-policy.service'
import { assertDeploymentEligible } from '../open-settlement/escrow-providers'
import { arbitrationCapabilityFor } from '../open-settlement/arbitration-policy'
import { GEN2_POLICY_VERSION_PREFIX, GEN2_RAIL, currentGen2OperatorSet, gen2CreationOpen, recordGen2OperatorSet, type Gen2OperatorSet } from '../open-settlement/gen2-gate'
import { assertNoRoleConflict, assertPairRolesClear } from '../open-settlement/role-conflict'
import { hashArbitrationPolicy, type ArbitrationCommitmentV1, type ArbitrationPolicyV1 } from './arbitration-commitment'
import { CommitmentPairRefused, CommitmentPairService, loadFeePolicy, type PairRole } from './commitment-pair.service'
import {
  DEFAULT_PAYMENT_WINDOW_MINUTES, feePolicyDigest, isTradeCommitmentV2, PAYMENT_WINDOW_RAILS, tradeCommitmentDomainTag,
  type TradeCommitmentV1, type TradeCommitmentV2, type TradeCommitmentV3,
} from './trade-commitment'

/** A pending pair must be completed within this window (database clock); after it, the parties sign a new pair. */
export const COMMITMENT_PENDING_MS = 15 * 60 * 1000

/**
 * Arbitration policies by rail. Immutable per policyVersion: a change is a new version, never an edit.
 * MULTISIG (legacy) names one fixed arbiter in the script. Gen-2 is not here: its policy names its operator set, so it
 * is built per set by gen2ArbitrationPolicy() below.
 */
export const ARBITRATION_POLICIES: Readonly<Record<string, Readonly<ArbitrationPolicyV1>>> = Object.freeze({
  MULTISIG: Object.freeze({
    policyVersion: 'sails-arbitration-multisig-fixed-v1',
    capability: 'FIXED_ARBITER_COMMITMENT',
    mode: 'trusted-list',
    rail: 'MULTISIG',
    arbiterSelection: 'fixed',
    appeal: 'NONE_SCRIPT_FIXED',
    hosting: 'PARTIES_KEEP_EVIDENCE_NODE_MAY_HOST_NOT_SOLE_SOURCE',
    liveness: 'NONE_UNDER_CURRENT_SCRIPT',
  }),
})

/**
 * Gen-2 policy: one designated person decides the dispute (arbiterRef, the Ed25519 key that signs rulings). To execute
 * the decision, the favoured party and at least two of the three operators must sign; the operators do not vote on who
 * is right. The node checks the decision and the destination before it finalizes the spend; the operators' own signing
 * tool does not check them yet. The operators are fixed by the version the parties sign (its
 * policyVersion names the digest of their ids and identity keys). FIXED_ARBITER_COMMITMENT means only that this
 * authority is fixed at commitment.
 */
export function gen2ArbitrationPolicy(operatorSetDigest: string): Readonly<ArbitrationPolicyV1> {
  return Object.freeze({
    policyVersion: GEN2_POLICY_VERSION_PREFIX + operatorSetDigest,
    capability: 'FIXED_ARBITER_COMMITMENT',
    mode: 'trusted-list',
    rail: GEN2_RAIL,
    arbiterSelection: 'fixed',
    appeal: 'NONE_SCRIPT_FIXED',
    hosting: 'PARTIES_KEEP_EVIDENCE_NODE_MAY_HOST_NOT_SOLE_SOURCE',
    liveness: 'NONE_UNDER_CURRENT_SCRIPT',
  })
}

const policyCapability = (rail: string) => (rail === GEN2_RAIL ? 'FIXED_ARBITER_COMMITMENT' : ARBITRATION_POLICIES[rail]?.capability)

/** The rail of a new pair for a trade of this asset. */
const RAIL_FOR_ASSET: Readonly<Record<string, string>> = { BTC: 'MULTISIG' }
/** Rails a pair uses only when asked for by name; never chosen by default. */
const OPT_IN_RAILS_FOR_ASSET: Readonly<Record<string, readonly string[]>> = { BTC: [GEN2_RAIL] }

function railEligible(rail: string): boolean {
  try {
    assertRailOpen({ escrowType: rail })
    assertDeploymentEligible(rail)
  } catch {
    return false
  }
  return policyCapability(rail) === arbitrationCapabilityFor(rail)
}

/**
 * The rails a new pair may use. On regtest MULTISIG (and Gen-2 when open); on the explicit signet rehearsal Gen-2 alone;
 * nothing elsewhere. Only through the existing eligibility
 * (Day 0 closed rails, deployment eligibility, the rail's proven arbitration capability) and only with a ruling key.
 */
export function commitmentEnabledRails(): ReadonlySet<string> {
  if (!config.settlement?.arbiterRulingPublicKey) return new Set()
  if (config.multisig?.network === 'regtest') return new Set(['MULTISIG', ...(gen2CreationOpen() ? [GEN2_RAIL] : [])].filter(railEligible))
  // The signet rehearsal (explicit configuration) opens Gen-2 alone; the legacy rail never runs off regtest.
  return new Set(gen2CreationOpen() ? [GEN2_RAIL].filter(railEligible) : [])
}

// Built on first use, so importing the routes (src/app.ts) has no side effect.
let service: CommitmentPairService | undefined
const pairService = (): CommitmentPairService =>
  (service ??= new CommitmentPairService({ enabledRails: commitmentEnabledRails, maxPendingMs: COMMITMENT_PENDING_MS }))

const notFound = (id: string) => new NotFoundError('Trade', id)

/** The trade, its parties and its accepted revision; 404 for anyone but its buyer or seller. */
export async function tradeForParty(tradeId: string, participantId: string) {
  const trade = await prisma.trade.findUnique({
    where: { id: tradeId },
    select: { id: true, buyerId: true, sellerId: true, asset: true, amount: true, tradeIntentId: true, acceptedEnvelopeId: true, offer: { select: { userId: true } } },
  })
  if (!trade || (participantId !== trade.buyerId && participantId !== trade.sellerId)) throw notFound(tradeId)
  return trade
}

/** The accepted revision, which must still be the Offer's current resolved one (the service re-reads it at every operation). */
async function acceptedRevision(trade: { acceptedEnvelopeId: string | null }) {
  if (!trade.acceptedEnvelopeId) throw new CommitmentPairRefused('E25_OFFER_ENVELOPE_INVALID', { field: 'acceptedEnvelopeId' })
  const row = await prisma.offerEnvelope.findUnique({ where: { id: trade.acceptedEnvelopeId } })
  if (!row) throw new CommitmentPairRefused('E25_OFFER_ENVELOPE_INVALID', { field: 'acceptedEnvelopeId' })
  const latest = await offerEnvelopeRepository.getLatest(row.ownerPublicKey, row.logicalOfferId)
  if (latest.status !== 'RESOLVED' || latest.row.id !== row.id) throw new CommitmentPairRefused('E25_OFFER_ENVELOPE_INVALID', { field: 'envelope.superseded' })
  return row
}

/** The asset's default rail, or the one asked for by name; a rail that is not open is refused, never swapped for another. */
function enabledRailFor(asset: string, requested?: unknown): string {
  const rail = requested === undefined ? RAIL_FOR_ASSET[asset] : requested
  const known = rail === RAIL_FOR_ASSET[asset] || (OPT_IN_RAILS_FOR_ASSET[asset] ?? []).includes(rail as string)
  if (typeof rail !== 'string' || !known || !commitmentEnabledRails().has(rail)) throw new CommitmentPairRefused('E25_RAIL_NOT_ENABLED')
  return rail
}

/** The policy a new pair on this rail signs, and for Gen-2 the operator set its version names. */
async function arbitrationPolicyFor(rail: string) {
  if (rail !== GEN2_RAIL) return { policy: ARBITRATION_POLICIES[rail], operators: undefined }
  const operators = await currentGen2OperatorSet()
  return { policy: gen2ArbitrationPolicy(operators.digest), operators }
}

/** Refused before anyone signs: the roles a new pair of this trade would fix. */
const assertTradeRoles = (trade: { buyerId: string; sellerId: string }, operators?: Gen2OperatorSet) =>
  assertNoRoleConflict({ partyIds: [trade.buyerId, trade.sellerId], arbiterRef: config.settlement.arbiterRulingPublicKey, operators })

async function liveFeePolicyId(rail: string): Promise<string> {
  const live = await feePolicyService.findLivePolicyForRail(rail)
  if (!live) throw new CommitmentPairRefused('E25_FEE_POLICY_NOT_PUBLISHED')
  return live.id
}

/** The canonical terms of a new pair for this trade (GET /v1/openp2p/trades/:id/commitment-terms). */
export async function commitmentTerms(tradeId: string, participantId: string, requestedRail?: string) {
  const trade = await tradeForParty(tradeId, participantId)
  const rail = enabledRailFor(trade.asset, requestedRail)
  const envelope = await acceptedRevision(trade)
  const takerId = trade.offer.userId === trade.buyerId ? trade.sellerId : trade.buyerId
  const taker = await prisma.user.findUniqueOrThrow({ where: { id: takerId }, select: { publicKey: true } })
  const feePolicyVersionId = await liveFeePolicyId(rail)
  const feePolicy = await loadFeePolicy(feePolicyVersionId)
  const [{ t }] = await prisma.$queryRaw<Array<{ t: Date }>>`SELECT date_trunc('milliseconds', clock_timestamp()) AS t`
  const proposedAt = t.toISOString()
  const expiresAt = new Date(Math.min(t.getTime() + COMMITMENT_PENDING_MS, envelope.expiresAt.getTime())).toISOString()
  const { policy, operators } = await arbitrationPolicyFor(rail)
  await assertTradeRoles(trade, operators)
  const signed = offerEnvelopeRepository.reconstructSignedEnvelope(envelope)
  // A rail with a payment window gets V3 terms (the window both parties sign); the others keep V2, unchanged.
  const windowed = PAYMENT_WINDOW_RAILS.includes(rail)
  const base = {
    anchorRef: trade.tradeIntentId!, offerEnvelopeDigest: envelope.contentDigest, offerLogicalId: envelope.logicalOfferId,
    offerRevision: envelope.revision, makerPublicKey: envelope.ownerPublicKey, takerPublicKey: taker.publicKey, side: signed.side,
    asset: trade.asset, rail, network: config.multisig.network, amount: trade.amount.toFixed(8), priceUsd: signed.priceUsd,
    paymentMethod: signed.paymentMethod, feePolicyVersionId, feePolicyDigest: feePolicyDigest(feePolicy)!, proposedAt, expiresAt,
  }
  const tradeTerms: Omit<TradeCommitmentV2, 'paymentDestinationDigest'> | Omit<TradeCommitmentV3, 'paymentDestinationDigest'> = windowed
    ? { commitmentVersion: 3, ...base, paymentWindowMinutes: DEFAULT_PAYMENT_WINDOW_MINUTES }
    : { commitmentVersion: 2, ...base }
  const arbitration: Omit<ArbitrationCommitmentV1, 'commitmentDigest'> = {
    commitmentDomainTag: tradeCommitmentDomainTag(tradeTerms as unknown as TradeCommitmentV1), anchorRef: tradeTerms.anchorRef, makerPublicKey: tradeTerms.makerPublicKey,
    takerPublicKey: tradeTerms.takerPublicKey, rail, arbitrationCapability: policy.capability, arbitrationPolicyDigest: hashArbitrationPolicy(policy),
    arbiterRef: config.settlement.arbiterRulingPublicKey!, proposedAt, expiresAt,
  }
  // For Gen-2 the operator set in clear, so each party can check the digest its policy version names.
  const arbitrationTerms = operators ? { commitment: arbitration, policy, operators } : { commitment: arbitration, policy }
  return { trade: tradeTerms, feePolicy, arbitration: arbitrationTerms, offerEnvelope: signed }
}

export interface ProposeBody {
  idempotencyKey: string
  trade: { commitment: TradeCommitmentV1; declaredDigest: string; takerSignature: string }
  arbitration: { commitment: ArbitrationCommitmentV1; declaredDigest: string; takerSignature: string }
}

/** The taker proposes and signs a pair for this trade; the node supplies the arbitration policy. */
export async function proposeCommitmentPair(tradeId: string, participantId: string, body: ProposeBody) {
  const trade = await tradeForParty(tradeId, participantId)
  const c = body.trade.commitment
  const rail = enabledRailFor(trade.asset, c?.rail)
  if (!isTradeCommitmentV2(c)) throw new CommitmentPairRefused('E25_COMMITMENT_VERSION_REQUIRED', { field: 'commitmentVersion' })
  // V3 on a rail with a payment window, V2 on the others: a mismatch is refused here, before any escrow or deposit
  // address exists, and never accepted as the other version.
  const v3Rail = PAYMENT_WINDOW_RAILS.includes(c.rail)
  if (c.commitmentVersion !== (v3Rail ? 3 : 2) as number) throw new CommitmentPairRefused('E25_COMMITMENT_VERSION_REQUIRED', { field: 'commitmentVersion' })
  if (c.anchorRef !== trade.tradeIntentId) throw new CommitmentPairRefused('E25_ANCHOR_MISMATCH')
  if (c.rail !== rail) throw new CommitmentPairRefused('E25_RAIL_NOT_ENABLED')
  if (c.network !== config.multisig.network) throw new CommitmentPairRefused('E25_NONCANONICAL_FIELD', { field: 'network' })
  const envelope = await acceptedRevision(trade)
  if (c.offerEnvelopeDigest !== envelope.contentDigest) throw new CommitmentPairRefused('E25_OFFER_ENVELOPE_INVALID', { field: 'offerEnvelopeDigest' })
  if (c.feePolicyVersionId !== await liveFeePolicyId(rail)) throw new CommitmentPairRefused('E25_FEE_POLICY_DIGEST_MISMATCH', { field: 'feePolicyVersionId' })
  if (body.arbitration.commitment.arbiterRef !== config.settlement.arbiterRulingPublicKey) throw new CommitmentPairRefused('E26_ARBITER_REF_INVALID')
  const { policy, operators } = await arbitrationPolicyFor(rail)
  await assertTradeRoles(trade, operators)
  if (operators) await recordGen2OperatorSet(operators) // the set the policy version names, before the pair exists
  return pairService().proposePair({
    participantId, idempotencyKey: body.idempotencyKey,
    trade: body.trade,
    arbitration: { ...body.arbitration, policy: { ...policy } },
  })
}

/** The pairs of this trade, newest first, for its parties. */
export async function listCommitmentPairs(tradeId: string, participantId: string) {
  const trade = await tradeForParty(tradeId, participantId)
  if (!trade.tradeIntentId) return []
  const rows = await prisma.commitmentPair.findMany({ where: { anchorRef: trade.tradeIntentId }, orderBy: { createdAt: 'desc' } })
  return rows.map((r) => ({
    pairId: r.id, anchorRef: r.anchorRef, state: r.state, executable: r.state === 'COMMITTED', reason: r.reason,
    commitmentDigest: r.commitmentDigest, arbitrationCommitmentDigest: r.arbitrationCommitmentDigest,
    trade: r.trade, arbitration: r.arbitration, policy: r.policy, expiresAt: (r.trade as unknown as TradeCommitmentV1).expiresAt,
    signed: { maker: r.makerReceivedAt !== null, taker: r.takerReceivedAt !== null },
  }))
}

/** The pair's trade (404 for anyone but its parties) and the session's role in the pair. */
async function pairForParty(pairId: string, participantId: string): Promise<{ role: PairRole; trade: { buyerId: string; sellerId: string } }> {
  const pair = await prisma.commitmentPair.findUnique({ where: { id: pairId }, select: { anchorRef: true, trade: true } })
  const trade = pair && await prisma.trade.findFirst({ where: { tradeIntentId: pair.anchorRef }, select: { buyerId: true, sellerId: true } })
  if (!pair || !trade || (participantId !== trade.buyerId && participantId !== trade.sellerId)) throw new NotFoundError('CommitmentPair', pairId)
  const user = await prisma.user.findUniqueOrThrow({ where: { id: participantId }, select: { publicKey: true } })
  const c = pair.trade as unknown as TradeCommitmentV1
  if (user.publicKey === c.makerPublicKey) return { role: 'maker', trade }
  if (user.publicKey === c.takerPublicKey) return { role: 'taker', trade }
  throw new CommitmentPairRefused('E25_NOT_A_PARTY')
}

export async function signCommitmentPair(pairId: string, participantId: string, body: { idempotencyKey: string; tradeSignature: string; arbitrationSignature: string }) {
  const { role, trade } = await pairForParty(pairId, participantId)
  await assertPairRolesClear(pairId, trade) // the pair may be older than this rule; withdrawing it stays open
  return pairService().signPair({ ...body, participantId, pairId, role })
}

export async function withdrawCommitmentPair(pairId: string, participantId: string, body: { idempotencyKey: string; proof: string }) {
  const { role } = await pairForParty(pairId, participantId)
  return pairService().withdrawPair({ ...body, participantId, pairId, role })
}

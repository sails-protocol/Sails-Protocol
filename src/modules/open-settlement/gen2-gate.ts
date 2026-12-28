/**
 * Gen-2 Taproot escrow (MULTISIG_TAPROOT): the creation gate and the operator set a commitment pair fixes.
 * Kept free of the Bitcoin code, so the trade and escrow paths can ask "is Gen-2 open?" without loading it.
 */
import { createHash } from 'crypto'
import { prisma } from '../../common/database'
import type { Prisma } from '@prisma/client'
import { EscrowError, RoleConflictError } from '../../common/errors'
import { config } from '../../config'

export const GEN2_RAIL = 'MULTISIG_TAPROOT'
/** Confirmations of the recorded spend before the escrow closes (pilot); the deposit has its own rule (config.multisig). */
export const GEN2_SPEND_CONFIRMATIONS = 3
/** Where a refund signature is still recorded: the payment mark (PAYMENT_PENDING) and a closed escrow end the refund. */
export const REFUNDABLE_STATUSES: readonly string[] = ['FUNDS_LOCKED', 'EXPIRED', 'DISPUTED']
export const GEN2_OPERATOR_SET_DOMAIN_TAG = 'sails-gen2-operator-set-v1'
/**
 * The Gen-2 amount floor (gen2-floor.ts). Not configuration: changing any of these is a code change, reviewed and
 * recorded. The margin raises the fee estimate before the floor is computed (10000 bps = 2x, a rehearsal value): the fee
 * can rise between publishing an offer or issuing a deposit address and the spend, so the floor reduces, not removes,
 * the risk of an escrow stuck under the 5% fee cap. One fee reading serves every check: read again after the refresh
 * window, used at most until the maximum age counted from when it was read, then refused as stale.
 */
export const GEN2_MINIMUM_FEE_MARGIN_BPS = 10_000
export const GEN2_FEE_ESTIMATE_REFRESH_MS = 60_000
export const GEN2_FEE_ESTIMATE_MAX_AGE_MS = 120_000
/**
 * The Gen-2 arbitration policy version is this prefix plus the digest of its operator set: each set is its own immutable
 * version, signed by the parties through the policy digest. Changing an operator makes a new version for new pairs only.
 */
export const GEN2_POLICY_VERSION_PREFIX = 'sails-arbitration-gen2-quorum-v1/'

export type Gen2Network = 'mainnet' | 'testnet' | 'regtest' | 'signet'
/** The networks Gen-2 runs on by default. Starts with regtest only; another network is added here by a separate decision, never by config. */
export const GEN2_NETWORKS: readonly Gen2Network[] = ['regtest']
/**
 * The one rehearsal network, only with GEN2_REHEARSAL_NETWORK=signet: the node runs MULTISIG_NETWORK=testnet for the
 * address format, never as the escrow's network, and its explorer must serve the public signet (checked by its genesis).
 */
export const GEN2_SIGNET = { nodeNetwork: 'testnet', genesisHash: '00000008819873e925422c1ff0f99f7cc9bbb232af63a077a480a3633bee1ef6' } as const

/** This node's Gen-2 network; absent, unknown, unlisted or an inconsistent rehearsal setting is refused, with no fallback. */
export function gen2Network(): Gen2Network {
  const n = config.multisig?.network as Gen2Network | undefined
  const rehearsal = config.features?.gen2RehearsalNetwork
  if (rehearsal === undefined) {
    if (n && GEN2_NETWORKS.includes(n)) return n
  } else if (rehearsal === 'signet' && n === GEN2_SIGNET.nodeNetwork) {
    return 'signet'
  }
  const what = rehearsal === undefined ? (n ?? 'an unset network') : `rehearsal network ${rehearsal || '(empty)'} with node network ${n ?? '(unset)'}`
  throw new EscrowError(`Gen-2 Taproot escrows do not run on ${what} on this node.`, 'DISABLED')
}

const listed = (): boolean => {
  try { gen2Network(); return true } catch { return false }
}

/**
 * A refunded Gen-2 escrow gives its offer capacity back only on the depth evidence the release reorg sweeper records (L4), and
 * that sweeper is also what sees a closed escrow's spend leave the chain. New Gen-2 escrows are therefore admitted only with
 * MULTISIG_RELEASE_REORG_SWEEPER=true. Admission only: escrows that already exist keep their whole lifecycle (spend, refund,
 * recovery, exit) whatever this says.
 */
export const gen2ReleaseSweeperOn = (): boolean => config.features?.multisigReleaseReorgSweeper === true

/** Open only with GEN2_TAPROOT_ESCROW=true and the release reorg sweeper on, on a listed network. Existing escrows never pass through here. */
export function gen2CreationOpen(): boolean {
  return config.features?.gen2TaprootEscrow === true && gen2ReleaseSweeperOn() && listed()
}

/**
 * Every Gen-2 operation on an escrow (keys, proofs, deposit, destination, spend, reconciliation) runs only on a listed
 * network. The flag gates creation alone: with it off, escrows already created keep their whole lifecycle.
 */
export function assertGen2Network(): void {
  gen2Network()
}

export function assertGen2CreationOpen(): void {
  if (config.features?.gen2TaprootEscrow !== true) {
    throw new EscrowError('Gen-2 Taproot escrow creation is turned off on this node (GEN2_TAPROOT_ESCROW).', 'DISABLED')
  }
  if (!gen2ReleaseSweeperOn()) {
    throw new EscrowError('Gen-2 Taproot escrow creation needs the release reorg sweeper on this node (MULTISIG_RELEASE_REORG_SWEEPER=true).', 'DISABLED')
  }
  gen2Network()
}

export interface Gen2OperatorSet { digest: string; operatorIds: string[]; operatorPublicKeys: string[] }

/** The digest a Gen-2 policy version names: the three operators, in order, with their identity keys. */
export function gen2OperatorSetDigest(operatorIds: readonly string[], operatorPublicKeys: readonly string[]): string {
  const fields = [GEN2_OPERATOR_SET_DOMAIN_TAG, ...operatorIds.flatMap((id, i) => [id, operatorPublicKeys[i]])]
  return createHash('sha256').update(fields.join('\x1f'), 'utf8').digest('hex')
}

/** The operator set a new Gen-2 pair would fix: the three configured operators and their current identity keys. */
export async function currentGen2OperatorSet(): Promise<Gen2OperatorSet> {
  const operatorIds = [...(config.settlement?.trustedArbitrators ?? [])]
  if (operatorIds.length !== 3 || new Set(operatorIds).size !== 3) {
    throw new EscrowError('Gen-2 needs exactly three different operators (TRUSTED_ARBITRATORS).', 'DISABLED')
  }
  const users = await prisma.user.findMany({ where: { id: { in: operatorIds } }, select: { id: true, publicKey: true } })
  const operatorPublicKeys = operatorIds.map((id) => {
    const key = users.find((u) => u.id === id)?.publicKey
    if (!key) throw new EscrowError(`Gen-2 operator ${id} has no identity key.`, 'DISABLED')
    return key
  })
  if (new Set(operatorPublicKeys.map((k) => k.toLowerCase())).size !== 3) {
    throw new EscrowError('Gen-2 needs three operators with three different identity keys (TRUSTED_ARBITRATORS).', 'DISABLED')
  }
  // Whoever decides a dispute is never one of the three who sign its spend.
  if (operatorPublicKeys.some((k) => k.toLowerCase() === config.settlement?.arbiterRulingPublicKey?.toLowerCase())) throw new RoleConflictError()
  return { digest: gen2OperatorSetDigest(operatorIds, operatorPublicKeys), operatorIds, operatorPublicKeys }
}

/** Records a set by its digest (append-only, content-addressed: recording it again writes nothing). */
export async function recordGen2OperatorSet(set: Gen2OperatorSet): Promise<void> {
  await prisma.gen2OperatorSet.createMany({ data: [set], skipDuplicates: true })
}

/** The operators fixed by the policy version of an escrow's signed commitment pair; never the current configuration. */
export async function gen2OperatorsOfPair(commitmentPairId: string | null): Promise<string[]> {
  return (await gen2OperatorSetOf(commitmentPairId ? await prisma.commitmentPair.findUnique({ where: { id: commitmentPairId }, select: { rail: true, policy: true } }) : null)).operatorIds
}

/** The recorded operator set a loaded pair's policy version names; refused when it is not a Gen-2 pair or not recorded. */
export async function gen2OperatorSetOf(pair: { rail: string; policy: unknown } | null, db: Pick<Prisma.TransactionClient, 'gen2OperatorSet'> = prisma): Promise<Gen2OperatorSet> {
  if (!pair || pair.rail !== GEN2_RAIL) throw new EscrowError('This escrow has no Gen-2 commitment pair.')
  const version = (pair.policy as { policyVersion?: unknown } | null)?.policyVersion
  const digest = typeof version === 'string' && version.startsWith(GEN2_POLICY_VERSION_PREFIX) ? version.slice(GEN2_POLICY_VERSION_PREFIX.length) : null
  const set = digest ? await db.gen2OperatorSet.findUnique({ where: { digest } }) : null
  if (!set || gen2OperatorSetDigest(set.operatorIds, set.operatorPublicKeys) !== set.digest) {
    throw new EscrowError('The operator set of this escrow\'s commitment pair is not recorded.')
  }
  return set
}

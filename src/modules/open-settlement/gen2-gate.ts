/**
 * Gen-2 Taproot escrow (MULTISIG_TAPROOT): the creation gate and the operator set a commitment pair fixes.
 * Kept free of the Bitcoin code, so the trade and escrow paths can ask "is Gen-2 open?" without loading it.
 */
import { createHash } from 'crypto'
import { prisma } from '../../common/database'
import { EscrowError } from '../../common/errors'
import { config } from '../../config'

export const GEN2_RAIL = 'MULTISIG_TAPROOT'
export const GEN2_OPERATOR_SET_DOMAIN_TAG = 'sails-gen2-operator-set-v1'
/**
 * The Gen-2 arbitration policy version is this prefix plus the digest of its operator set: each set is its own immutable
 * version, signed by the parties through the policy digest. Changing an operator makes a new version for new pairs only.
 */
export const GEN2_POLICY_VERSION_PREFIX = 'sails-arbitration-gen2-quorum-v1/'

/** Open only with GEN2_TAPROOT_ESCROW=true on regtest. Existing escrows never pass through here. */
export function gen2CreationOpen(): boolean {
  return config.features?.gen2TaprootEscrow === true && config.multisig?.network === 'regtest'
}

/**
 * Every Gen-2 operation on an escrow (keys, proofs, deposit, destination, spend, reconciliation) runs on regtest only.
 * The flag gates creation alone: with it off, escrows already created keep their whole lifecycle on regtest.
 */
export function assertGen2Network(): void {
  if (config.multisig?.network !== 'regtest') {
    throw new EscrowError(`Gen-2 Taproot escrows are regtest-only; this node runs on ${config.multisig?.network}.`, 'DISABLED')
  }
}

export function assertGen2CreationOpen(): void {
  if (config.features?.gen2TaprootEscrow !== true) {
    throw new EscrowError('Gen-2 Taproot escrow creation is turned off on this node (GEN2_TAPROOT_ESCROW).', 'DISABLED')
  }
  if (config.multisig?.network !== 'regtest') {
    throw new EscrowError(`Gen-2 Taproot escrow creation is regtest-only; this node runs on ${config.multisig?.network}.`, 'DISABLED')
  }
}

export type Gen2Network = 'mainnet' | 'testnet' | 'regtest'
/** The networks Gen-2 runs on. Starts with regtest only; another network is added here by a separate decision, never by config. */
export const GEN2_NETWORKS: readonly Gen2Network[] = ['regtest']

/** This node's network when Gen-2 runs on it; absent, unknown or not listed is refused, with no fallback. */
export function gen2Network(): Gen2Network {
  const n = config.multisig?.network as Gen2Network | undefined
  if (!n || !GEN2_NETWORKS.includes(n)) throw new EscrowError(`Gen-2 Taproot escrows do not run on ${n ?? 'an unset network'} on this node.`, 'DISABLED')
  return n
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
  return { digest: gen2OperatorSetDigest(operatorIds, operatorPublicKeys), operatorIds, operatorPublicKeys }
}

/** Records a set by its digest (append-only, content-addressed: recording it again writes nothing). */
export async function recordGen2OperatorSet(set: Gen2OperatorSet): Promise<void> {
  await prisma.gen2OperatorSet.createMany({ data: [set], skipDuplicates: true })
}

/** The operators fixed by the policy version of an escrow's signed commitment pair; never the current configuration. */
export async function gen2OperatorsOfPair(commitmentPairId: string | null): Promise<string[]> {
  const pair = commitmentPairId ? await prisma.commitmentPair.findUnique({ where: { id: commitmentPairId }, select: { rail: true, policy: true } }) : null
  if (!pair || pair.rail !== GEN2_RAIL) throw new EscrowError('This escrow has no Gen-2 commitment pair.')
  const version = (pair.policy as { policyVersion?: unknown } | null)?.policyVersion
  const digest = typeof version === 'string' && version.startsWith(GEN2_POLICY_VERSION_PREFIX) ? version.slice(GEN2_POLICY_VERSION_PREFIX.length) : null
  const set = digest ? await prisma.gen2OperatorSet.findUnique({ where: { digest } }) : null
  if (!set || gen2OperatorSetDigest(set.operatorIds, set.operatorPublicKeys) !== set.digest) {
    throw new EscrowError('The operator set of this escrow\'s commitment pair is not recorded.')
  }
  return set.operatorIds
}

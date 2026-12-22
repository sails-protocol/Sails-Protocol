/**
 * Offer capacity L5: the deposit absence fact of a cancelled Gen-2 escrow. One explorer read of the deposit address's whole
 * transaction history (the address endpoint, not the UTXO one: a deposit already spent must still count), recorded ONLY when
 * the read is conclusive, and only through the database function gen2_record_deposit_absence, which checks the escrow, the
 * address, the counts and the height again and stamps the time from its own clock.
 *
 * Before any read, the policy's network must be the network this node runs Gen-2 on, and the explorer must serve that chain
 * (assertGen2Chain: on the signet rehearsal, its genesis): a 0/0 answer from another chain with the same address format proves
 * nothing. An unavailable or inconclusive read records nothing and throws: the reservation then stays (fail closed). Never built on
 * addressIsPaid or fetchAddressUtxos: the first turns an explorer failure into "not paid", the second misses spent outputs.
 */
import { prisma } from '../../common/database'
import { config } from '../../config'
import { boundedFetch } from './bounded-rpc'
import { fetchChainTipHeight } from './multisig.provider'
import { gen2Network } from './gen2-gate'
import { assertGen2Chain } from './gen2-escrow.service'

const EXPLORER_READ_RETRY = { attempts: 3, backoffMs: 250 }

export interface AddressActivity {
  chainTxCount: number
  mempoolTxCount: number
}

const count = (v: unknown): number | null => (typeof v === 'number' && Number.isSafeInteger(v) && v >= 0 ? v : null)

/** The confirmed and mempool transaction counts of one address; throws on any failure, a malformed body or another address. */
export async function fetchAddressActivity(address: string): Promise<AddressActivity> {
  const res = await boundedFetch(`${config.multisig.explorerApiUrl}/address/${encodeURIComponent(address)}`, {}, {
    timeoutMs: config.multisig.explorerRequestTimeoutMs,
    retry: EXPLORER_READ_RETRY,
  })
  if (!res.ok) throw new Error(`deposit absence: explorer returned ${res.status} for the deposit address`)
  const body = (await res.json()) as { address?: unknown; chain_stats?: { tx_count?: unknown }; mempool_stats?: { tx_count?: unknown } } | null
  if (!body || body.address !== address) throw new Error('deposit absence: the explorer answered for another address')
  const chainTxCount = count(body.chain_stats?.tx_count)
  const mempoolTxCount = count(body.mempool_stats?.tx_count)
  if (chainTxCount === null || mempoolTxCount === null) throw new Error('deposit absence: malformed transaction counts')
  return { chainTxCount, mempoolTxCount }
}

/** The deposit address of a Gen-2 escrow and the network its policy was made for, v1 policy first, then v2 (the order of
 * loadPolicyEscrow); null when none exists. */
export async function gen2DepositPolicyOf(escrowId: string): Promise<{ address: string; network: string } | null> {
  const v1 = await prisma.gen2EscrowPolicy.findUnique({ where: { escrowId }, select: { address: true, network: true } })
  if (v1) return v1
  return prisma.gen2EscrowPublicPolicy.findUnique({ where: { escrowId }, select: { address: true, network: true } })
}

export type AbsenceCheck =
  | { kind: 'NO_ADDRESS' }
  | { kind: 'RECORDED'; id: string; chainTxCount: number; mempoolTxCount: number }

/**
 * Reads and records the deposit absence fact of a Gen-2 escrow. NO_ADDRESS needs no fact (no address ever existed). Throws when
 * the explorer read is inconclusive or the database refuses the fact (e.g. a tip height behind what the node already recorded).
 */
export async function recordGen2DepositAbsence(escrowId: string): Promise<AbsenceCheck> {
  const policy = await gen2DepositPolicyOf(escrowId)
  if (policy === null) return { kind: 'NO_ADDRESS' }
  const node = gen2Network() // throws when this node does not run Gen-2 on a listed network
  if (policy.network !== node) throw new Error(`deposit absence: the escrow's policy is for ${policy.network}, this node runs Gen-2 on ${node}`)
  await assertGen2Chain()
  const { address } = policy
  const activity = await fetchAddressActivity(address)
  const tipHeight = await fetchChainTipHeight()
  const rows = await prisma.$queryRaw<Array<{ id: string }>>`
    SELECT gen2_record_deposit_absence(${escrowId}, ${address}, ${activity.chainTxCount}::int, ${activity.mempoolTxCount}::int, ${tipHeight}::int, ${'explorer:address'}) AS id`
  return { kind: 'RECORDED', id: rows[0].id, ...activity }
}

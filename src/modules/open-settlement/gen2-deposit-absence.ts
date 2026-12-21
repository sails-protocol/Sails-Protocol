/**
 * Offer capacity L5: the deposit absence fact of a cancelled Gen-2 escrow. One explorer read of the deposit address's whole
 * transaction history (the address endpoint, not the UTXO one: a deposit already spent must still count), recorded ONLY when
 * the read is conclusive, and only through the database function gen2_record_deposit_absence, which checks the escrow, the
 * address, the counts and the height again and stamps the time from its own clock.
 *
 * An unavailable or inconclusive read records nothing and throws: the reservation then stays (fail closed). Never built on
 * addressIsPaid or fetchAddressUtxos: the first turns an explorer failure into "not paid", the second misses spent outputs.
 */
import { prisma } from '../../common/database'
import { config } from '../../config'
import { boundedFetch } from './bounded-rpc'
import { fetchChainTipHeight } from './multisig.provider'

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

/** The deposit address of a Gen-2 escrow, v1 policy first, then v2 (the order of loadPolicyEscrow); null when none exists. */
export async function gen2DepositAddressOf(escrowId: string): Promise<string | null> {
  const v1 = await prisma.gen2EscrowPolicy.findUnique({ where: { escrowId }, select: { address: true } })
  if (v1) return v1.address
  const v2 = await prisma.gen2EscrowPublicPolicy.findUnique({ where: { escrowId }, select: { address: true } })
  return v2?.address ?? null
}

export type AbsenceCheck =
  | { kind: 'NO_ADDRESS' }
  | { kind: 'RECORDED'; id: string; chainTxCount: number; mempoolTxCount: number }

/**
 * Reads and records the deposit absence fact of a Gen-2 escrow. NO_ADDRESS needs no fact (no address ever existed). Throws when
 * the explorer read is inconclusive or the database refuses the fact (e.g. a tip height behind what the node already recorded).
 */
export async function recordGen2DepositAbsence(escrowId: string): Promise<AbsenceCheck> {
  const address = await gen2DepositAddressOf(escrowId)
  if (address === null) return { kind: 'NO_ADDRESS' }
  const activity = await fetchAddressActivity(address)
  const tipHeight = await fetchChainTipHeight()
  const rows = await prisma.$queryRaw<Array<{ id: string }>>`
    SELECT gen2_record_deposit_absence(${escrowId}, ${address}, ${activity.chainTxCount}::int, ${activity.mempoolTxCount}::int, ${tipHeight}::int, ${'explorer:address'}) AS id`
  return { kind: 'RECORDED', id: rows[0].id, ...activity }
}

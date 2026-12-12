/**
 * Storage and checks of party-signed payout destinations (payout-destination.ts) for MULTISIG escrows with
 * payoutRecordsRequired. A record is submitted with the party's key (submitParticipantKey), in the same transaction;
 * the deposit address is committed only when the current buyer and seller keys each have their record; after that the
 * key set, and so the records that count, never change. Escrows without the flag keep today's flow.
 */
import type { Prisma } from '@prisma/client'
import { AppError, EscrowError } from '../../common/errors'
import { config } from '../../config'
import {
  destinationFitsNetwork, verifyPayoutDestinationSignature,
  type PayoutDestinationFields, type PayoutNetwork, type PayoutRole, type SignedPayoutDestination,
} from './payout-destination'

export interface SubmittedPayoutDestination { destination: string; network: PayoutNetwork; signature: string }

type Db = Pick<Prisma.TransactionClient, 'escrowPayoutDestination' | 'commitmentPair'>
type EscrowFlags = { id: string; type: string; payoutRecordsRequired?: boolean | null; commitmentPairId?: string | null }

/** Test-only opt-out for suites that exercise the legacy flow; never in production. */
export const payoutRecordsOptional = (): boolean => !config.isProduction && config.features?.payoutRecordsOptional === true

export const payoutRecordsApply = (escrow: EscrowFlags): boolean => escrow.type === 'MULTISIG' && escrow.payoutRecordsRequired === true

const roleOf = (role: 'buyer' | 'seller'): PayoutRole => (role === 'buyer' ? 'BUYER' : 'SELLER')
const err = (status: number, code: string, message: string) => new AppError(message, status, code)

async function commitmentDigestOf(db: Db, escrow: EscrowFlags): Promise<string> {
  const pair = escrow.commitmentPairId
    ? await db.commitmentPair.findUnique({ where: { id: escrow.commitmentPairId }, select: { commitmentDigest: true } })
    : null
  if (!pair) throw new EscrowError(`Escrow ${escrow.id} has no commitment pair: a payout destination cannot be bound to it`)
  return pair.commitmentDigest
}

/**
 * Checks the record against this escrow, the submitting party's role and key, and the configured network, then stores
 * it once. An identical resubmission writes nothing; another record under the same key and role is refused.
 */
export async function recordPayoutDestination(
  db: Db, escrow: EscrowFlags, role: 'buyer' | 'seller', pubkey: string, submitted: SubmittedPayoutDestination | undefined,
): Promise<void> {
  if (!submitted) throw err(400, 'PAYOUT_DESTINATION_REQUIRED', `Escrow ${escrow.id} requires the ${role}'s signed payout destination with the key`)
  if (submitted.network !== config.multisig.network) {
    throw err(400, 'PAYOUT_NETWORK_MISMATCH', `payout destination network ${submitted.network} is not this deployment's network (${config.multisig.network})`)
  }
  if (!destinationFitsNetwork(submitted.destination, submitted.network)) {
    throw err(400, 'PAYOUT_DESTINATION_INVALID', `payout destination ${submitted.destination} is not a ${submitted.network} Bitcoin address`)
  }
  const signerPubkey = pubkey.toLowerCase()
  const fields: PayoutDestinationFields = {
    commitmentDigest: await commitmentDigestOf(db, escrow), escrowId: escrow.id, role: roleOf(role),
    destination: submitted.destination, network: submitted.network,
  }
  if (!verifyPayoutDestinationSignature(fields, submitted.signature, signerPubkey)) {
    throw err(400, 'PAYOUT_DESTINATION_INVALID', `the payout destination signature does not verify for the ${role}'s key on escrow ${escrow.id}`)
  }
  const existing = await db.escrowPayoutDestination.findUnique({
    where: { escrowId_role_signerPubkey: { escrowId: escrow.id, role: fields.role, signerPubkey } },
  })
  if (existing) {
    if (existing.destination === fields.destination && existing.network === fields.network && existing.signature === submitted.signature) return
    throw err(409, 'PAYOUT_DESTINATION_ALREADY_RECORDED', `the ${role} of escrow ${escrow.id} already recorded a payout destination for this key; it cannot change`)
  }
  await db.escrowPayoutDestination.create({ data: { ...fields, signerPubkey, signature: submitted.signature } })
}

/** The records of the given buyer and seller keys; refuses unless both exist and neither pays `depositAddress`. */
export async function payoutRecordsFor(
  db: Db, escrowId: string, keys: { buyer: string; seller: string }, depositAddress?: string,
): Promise<SignedPayoutDestination[]> {
  const rows = await db.escrowPayoutDestination.findMany({
    where: { escrowId, OR: [{ role: 'BUYER', signerPubkey: keys.buyer.toLowerCase() }, { role: 'SELLER', signerPubkey: keys.seller.toLowerCase() }] },
  })
  const pick = (role: PayoutRole) => rows.find((r) => r.role === role)
  const buyer = pick('BUYER')
  const seller = pick('SELLER')
  if (!buyer || !seller) throw err(409, 'PAYOUT_DESTINATION_REQUIRED', `Escrow ${escrowId} is waiting for both parties' signed payout destinations`)
  if (depositAddress && (buyer.destination === depositAddress || seller.destination === depositAddress)) {
    throw err(400, 'PAYOUT_DESTINATION_INVALID', `a payout destination of escrow ${escrowId} is its own deposit address`)
  }
  return [buyer, seller].map((r) => ({
    commitmentDigest: r.commitmentDigest, escrowId: r.escrowId, role: r.role as PayoutRole, destination: r.destination,
    network: r.network as PayoutNetwork, signerPubkey: r.signerPubkey, signature: r.signature,
  }))
}

type KeyDb = Db & Pick<Prisma.TransactionClient, 'escrowParticipantKey'>

/**
 * Where a cooperative release, refund or split pays `role` on an escrow with signed records: that party's record for its
 * current key, re-verified against the escrow's commitment and this deployment's network. Never the registered
 * PayoutAddress. A missing or invalid record, or a caller destination that differs from it, is refused.
 */
export async function signedPayoutDestination(db: KeyDb, escrow: EscrowFlags, role: 'buyer' | 'seller', requested?: string): Promise<string> {
  const keys = await db.escrowParticipantKey.findMany({ where: { escrowId: escrow.id, role: { in: ['buyer', 'seller'] } } })
  const buyer = keys.find((k) => k.role === 'buyer'), seller = keys.find((k) => k.role === 'seller')
  if (!buyer || !seller) throw err(409, 'PAYOUT_DESTINATION_REQUIRED', `Escrow ${escrow.id} has no complete key set: no signed payout destination to pay`)
  const record = (await payoutRecordsFor(db, escrow.id, { buyer: buyer.pubkey, seller: seller.pubkey })).find((r) => r.role === roleOf(role))!
  const fields: PayoutDestinationFields = {
    commitmentDigest: await commitmentDigestOf(db, escrow), escrowId: escrow.id, role: record.role, destination: record.destination, network: record.network,
  }
  if (record.network !== config.multisig.network || !verifyPayoutDestinationSignature(fields, record.signature, record.signerPubkey)) {
    throw err(409, 'PAYOUT_DESTINATION_INVALID', `the ${role}'s signed payout destination of escrow ${escrow.id} does not verify`)
  }
  if (requested !== undefined && requested !== record.destination) {
    throw err(409, 'PAYOUT_DESTINATION_MISMATCH', `escrow ${escrow.id} pays the ${role}'s signed destination; another destination is refused`)
  }
  return record.destination
}

import { MULTISIG_CAPABILITY_PROFILE_V1, decodeBitcoinAddressNetwork, signPayoutDestination, verifyPayoutDestination, type Escrow, type PayoutDestinationFields, type SailsClient } from '@satsails/p2p-trading-sdk'
import { releaseProfile } from './releaseProfile'
import type { SigningViewer } from './signingDestination'

type KeyValueStore = Pick<Storage, 'getItem' | 'setItem' | 'removeItem'>
const storageKey = (escrowId: string, role: 'buyer' | 'seller') => `sails-signed-payout:${escrowId}:${role}`
/** Where useEscrowKey keeps this device's escrow keypair. */
export const ESCROW_KEY_STORAGE_KEY = 'sails_ui_escrow_keypair'

/**
 * CTO 2026-12-07: where this device does not remember what was signed, the node's copy of the record counts only if its
 * signature, over this escrow, role, network and destination, verifies under the escrow key this device holds.
 */
function verifiedNodeRecord(
  escrow: Pick<Escrow, 'id' | 'participantKeys' | 'payoutDestinations' | 'commitmentPair'>,
  role: 'buyer' | 'seller',
  storage: KeyValueStore,
): string | null {
  let own: string
  try {
    own = String(JSON.parse(storage.getItem(ESCROW_KEY_STORAGE_KEY) ?? 'null')?.publicKeyHex ?? '').toLowerCase()
  } catch {
    return null
  }
  const party = role === 'buyer' ? 'BUYER' : 'SELLER'
  const commitmentDigest = escrow.commitmentPair?.commitmentDigest
  if (!own || !commitmentDigest || !escrow.participantKeys?.some((k) => k.role.toLowerCase() === role && k.publicKeyHex.toLowerCase() === own)) return null
  // `signature` is returned by nodes that send the whole record; without it there is nothing to verify.
  const record: (NonNullable<Escrow['payoutDestinations']>[number] & { signature?: string }) | undefined =
    escrow.payoutDestinations?.find((d) => d.role === party && d.signerPubkey === own)
  return record && recordVerifies(escrow, record, own) ? record.destination : null
}

/** The record's own signature, over this escrow, its commitment, the role, the destination and the build's network. */
function recordVerifies(
  escrow: Pick<Escrow, 'id' | 'commitmentPair'>,
  record: NonNullable<Escrow['payoutDestinations']>[number] & { signature?: string },
  signer: string,
): boolean {
  const commitmentDigest = escrow.commitmentPair?.commitmentDigest
  if (!commitmentDigest || !record.signature || record.network !== releaseProfile.network) return false
  const fields: PayoutDestinationFields = { commitmentDigest, escrowId: escrow.id, role: record.role as PayoutDestinationFields['role'], destination: record.destination, network: record.network }
  return verifyPayoutDestination(fields, record.signature, signer)
}

/**
 * Who is about to sign, for assertOwnDestination. On an escrow with signed payout records the comparison is with the
 * address this person signed on this device; none stored means the round is refused. Elsewhere, the node registration.
 */
export function signingViewer(
  escrow: Pick<Escrow, 'id' | 'type' | 'payoutRecordsRequired' | 'participantKeys' | 'payoutDestinations' | 'commitmentPair'>,
  role: 'buyer' | 'seller' | 'other',
  registered: string | null | undefined,
  storage: KeyValueStore = localStorage,
): SigningViewer {
  // A destination signed on this device stays binding even if the node stops saying the escrow requires records.
  if (escrow.type !== 'MULTISIG' || role === 'other' || (!escrow.payoutRecordsRequired && !storage.getItem(storageKey(escrow.id, role)))) return { role, ownPayoutAddress: registered }
  const recordedFor = (party: 'buyer' | 'seller') => {
    const key = escrow.participantKeys?.find((k) => k.role.toLowerCase() === party)?.publicKeyHex.toLowerCase()
    const record: (NonNullable<Escrow['payoutDestinations']>[number] & { signature?: string }) | undefined =
      escrow.payoutDestinations?.find((d) => d.role === party.toUpperCase() && d.signerPubkey === key)
    // No signature, or one that does not verify, is the same as no record: the round is refused.
    return record && recordVerifies(escrow, record, key!) ? record.destination : undefined
  }
  return {
    role, ownPayoutAddress: storage.getItem(storageKey(escrow.id, role)) ?? verifiedNodeRecord(escrow, role, storage), signedOnDevice: true,
    recorded: { buyer: recordedFor('buyer'), seller: recordedFor('seller') },
  }
}

/**
 * A MULTISIG escrow that requires signed payout destinations gets no deposit address until both parties record theirs.
 * Says whose record is missing for this viewer, or null when the rule does not apply or is already met.
 */
export function payoutRecordPending(
  escrow: Pick<Escrow, 'type' | 'payoutRecordsRequired' | 'payoutDestinations' | 'multisigAddr'> | null | undefined,
  role: 'buyer' | 'seller' | 'other',
): 'mine' | 'counterparty' | null {
  if (!escrow || role === 'other' || escrow.type !== 'MULTISIG' || !escrow.payoutRecordsRequired || escrow.multisigAddr) return null
  const recorded = new Set((escrow.payoutDestinations ?? []).map((d) => d.role))
  if (!recorded.has(role === 'buyer' ? 'BUYER' : 'SELLER')) return 'mine'
  return recorded.has(role === 'buyer' ? 'SELLER' : 'BUYER') ? null : 'counterparty'
}

/**
 * CTO 2026-12-07 (B): the destination is signed, and the capability profile declared, only by a build that can also
 * sign the release, and only on regtest. The release build is on HOLD and can do neither.
 */
export const canRecordPayout = (): boolean => !releaseProfile.signingHold && releaseProfile.network === 'regtest'

/** The network comes from a full decode of the address, never from its prefix. */
export const payoutAddressFits = (address: string): boolean => decodeBitcoinAddressNetwork(address) === 'regtest'

/** The record to sign for the address the participant typed and confirmed. Throws before any key is touched. */
export function payoutRecordFields(
  escrow: Pick<Escrow, 'id' | 'commitmentPair'>,
  role: 'buyer' | 'seller',
  destination: string,
): PayoutDestinationFields {
  if (!canRecordPayout()) throw new Error('This build does not record payout destinations')
  if (!payoutAddressFits(destination)) throw new Error('The payout destination is not a regtest address')
  const commitmentDigest = escrow.commitmentPair?.commitmentDigest
  if (!commitmentDigest) throw new Error(`Escrow ${escrow.id} has no commitment to bind the destination to`)
  return { commitmentDigest, escrowId: escrow.id, role: role === 'buyer' ? 'BUYER' : 'SELLER', destination, network: 'regtest' }
}

/**
 * Signs the record with the escrow private key and sends it with the public key and the capability profile. The key is
 * loaded only after every check passed; the private key never leaves this function's caller.
 */
export async function submitPayoutRecord(input: {
  escrow: Pick<Escrow, 'id' | 'commitmentPair'>
  role: 'buyer' | 'seller'
  destination: string
  loadKey: () => Promise<{ privateKey: Uint8Array; publicKeyHex: string }>
  submitKey: SailsClient['settlement']['submitKey']
  storage?: KeyValueStore
}) {
  const fields = payoutRecordFields(input.escrow, input.role, input.destination)
  const { privateKey, publicKeyHex } = await input.loadKey()
  const signature = signPayoutDestination(fields, privateKey)
  // Remembered before sending, so a lost answer keeps it. A definite refusal means the node did not store this one:
  // whatever was remembered before comes back.
  const storage = input.storage ?? localStorage
  const key = storageKey(input.escrow.id, input.role)
  const previous = storage.getItem(key)
  storage.setItem(key, fields.destination)
  try {
    return await input.submitKey(input.escrow.id, publicKeyHex, MULTISIG_CAPABILITY_PROFILE_V1, { destination: fields.destination, network: fields.network, signature })
  } catch (err) {
    const status = (err as { statusCode?: number }).statusCode
    if (status && status >= 400 && status < 500) {
      if (previous === null) storage.removeItem(key)
      else storage.setItem(key, previous)
    }
    throw err
  }
}

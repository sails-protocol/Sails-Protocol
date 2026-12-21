// Publication and reading of the owner-signed OfferEnvelope of an Offer (`logicalOfferId` = the Offer id).
// Authority is the owner's signature; the session must also own the Offer and hold the same key. The server never takes
// an owner key chosen by the client on a read.
import type { Prisma } from '@prisma/client'
import { prisma } from '../../common/database'
import { AppError, ForbiddenError, NotFoundError, ValidationError } from '../../common/errors'
import { offerEnvelopeRepository, OfferEnvelopeIntegrityError } from './offer-envelope-repository'
import { hashOfferEnvelope, verifyOfferEnvelope, type SignedOfferEnvelope } from './offer-envelope'
import { assertOfferAmounts, assertOfferRange } from './offer-amounts'

// Stored facts are permanent (append-only table), so both caps bound storage for good.
export const MAX_ENVELOPES_PER_OFFER = 32
export const MAX_ENVELOPES_PER_OWNER = 1000
export const MAX_ENVELOPE_LIFETIME_MS = 30 * 24 * 60 * 60 * 1000

async function offerOwnerKey(offerId: string): Promise<{ userId: string; publicKey: string; asset: string } | null> {
  const offer = await prisma.offer.findUnique({ where: { id: offerId }, select: { userId: true, asset: true, user: { select: { publicKey: true } } } })
  return offer ? { userId: offer.userId, publicKey: offer.user.publicKey, asset: String(offer.asset) } : null
}

export async function publishOfferEnvelope(participantId: string, offerId: string, envelope: SignedOfferEnvelope) {
  const owner = await offerOwnerKey(offerId)
  // Someone else's Offer reads like a missing one.
  if (!owner || owner.userId !== participantId) throw new NotFoundError('Offer', offerId)
  if (envelope.logicalOfferId !== offerId) throw new ValidationError('envelope refused: logicalOfferId must be the Offer id')
  if (envelope.ownerPublicKey !== owner.publicKey) throw new ForbiddenError('the envelope is not signed for the session key')
  const verdict = verifyOfferEnvelope(envelope)
  if (!verdict.valid) throw new ValidationError(`envelope refused: ${verdict.reason}`)
  // Each revision carries its own amounts: the same check as every Offer writer, on the Offer's own asset. A cancellation
  // funds nothing, so it keeps only the range check: it must not depend on the current fee estimate.
  if (envelope.status === 'CANCELLED') assertOfferRange(envelope.minAmount, envelope.maxAmount)
  else await assertOfferAmounts(owner.asset, envelope.minAmount, envelope.maxAmount)
  const lifetime = Date.parse(envelope.expiresAt) - Date.now()
  if (!(lifetime > 0 && lifetime <= MAX_ENVELOPE_LIFETIME_MS)) {
    throw new ValidationError('envelope refused: expiresAt must be in the future and at most 30 days away')
  }
  const contentDigest = hashOfferEnvelope(envelope).toString('hex')

  return prisma.$transaction(async (tx: Prisma.TransactionClient) => {
    // One publisher at a time per owner: count and insert cannot interleave, so the caps hold under concurrency.
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${`offer-envelope:${owner.publicKey}`})::bigint)`
    const identity = { ownerPublicKey: owner.publicKey, logicalOfferId: offerId }
    const known = await tx.offerEnvelope.findFirst({ where: { ...identity, revision: envelope.revision, contentDigest } })
    if (known) return { id: known.id, contentDigest }
    if (await tx.offerEnvelope.count({ where: identity }) >= MAX_ENVELOPES_PER_OFFER) {
      throw new AppError('this Offer reached its envelope revision limit', 409, 'ENVELOPE_LIMIT')
    }
    if (await tx.offerEnvelope.count({ where: { ownerPublicKey: owner.publicKey } }) >= MAX_ENVELOPES_PER_OWNER) {
      throw new AppError('this owner reached the envelope limit', 409, 'ENVELOPE_LIMIT')
    }
    const result = await offerEnvelopeRepository.ingest(envelope, tx)
    if (!result.accepted) throw new ValidationError(`envelope refused: ${result.reason}`)
    return { id: result.id, contentDigest, ...(result.equivocationDetected ? { equivocationDetected: true as const } : {}) }
  })
}

// The current state of an Offer's envelope. The highest revision wins (ADR-001 §5): a later ACTIVE revision signed by
// the owner replaces an earlier CANCELLED one. `envelopeId` is what a trade sends as `acceptedEnvelopeId`.
export async function latestOfferEnvelope(offerId: string) {
  const owner = await offerOwnerKey(offerId)
  if (!owner) throw new NotFoundError('OfferEnvelope', offerId)
  let latest
  try {
    latest = await offerEnvelopeRepository.getLatest(owner.publicKey, offerId)
  } catch (err) {
    // The internal error names stored rows; the caller only learns that the state cannot be established.
    if (err instanceof OfferEnvelopeIntegrityError) throw new AppError('the envelope state of this Offer cannot be established', 409, 'ENVELOPE_UNAVAILABLE')
    throw err
  }
  if (latest.status === 'NOT_FOUND') throw new NotFoundError('OfferEnvelope', offerId)
  if (latest.status === 'EQUIVOCATED') return { status: latest.status, revision: latest.revision }
  return {
    status: latest.status,
    envelopeId: latest.row.id,
    contentDigest: latest.row.contentDigest,
    envelope: offerEnvelopeRepository.reconstructSignedEnvelope(latest.row),
  }
}

/**
 * Gen-2 Taproot escrow routes (regtest candidate). Every route needs a session; who may act for a role is decided by
 * gen2-escrow.service.ts from the trade and the escrow's signed commitment pair, never from the request.
 */
import type { FastifyInstance } from 'fastify'
import { z } from 'zod'
import { requireAuth } from '../../common/middleware/auth'
import type { AuthenticatedRequest } from '../../common/middleware/auth'
import { createSharedRateLimit } from '../../common/middleware/redis-rate-limit'
import { docsOnlySchema } from '../../common/openapi'
import { config } from '../../config'
import { ValidationError } from '../../common/errors'
import { gen2ProofSignature } from './gen2-proof-input'
import {
  registerGen2AccountKey, issueGen2LeafKeyChallenge, submitGen2LeafKey, issueGen2PossessionChallenge, submitGen2Possession, confirmGen2Descriptor, gen2DepositOffer,
  gen2DestinationRequestFor, submitGen2Destination, issueGen2LeafKeyRound, submitGen2LeafKeyRound,
} from './gen2-escrow.service'
import { gen2SpendRequestFor, submitGen2SpendSignature } from './gen2-spend.service'
import { gen2MinimumAmount } from './gen2-floor'
import { assertGen2CreationOpen } from './gen2-gate'
import { gen2DepositRecordRequestFor, gen2DepositTxFor, gen2PolicyConfirmationRequestFor, gen2PublicPolicyFor, gen2StepsFor, recordGen2RecoveryFile } from './gen2-steps.service'

// A challenge costs a Redis entry: issuance is limited like the identity challenges.
const challengeRateLimit = createSharedRateLimit({ max: config.rateLimit.authMax, windowMs: config.rateLimit.authWindowMs, keyPrefix: 'gen2-challenge' })
// The public minimum needs no session: limited per client, and served from the node's one cached fee reading.
const minimumRateLimit = createSharedRateLimit({ max: 60, windowMs: 60_000, keyPrefix: 'gen2-minimum' })

const params = z.object({ id: z.string().uuid() })
const role = z.enum(['BUYER', 'SELLER', 'ARBITER_1', 'ARBITER_2', 'ARBITER_3'])
const partyRole = z.enum(['BUYER', 'SELLER'])
const keySchema = z.object({ role, accountXpub: z.string().min(100).max(120) }).strict()
const challengeSchema = z.object({ role }).strict()
const xonly = z.string().regex(/^[0-9a-f]{64}$/)
const slot = z.union([z.literal(0), z.literal(2)])
const leafKeyChallengeSchema = z.object({ role, slot, key: xonly }).strict()
const hex32 = z.string().regex(/^[0-9a-f]{64}$/)
const leafKeyRoundAnswerSchema = z.object({ role, challenges: z.tuple([hex32, hex32]), keys: z.tuple([xonly, xonly]), signatures: z.tuple([z.string().regex(/^[0-9a-f]{128}$/), z.string().regex(/^[0-9a-f]{128}$/)]) }).strict()
const leafKeySchema = z.object({ role, slot, key: xonly, challenge: z.string().regex(/^[0-9a-f]{64}$/), signature: z.string().regex(/^[0-9a-f]{128}$/) }).strict()
// A proof arrives as its bare signature or as the signer's signed proof PSBT (exactly one); both are verified the same way.
const proofPsbt = z.string().min(40).max(20000)
const possessionSchema = z.object({ role, challenge: z.string().regex(/^[0-9a-f]{64}$/), signature: z.string().regex(/^[0-9a-f]{128}$/).optional(), psbt: proofPsbt.optional() }).strict()
const checksum8 = z.string().regex(/^[0-9a-z]{8}$/)
// Exactly one: the account-key descriptor's checksum, or the public descriptor's (a party holding no account key).
const confirmSchema = z.object({ role: partyRole, descriptorChecksum: checksum8.optional(), publicDescriptorChecksum: checksum8.optional() }).strict()
const depositSchema = z.object({ clientAddress: z.string().min(14).max(100) }).strict()
// The signer's answer to the deposit record request (the outpoint it recorded); the recovery file stays with the person.
const recoveryFileSchema = z.object({ role: partyRole, txid: hex32, vout: z.number().int().min(0) }).strict()
const destinationRequestSchema = z.object({ role: partyRole, address: z.string().min(14).max(100) }).strict()
const spendKind = z.enum(['RELEASE', 'REFUND']).optional()
const spendRequestSchema = z.object({ kind: spendKind, cooperative: z.boolean().optional() }).strict()
const spendSignatureSchema = z.object({ kind: spendKind, cooperative: z.boolean().optional(), psbt: z.string().min(40).max(20000) }).strict()
const destinationSchema = z.object({ role: partyRole, address: z.string().min(14).max(100), signature: z.string().regex(/^[0-9a-f]{128}$/).optional(), psbt: proofPsbt.optional() }).strict()
const proofSignature = (b: { signature?: string; psbt?: string }) => {
  if ((b.signature === undefined) === (b.psbt === undefined)) throw new ValidationError('Send exactly one of signature or psbt.')
  return b.signature ?? gen2ProofSignature(b.psbt!)
}

const participant = (request: unknown) => (request as AuthenticatedRequest).participantId
const tags = ['open-settlement']

export async function gen2EscrowRoutes(app: FastifyInstance): Promise<void> {
  // The smallest BTC amount the node accepts on this rail now (state 'ok'), or why none can be computed. No session;
  // refused while the rail is closed for new escrows, where no floor applies.
  app.get('/v1/settlement/gen2/minimum-amount', { preHandler: minimumRateLimit, ...docsOnlySchema({ tags }) }, async (_request, reply) => {
    assertGen2CreationOpen()
    return reply.code(200).send({ success: true, data: await gen2MinimumAmount() })
  })

  // Read-only: the caller's own steps and what it is asked to do next, to resume the same escrow after an interruption.
  app.get('/v1/settlement/gen2/escrows/:id/steps', { preHandler: requireAuth, ...docsOnlySchema({ tags, params }) }, async (request, reply) => {
    const { id } = params.parse(request.params)
    return reply.code(200).send({ success: true, data: await gen2StepsFor(id, participant(request)) })
  })

  // Read-only: the escrow's public policy (no account key of anyone), for the participant's signer and recovery file.
  app.get('/v1/settlement/gen2/escrows/:id/policy', { preHandler: requireAuth, ...docsOnlySchema({ tags, params }) }, async (request, reply) => {
    const { id } = params.parse(request.params)
    return reply.code(200).send({ success: true, data: await gen2PublicPolicyFor(id, participant(request)) })
  })

  // Read-only: the recorded deposit's transaction, for a party's signer to check and record (not a confirmation proof).
  app.get('/v1/settlement/gen2/escrows/:id/deposit-tx', { preHandler: requireAuth, ...docsOnlySchema({ tags, params }) }, async (request, reply) => {
    const { id } = params.parse(request.params)
    return reply.code(200).send({ success: true, data: await gen2DepositTxFor(id, participant(request)) })
  })

  // Read-only set-up requests for a party's signer (no key, no return address; the Market adds its page).
  app.get('/v1/settlement/gen2/escrows/:id/policy-confirmation-request', { preHandler: requireAuth, ...docsOnlySchema({ tags, params }) }, async (request, reply) => {
    const { id } = params.parse(request.params)
    return reply.code(200).send({ success: true, data: await gen2PolicyConfirmationRequestFor(id, participant(request)) })
  })

  app.get('/v1/settlement/gen2/escrows/:id/deposit-record-request', { preHandler: requireAuth, ...docsOnlySchema({ tags, params }) }, async (request, reply) => {
    const { id } = params.parse(request.params)
    return reply.code(200).send({ success: true, data: await gen2DepositRecordRequestFor(id, participant(request)) })
  })

  app.post('/v1/settlement/gen2/escrows/:id/keys', { preHandler: requireAuth, ...docsOnlySchema({ tags, params, body: keySchema }) }, async (request, reply) => {
    const { id } = params.parse(request.params)
    const b = keySchema.parse(request.body)
    const r = await registerGen2AccountKey(id, b.role, participant(request), b.accountXpub)
    return reply.code(201).send({ success: true, data: { escrowId: r.escrowId, role: r.role, policyBuilt: r.policy !== null } })
  })

  // Policy version 2: a role's two leaf keys (slot 0 and 2), each with a registration proof, no account xpub.
  app.post('/v1/settlement/gen2/escrows/:id/leaf-key-challenge', { preHandler: [requireAuth, challengeRateLimit], ...docsOnlySchema({ tags, params, body: leafKeyChallengeSchema }) }, async (request, reply) => {
    const { id } = params.parse(request.params)
    const b = leafKeyChallengeSchema.parse(request.body)
    return reply.code(201).send({ success: true, data: await issueGen2LeafKeyChallenge(id, b.role, participant(request), b.slot, b.key) })
  })

  // A key registration round: the node names the role and its challenges; the role's signer answers with its own two
  // leaf keys and a proof for each (no key is ever sent to the signer).
  app.post('/v1/settlement/gen2/escrows/:id/leaf-key-round', { preHandler: [requireAuth, challengeRateLimit], ...docsOnlySchema({ tags, params, body: challengeSchema }) }, async (request, reply) => {
    const { id } = params.parse(request.params)
    const b = challengeSchema.parse(request.body)
    return reply.code(201).send({ success: true, data: await issueGen2LeafKeyRound(id, b.role, participant(request)) })
  })

  app.post('/v1/settlement/gen2/escrows/:id/leaf-key-round/answer', { preHandler: requireAuth, ...docsOnlySchema({ tags, params, body: leafKeyRoundAnswerSchema }) }, async (request, reply) => {
    const { id } = params.parse(request.params)
    const b = leafKeyRoundAnswerSchema.parse(request.body)
    return reply.code(201).send({ success: true, data: await submitGen2LeafKeyRound(id, b.role, participant(request), b.challenges, b.keys, b.signatures) })
  })

  app.post('/v1/settlement/gen2/escrows/:id/leaf-keys', { preHandler: requireAuth, ...docsOnlySchema({ tags, params, body: leafKeySchema }) }, async (request, reply) => {
    const { id } = params.parse(request.params)
    const b = leafKeySchema.parse(request.body)
    const r = await submitGen2LeafKey(id, b.role, participant(request), b.slot, b.key, b.challenge, b.signature)
    return reply.code(201).send({ success: true, data: { escrowId: r.escrowId, role: r.role, slot: r.slot, policyBuilt: r.policy !== null } })
  })

  app.post('/v1/settlement/gen2/escrows/:id/possession-challenge', { preHandler: [requireAuth, challengeRateLimit], ...docsOnlySchema({ tags, params, body: challengeSchema }) }, async (request, reply) => {
    const { id } = params.parse(request.params)
    const b = challengeSchema.parse(request.body)
    return reply.code(201).send({ success: true, data: await issueGen2PossessionChallenge(id, b.role, participant(request)) })
  })

  app.post('/v1/settlement/gen2/escrows/:id/possession', { preHandler: requireAuth, ...docsOnlySchema({ tags, params, body: possessionSchema }) }, async (request, reply) => {
    const { id } = params.parse(request.params)
    const b = possessionSchema.parse(request.body)
    return reply.code(201).send({ success: true, data: await submitGen2Possession(id, b.role, participant(request), b.challenge, proofSignature(b)) })
  })

  app.post('/v1/settlement/gen2/escrows/:id/descriptor-confirmation', { preHandler: requireAuth, ...docsOnlySchema({ tags, params, body: confirmSchema }) }, async (request, reply) => {
    const { id } = params.parse(request.params)
    const b = confirmSchema.parse(request.body)
    if ((b.descriptorChecksum === undefined) === (b.publicDescriptorChecksum === undefined)) throw new ValidationError('Send exactly one of descriptorChecksum or publicDescriptorChecksum.')
    return reply.code(201).send({ success: true, data: await confirmGen2Descriptor(id, b.role, participant(request), b.descriptorChecksum, b.publicDescriptorChecksum) })
  })

  app.post('/v1/settlement/gen2/escrows/:id/deposit-offer', { preHandler: requireAuth, ...docsOnlySchema({ tags, params, body: depositSchema }) }, async (request, reply) => {
    const { id } = params.parse(request.params)
    const b = depositSchema.parse(request.body)
    return reply.code(200).send({ success: true, data: await gen2DepositOffer(id, participant(request), b.clientAddress) })
  })
  app.post('/v1/settlement/gen2/escrows/:id/recovery-file', { preHandler: requireAuth, ...docsOnlySchema({ tags, params, body: recoveryFileSchema }) }, async (request, reply) => {
    const { id } = params.parse(request.params)
    const b = recoveryFileSchema.parse(request.body)
    const recorded = await recordGen2RecoveryFile(id, b.role, participant(request), { txid: b.txid, vout: b.vout })
    return reply.code(recorded.created ? 201 : 200).send({ success: true, data: recorded })
  })

  app.post('/v1/settlement/gen2/escrows/:id/destination-request', { preHandler: requireAuth, ...docsOnlySchema({ tags, params, body: destinationRequestSchema }) }, async (request, reply) => {
    const { id } = params.parse(request.params)
    const b = destinationRequestSchema.parse(request.body)
    return reply.code(200).send({ success: true, data: await gen2DestinationRequestFor(id, b.role, participant(request), b.address) })
  })
  app.post('/v1/settlement/gen2/escrows/:id/destination', { preHandler: requireAuth, ...docsOnlySchema({ tags, params, body: destinationSchema }) }, async (request, reply) => {
    const { id } = params.parse(request.params)
    const b = destinationSchema.parse(request.body)
    return reply.code(201).send({ success: true, data: await submitGen2Destination(id, b.role, participant(request), b.address, proofSignature(b)) })
  })
  app.post('/v1/settlement/gen2/escrows/:id/spend-request', { preHandler: requireAuth, ...docsOnlySchema({ tags, params, body: spendRequestSchema }) }, async (request, reply) => {
    const { id } = params.parse(request.params)
    const b = spendRequestSchema.parse(request.body)
    return reply.code(200).send({ success: true, data: await gen2SpendRequestFor(id, participant(request), b.kind, b.cooperative) })
  })
  app.post('/v1/settlement/gen2/escrows/:id/spend-signature', { preHandler: requireAuth, ...docsOnlySchema({ tags, params, body: spendSignatureSchema }) }, async (request, reply) => {
    const { id } = params.parse(request.params)
    const b = spendSignatureSchema.parse(request.body)
    return reply.code(201).send({ success: true, data: await submitGen2SpendSignature(id, participant(request), b.psbt, b.kind, b.cooperative) })
  })
}

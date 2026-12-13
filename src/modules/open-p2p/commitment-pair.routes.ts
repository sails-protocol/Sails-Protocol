/**
 * E25/E26 F4 routes of the commitment pair (docs/E25_COMMITMENT_PAIR_API.md). Every route but the public policy read
 * needs a session and is open only to the trade's buyer and seller; the role comes from the session's key.
 */
import type { FastifyInstance } from 'fastify'
import { z } from 'zod'
import { requireAuth } from '../../common/middleware/auth'
import type { AuthenticatedRequest } from '../../common/middleware/auth'
import { NotFoundError } from '../../common/errors'
import { docsOnlySchema } from '../../common/openapi'
import { hashArbitrationPolicy } from './arbitration-commitment'
import {
  ARBITRATION_POLICIES, commitmentTerms, listCommitmentPairs, proposeCommitmentPair, signCommitmentPair, withdrawCommitmentPair,
  type ProposeBody,
} from './commitment-terms'

const idParams = z.object({ id: z.string().min(1).max(200) })
const pairParams = z.object({ pairId: z.string().uuid() })
const railParams = z.object({ rail: z.string().min(1).max(64) })
// A rail other than the asset's default is used only when asked for by name.
const termsQuery = z.object({ rail: z.string().min(1).max(64).optional() }).strict()
const key = z.string().min(1).max(200)
const hex = z.string().min(1).max(256)
// The objects' exact keys and canonical forms are judged by the verification itself; here only their outer shape.
const signedObject = z.record(z.string(), z.unknown())
const proposeSchema = z.object({
  idempotencyKey: key,
  trade: z.object({ commitment: signedObject, declaredDigest: hex, takerSignature: hex }).strict(),
  arbitration: z.object({ commitment: signedObject, declaredDigest: hex, takerSignature: hex }).strict(),
}).strict()
const signSchema = z.object({ idempotencyKey: key, tradeSignature: hex, arbitrationSignature: hex }).strict()
const withdrawSchema = z.object({ idempotencyKey: key, proof: hex }).strict()

const participant = (request: unknown) => (request as AuthenticatedRequest).participantId

export async function commitmentPairRoutes(app: FastifyInstance): Promise<void> {
  app.get('/v1/openp2p/arbitration-policies/:rail', {
    ...docsOnlySchema({ tags: ['open-p2p'], params: railParams }),
  }, async (request, reply) => {
    const { rail } = railParams.parse(request.params)
    const policy = Object.prototype.hasOwnProperty.call(ARBITRATION_POLICIES, rail) ? ARBITRATION_POLICIES[rail] : undefined
    if (!policy) throw new NotFoundError('ArbitrationPolicy', rail)
    return reply.code(200).send({ success: true, data: { policy, digest: hashArbitrationPolicy(policy) } })
  })

  app.get('/v1/openp2p/trades/:id/commitment-terms', {
    preHandler: requireAuth,
    ...docsOnlySchema({ tags: ['open-p2p'], params: idParams, querystring: termsQuery }),
  }, async (request, reply) => {
    const { id } = idParams.parse(request.params)
    const { rail } = termsQuery.parse(request.query ?? {})
    return reply.code(200).send({ success: true, data: await commitmentTerms(id, participant(request), rail) })
  })

  app.post('/v1/openp2p/trades/:id/commitment-pairs', {
    preHandler: requireAuth,
    ...docsOnlySchema({ tags: ['open-p2p'], params: idParams, body: proposeSchema }),
  }, async (request, reply) => {
    const { id } = idParams.parse(request.params)
    const body = proposeSchema.parse(request.body) as unknown as ProposeBody
    return reply.code(201).send({ success: true, data: await proposeCommitmentPair(id, participant(request), body) })
  })

  app.get('/v1/openp2p/trades/:id/commitment-pairs', {
    preHandler: requireAuth,
    ...docsOnlySchema({ tags: ['open-p2p'], params: idParams }),
  }, async (request, reply) => {
    const { id } = idParams.parse(request.params)
    return reply.code(200).send({ success: true, data: await listCommitmentPairs(id, participant(request)) })
  })

  app.post('/v1/openp2p/commitment-pairs/:pairId/sign', {
    preHandler: requireAuth,
    ...docsOnlySchema({ tags: ['open-p2p'], params: pairParams, body: signSchema }),
  }, async (request, reply) => {
    const { pairId } = pairParams.parse(request.params)
    return reply.code(200).send({ success: true, data: await signCommitmentPair(pairId, participant(request), signSchema.parse(request.body)) })
  })

  app.post('/v1/openp2p/commitment-pairs/:pairId/withdraw', {
    preHandler: requireAuth,
    ...docsOnlySchema({ tags: ['open-p2p'], params: pairParams, body: withdrawSchema }),
  }, async (request, reply) => {
    const { pairId } = pairParams.parse(request.params)
    return reply.code(200).send({ success: true, data: await withdrawCommitmentPair(pairId, participant(request), withdrawSchema.parse(request.body)) })
  })
}

/**
 * Sails OpenLiquidity routes — API_REFERENCE.md section 3.
 *
 * Named liquidity.routes.ts (the module's own name), not
 * marketplace.routes.ts as an older app.ts comment called it — matches
 * the official module naming CONTRIBUTING.md section 1 requires.
 */
import type { FastifyInstance } from 'fastify'
import { z } from 'zod'
import { liquidityRouter } from './liquidity.service'
import { requireAuth } from '../../common/middleware/auth'
import type { AuthenticatedRequest } from '../../common/middleware/auth'
import type { AssetType, PaymentMethod } from '../../common/types'
import { docsOnlySchema } from '../../common/openapi'
import { positiveDecimalString } from '../../common/validation'
import { prisma } from '../../common/database'
import { ForbiddenError } from '../../common/errors'
import { declareOfferCapacity } from './offer-capacity.service'
import { publishOfferEnvelope, latestOfferEnvelope } from './offer-envelope.service'
import { createSharedRateLimit } from '../../common/middleware/redis-rate-limit'

// Missão 07.2 (cold-start audit) — `asset` here and in createOfferSchema
// below was `z.string().min(1)`, unlike every other route that takes an
// `asset` field (intent.routes.ts, agent.routes.ts, settlement.routes.ts
// all already use this exact enum) — an invalid value sailed through this
// route's own validation, then crashed inside Prisma with a raw stack
// trace (internal file paths, source lines, the caller's own field
// values) leaking straight back to the caller instead of a clean 400.
const assetSideQuerySchema = z.object({
  asset: z.enum(['BTC', 'USDT_ERC20', 'USDT_TRC20', 'USDT_LIQUID', 'USDT_LIGHTNING', 'LN_BTC', 'LIQUID_BTC', 'SPARK', 'STACKS', 'RSK_BTC']),
  side: z.enum(['BUY', 'SELL']),
  // Pagination (docs/TODO.md §25) — both optional, clamped again in
  // liquidity.service.ts's getOffers() (limit: 1-50, default 10) so a
  // second caller of that method directly is protected even if it
  // bypasses this route's own validation.
  limit: z.coerce.number().int().min(1).max(50).optional(),
  offset: z.coerce.number().int().min(0).optional(),
  // Real filters (Production Readiness Audit, 2026-08-09) — decimal
  // strings for price, same RFC-009 convention as every other
  // amount/price field in this API.
  paymentMethod: z.string().min(1).optional(),
  // 2026-08-15 security review — see common/validation.ts's own header
  // comment; these two were z.string().min(1) (non-empty only).
  priceMin: positiveDecimalString('priceMin').optional(),
  priceMax: positiveDecimalString('priceMax').optional(),
})

const createOfferSchema = z.object({
  asset: z.enum(['BTC', 'USDT_ERC20', 'USDT_TRC20', 'USDT_LIQUID', 'USDT_LIGHTNING', 'LN_BTC', 'LIQUID_BTC', 'SPARK', 'STACKS', 'RSK_BTC']),
  side: z.enum(['BUY', 'SELL']),
  // 2026-08-15 security review — all three were z.string().min(1)
  // (non-empty only, no positive/finite check). Concretely exploitable,
  // not just theoretical: a negative priceUsd here would flow straight
  // into trade.service.ts's `totalUsd = priceUsd * amount`, going
  // negative even though `amount` itself is already validated positive —
  // see common/validation.ts's own header comment.
  priceUsd: positiveDecimalString('priceUsd'),
  priceBrl: z.string().optional(),
  minAmount: positiveDecimalString('minAmount'),
  maxAmount: positiveDecimalString('maxAmount'),
  paymentMethod: z.string().min(1),
  paymentDetails: z.string().optional(),
  network: z.string().optional(),
  description: z.string().optional(),
  // CROSS-LAYER-SEMANTIC-CORRECTIVE-1 (item 37) — optional; a caller
  // that omits it gets exactly today's behavior. See
  // src/common/idempotency.ts's own header for the full contract.
  idempotencyKey: z.string().min(1).max(200).optional(),
})

const offerIdParamsSchema = z.object({ id: z.string().min(1) })

const assetParamsSchema = z.object({ asset: z.string().min(1) })

const updateStatusSchema = z.object({
  status: z.enum(['ACTIVE', 'PAUSED', 'COMPLETED', 'CANCELLED']),
})

const matchSchema = z.object({
  asset: z.string().min(1),
  side: z.enum(['BUY', 'SELL']),
  amount: positiveDecimalString('amount'),
})

export async function liquidityRoutes(app: FastifyInstance): Promise<void> {
  app.get('/v1/liquidity/offers', {
    ...docsOnlySchema({ tags: ['open-liquidity'], querystring: assetSideQuerySchema }),
  }, async (request, reply) => {
    const query = assetSideQuerySchema.parse(request.query)
    const result = await liquidityRouter.getAggregatedOffers(
      query.asset as AssetType,
      query.side,
      { limit: query.limit, offset: query.offset },
      {
        paymentMethod: query.paymentMethod as PaymentMethod | undefined,
        priceMin: query.priceMin,
        priceMax: query.priceMax,
      }
    )
    return reply.code(200).send({ success: true, data: result })
  })

  app.post('/v1/liquidity/offers', {
    preHandler: requireAuth,
    ...docsOnlySchema({ tags: ['open-liquidity'], body: createOfferSchema }),
  }, async (request, reply) => {
    const body = createOfferSchema.parse(request.body)
    const participantId = (request as AuthenticatedRequest).participantId
    const offer = await liquidityRouter.createOffer({ ...body, userId: participantId } as any)
    return reply.code(201).send({ success: true, data: offer })
  })

  // Single-offer lookup, including the seller's real public profile
  // fields — see liquidity.service.ts's getOffer() doc comment for why
  // this was missing (discover()/book() only return an aggregation
  // summary, never enough for a real offer-detail screen).
  //
  // PRODUCTION_READINESS_FIXES.md P1 item 12, closed 2026-08-08 — was
  // `/offers/id/:id` (redundant `id` segment, the only route in this
  // file shaped that way). Fastify/find-my-way always prefers an exact
  // static match over a parametric one at the same path depth, so this
  // rename doesn't shadow the sibling static routes `/offers/mine` or
  // `/offers/:asset/book` (that one has an extra segment anyway) —
  // verified with a real app.inject() round-trip against both
  // `/offers/mine` and `/offers/:id`, not just reasoned about
  // (tests/liquidityOfferRouteCollision.test.ts).
  app.get('/v1/liquidity/offers/:id', {
    ...docsOnlySchema({ tags: ['open-liquidity'], params: offerIdParamsSchema }),
  }, async (request, reply) => {
    const { id } = offerIdParamsSchema.parse(request.params)
    const offer = await liquidityRouter.getOffer(id)
    return reply.code(200).send({ success: true, data: offer })
  })

  app.get('/v1/liquidity/offers/:asset/book', {
    ...docsOnlySchema({ tags: ['open-liquidity'], params: assetParamsSchema }),
  }, async (request, reply) => {
    const { asset } = assetParamsSchema.parse(request.params)
    const book = await liquidityRouter.getOrderBook(asset as AssetType)
    return reply.code(200).send({ success: true, data: book })
  })

  // A participant's own offers, including non-ACTIVE ones (paused/
  // completed/cancelled) — never derived from a query param, always from
  // the authenticated session, same INV-OP-6 discipline every other
  // participant-scoped route in this codebase already follows. Real gap
  // found auditing packages/sails-ui's Profile screen (2026-08-01) —
  // see liquidity.service.ts's getOffersByUser() doc comment.
  app.get('/v1/liquidity/offers/mine', {
    preHandler: requireAuth,
    schema: { tags: ['open-liquidity'] },
  }, async (request, reply) => {
    const participantId = (request as AuthenticatedRequest).participantId
    const offers = await liquidityRouter.getOffersByUser(participantId)
    return reply.code(200).send({ success: true, data: offers })
  })

  app.patch('/v1/liquidity/offers/:id/status', {
    preHandler: requireAuth,
    ...docsOnlySchema({ tags: ['open-liquidity'], params: offerIdParamsSchema, body: updateStatusSchema }),
  }, async (request, reply) => {
    const { id } = offerIdParamsSchema.parse(request.params)
    const body = updateStatusSchema.parse(request.body)
    const participantId = (request as AuthenticatedRequest).participantId
    const offer = await liquidityRouter.updateOfferStatus(id, body.status, participantId)
    return reply.code(200).send({ success: true, data: offer })
  })

  // M-1b: capacity of a LOGICAL Offer, set by a declaration SIGNED with the owner's economic key (sails-offer-capacity-v1).
  // The signature is the authorization; the session must also belong to that key. See offer-capacity.service.ts.
  const capacityParamsSchema = z.object({ logicalOfferId: z.string().min(1) })
  const capacityBodySchema = z.object({
    ownerPublicKey: z.string(), asset: z.string(), capacityTotal: z.string(), capacityRevision: z.number().int(),
    networkId: z.string(), issuedAt: z.string(), signature: z.string(),
  })
  // V2 (sails-offer-capacity-v2): strict, both fields required. V1 keeps the schema above unchanged (unknown keys ignored).
  const capacityV2BodySchema = capacityBodySchema.extend({ offerEnvelopeDigest: z.string(), offerRevision: z.number().int() }).strict()
  const isCapacityV2Body = (b: unknown): boolean => typeof b === 'object' && b !== null && ('offerEnvelopeDigest' in b || 'offerRevision' in b)
  app.post('/v1/liquidity/offers/:logicalOfferId/capacity', {
    preHandler: requireAuth,
    ...docsOnlySchema({ tags: ['open-liquidity'], params: capacityParamsSchema, body: capacityBodySchema.extend({ offerEnvelopeDigest: z.string().optional(), offerRevision: z.number().int().optional() }) }),
  }, async (request, reply) => {
    const { logicalOfferId } = capacityParamsSchema.parse(request.params)
    const body = isCapacityV2Body(request.body) ? capacityV2BodySchema.parse(request.body) : capacityBodySchema.parse(request.body)
    const user = await prisma.user.findUnique({ where: { id: (request as AuthenticatedRequest).participantId }, select: { publicKey: true } })
    if (!user) throw new ForbiddenError('unknown session identity')
    const result = await declareOfferCapacity({ sessionPublicKey: user.publicKey, declaration: { ...body, logicalOfferId } })
    return reply.code(200).send({ success: true, data: result })
  })

  // The owner-signed OfferEnvelope of an Offer. See offer-envelope.service.ts.
  const envelopeBodySchema = z.object({
    logicalOfferId: z.string().max(200), ownerPublicKey: z.string().max(64), asset: z.string().max(32), side: z.string().max(8),
    priceUsd: z.string().max(32), minAmount: z.string().max(32), maxAmount: z.string().max(32), paymentMethod: z.string().max(32),
    revision: z.number().int(), createdAt: z.string().max(32), revisedAt: z.string().max(32), expiresAt: z.string().max(32),
    status: z.string().max(16), signature: z.string().max(128),
  }).strict()
  const publishLimit = createSharedRateLimit({
    max: 10, windowMs: 60_000, keyPrefix: 'offer-envelope', keyBy: (req) => (req as AuthenticatedRequest).participantId,
  })

  app.post('/v1/liquidity/offers/:id/envelopes', {
    preHandler: [requireAuth, publishLimit],
    ...docsOnlySchema({ tags: ['open-liquidity'], params: offerIdParamsSchema, body: envelopeBodySchema }),
  }, async (request, reply) => {
    const { id } = offerIdParamsSchema.parse(request.params)
    const envelope = envelopeBodySchema.parse(request.body) as Parameters<typeof publishOfferEnvelope>[2]
    const result = await publishOfferEnvelope((request as AuthenticatedRequest).participantId, id, envelope)
    return reply.code(201).send({ success: true, data: result })
  })

  app.get('/v1/liquidity/offers/:id/envelopes/latest', {
    preHandler: requireAuth,
    ...docsOnlySchema({ tags: ['open-liquidity'], params: offerIdParamsSchema }),
  }, async (request, reply) => {
    const { id } = offerIdParamsSchema.parse(request.params)
    return reply.code(200).send({ success: true, data: await latestOfferEnvelope(id) })
  })

  app.post('/v1/liquidity/match', {
    ...docsOnlySchema({ tags: ['open-liquidity'], body: matchSchema }),
  }, async (request, reply) => {
    const body = matchSchema.parse(request.body)
    const match = await liquidityRouter.findBestMatch(body.asset as AssetType, body.side, body.amount)
    return reply.code(200).send({ success: true, data: match })
  })
}

/**
 * Issue #888: the Console's reading of a participant's own fee entitlements. The owner is the active grant's scopeId,
 * never anything the request says.
 */
import type { FastifyInstance } from 'fastify'
import { z } from 'zod'
import { prisma } from '../../common/database'
import { config } from '../../config'
import { AppError, ForbiddenError } from '../../common/errors'
import { docsOnlySchema } from '../../common/openapi'
import { MAX_PAGE_LIMIT } from '../../common/pagination'
import { getFeeStatement } from '../open-settlement/fee-statement.service'
import { requireConsole, type ConsoleRequest } from './console.session'

const pageSchema = z.object({
  limit: z.coerce.number().int().min(1).max(MAX_PAGE_LIMIT).default(MAX_PAGE_LIMIT),
  offset: z.coerce.number().int().min(0).default(0),
})

export async function consoleFeeStatementRoutes(app: FastifyInstance): Promise<void> {
  app.get('/v1/console/fee-statement', {
    preHandler: requireConsole(['WALLET_INTEGRATOR', 'NODE_OPERATOR']),
    ...docsOnlySchema({ tags: ['open-console'], querystring: pageSchema }),
  }, async (request, reply) => {
    // The scope-to-user binding is only what an ADMIN typed into the invite. Until the participant proves possession
    // of the key, no real participant may read through it, so a production node does not serve this at all.
    if (config.isProduction) {
      throw new AppError('The fee statement is not open on this node yet', 503, 'FEE_STATEMENT_NOT_OPEN')
    }
    const page = pageSchema.parse(request.query)
    const { scopeId } = (request as ConsoleRequest).console
    if (!await prisma.user.findUnique({ where: { id: scopeId }, select: { id: true } })) {
      throw new ForbiddenError('This role is not bound to an existing participant')
    }
    // Without a recipient registered for this participant nothing can ever be recorded for them: that is not a
    // balance of zero, so no list is returned at all.
    const data = await prisma.distributionRecipient.findFirst({ where: { identityKey: scopeId }, select: { id: true } })
      ? { state: 'OK' as const, ...await getFeeStatement(scopeId, page) }
      : { state: 'NO_RECIPIENT' as const, entries: null, ...page }
    return reply.code(200).send({ success: true, data })
  })
}

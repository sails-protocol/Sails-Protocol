/**
 * Sails Console access routes (#885). There is no login route yet (passkeys are the next slice), so no console
 * session can be created over HTTP and every route here answers 401.
 */
import type { FastifyInstance } from 'fastify'
import { z } from 'zod'
import { prisma } from '../../common/database'
import { CONSOLE_ROLES, acceptInvite, createInvite, revokeGrant, suspendAccount } from './console.service'
import { bearer, endSession, requireConsole, switchRole, type ConsoleRequest } from './console.session'

const idParams = z.object({ id: z.string().uuid() })
const inviteBody = z.object({
  role: z.enum(CONSOLE_ROLES),
  scopeId: z.string().max(128).default(''),
  ttlHours: z.number().int().min(1).max(168).default(24),
}).strict()
const acceptBody = z.object({ token: z.string().regex(/^[0-9a-f]{64}$/) }).strict()
const switchBody = z.object({ grantId: z.string().uuid() }).strict()

export async function consoleRoutes(app: FastifyInstance): Promise<void> {
  const anyRole = { preHandler: requireConsole(CONSOLE_ROLES), schema: { tags: ['open-console'] } }
  const admin = { preHandler: requireConsole(['ADMIN']), schema: { tags: ['open-console'] } }
  const who = (req: unknown) => (req as ConsoleRequest).console

  app.get('/v1/console/me', anyRole, async (request, reply) => {
    const { accountId, grantId, role, scopeId } = who(request)
    const grants = await prisma.consoleGrant.findMany({
      where: { accountId, revokedAt: null },
      select: { id: true, role: true, scopeId: true },
    })
    return reply.code(200).send({ success: true, data: { accountId, active: { grantId, role, scopeId }, grants } })
  })

  app.post('/v1/console/session/role', anyRole, async (request, reply) => {
    const { grantId } = switchBody.parse(request.body)
    const session = await switchRole(bearer(request), who(request), grantId)
    return reply.code(200).send({ success: true, data: session })
  })

  app.delete('/v1/console/session', anyRole, async (request, reply) => {
    await endSession(bearer(request))
    return reply.code(200).send({ success: true, data: null })
  })

  app.post('/v1/console/invites/accept', anyRole, async (request, reply) => {
    const { token } = acceptBody.parse(request.body)
    const grant = await acceptInvite(token, { accountId: who(request).accountId })
    return reply.code(200).send({ success: true, data: grant })
  })

  app.post('/v1/console/invites', admin, async (request, reply) => {
    const invite = await createInvite(who(request).accountId, inviteBody.parse(request.body))
    return reply.code(201).send({ success: true, data: invite })
  })

  app.post('/v1/console/accounts/:id/suspend', admin, async (request, reply) => {
    await suspendAccount(who(request).accountId, idParams.parse(request.params).id)
    return reply.code(200).send({ success: true, data: null })
  })

  app.post('/v1/console/grants/:id/revoke', admin, async (request, reply) => {
    await revokeGrant(who(request).accountId, idParams.parse(request.params).id)
    return reply.code(200).send({ success: true, data: null })
  })
}

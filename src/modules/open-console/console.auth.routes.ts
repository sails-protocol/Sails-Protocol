/** Console sign-in routes (#885). Public by nature: each one is rate limited and answers one refusal. */
import type { FastifyInstance } from 'fastify'
import { z } from 'zod'
import { createSharedRateLimit } from '../../common/middleware/redis-rate-limit'
import { config } from '../../config'
import { beginLogin, beginRegistration, finishLogin, finishRegistration } from './console.auth'

const limited = createSharedRateLimit({ max: config.rateLimit.authMax, windowMs: config.rateLimit.authWindowMs, keyPrefix: 'console-auth' })
const opts = { preHandler: limited, schema: { tags: ['open-console'] } }

const token = z.string().regex(/^[0-9a-f]{64}$/)
const challengeId = z.string().regex(/^[0-9a-f]{32}$/)
// The passkey response is verified by the library; here it only has to be a bounded object.
const credential = z.object({ id: z.string().max(1024) }).passthrough()

const registerBegin = z.object({ token, displayName: z.string().trim().min(1).max(80) }).strict()
const registerFinish = z.object({ token, challengeId, response: credential }).strict()
const loginFinish = z.object({ challengeId, response: credential, grantId: z.string().uuid().optional() }).strict()

export async function consoleAuthRoutes(app: FastifyInstance): Promise<void> {
  app.post('/v1/console/register/options', opts, async (request, reply) => {
    const body = registerBegin.parse(request.body)
    return reply.code(200).send({ success: true, data: await beginRegistration(body.token, body.displayName) })
  })

  app.post('/v1/console/register/verify', opts, async (request, reply) => {
    const body = registerFinish.parse(request.body)
    return reply.code(201).send({ success: true, data: await finishRegistration(body.token, body.challengeId, body.response) })
  })

  app.post('/v1/console/login/options', opts, async (_request, reply) => {
    return reply.code(200).send({ success: true, data: await beginLogin() })
  })

  app.post('/v1/console/login/verify', opts, async (request, reply) => {
    const body = loginFinish.parse(request.body)
    return reply.code(200).send({ success: true, data: await finishLogin(body.challengeId, body.response, body.grantId) })
  })
}

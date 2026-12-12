/** Console wallet-link routes (#885, J1). Each role links only its own scope; the scope comes from the session. */
import type { FastifyInstance } from 'fastify'
import { z } from 'zod'
import { createSharedRateLimit } from '../../common/middleware/redis-rate-limit'
import { config } from '../../config'
import { LINKING_ROLES, beginWalletLink, finishWalletLink, listWalletLinks, walletOptions } from './console.wallet'
import { requireConsole, type ConsoleRequest } from './console.session'

const limited = createSharedRateLimit({ max: config.rateLimit.authMax, windowMs: config.rateLimit.authWindowMs, keyPrefix: 'console-wallet' })
const read = { preHandler: requireConsole(LINKING_ROLES), schema: { tags: ['open-console'] } }
const write = { preHandler: [requireConsole(LINKING_ROLES), limited], schema: { tags: ['open-console'] } }
const who = (req: unknown) => (req as ConsoleRequest).console

const address = z.string().min(14).max(100)
const challengeBody = z.object({ asset: z.string().max(16), network: z.string().max(16), address }).strict()
const bindingBody = z.object({ challengeId: z.string().regex(/^[0-9a-f]{32}$/), address, signature: z.string().max(200) }).strict()

export async function consoleWalletRoutes(app: FastifyInstance): Promise<void> {
  app.get('/v1/console/wallet/options', read, async (_request, reply) => reply.code(200).send({ success: true, data: walletOptions() }))

  app.post('/v1/console/wallet/challenge', write, async (request, reply) => {
    const body = challengeBody.parse(request.body)
    return reply.code(200).send({ success: true, data: await beginWalletLink(who(request), body) })
  })

  app.post('/v1/console/wallet/binding', write, async (request, reply) => {
    const body = bindingBody.parse(request.body)
    return reply.code(201).send({ success: true, data: await finishWalletLink(who(request), body) })
  })

  app.get('/v1/console/wallet/bindings', read, async (request, reply) =>
    reply.code(200).send({ success: true, data: await listWalletLinks(who(request)) }))
}

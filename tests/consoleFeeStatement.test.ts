// /v1/console/fee-statement (#888): who may read, and whose lines come back.
import Fastify, { type FastifyInstance } from 'fastify'

const mockConfig = { isProduction: false }
const findUser = jest.fn()
const findRecipient = jest.fn()
const getFeeStatement = jest.fn()
let mockContext: { role: string; scopeId: string }

jest.mock('../src/config', () => ({ config: mockConfig }))
jest.mock('../src/common/database', () => ({ prisma: { user: { findUnique: findUser }, distributionRecipient: { findFirst: findRecipient } } }))
jest.mock('../src/modules/open-settlement/fee-statement.service', () => ({ getFeeStatement }))
const mockRequireConsole = jest.fn()
jest.mock('../src/modules/open-console/console.session', () => ({
  requireConsole: (roles: string[]) => {
    mockRequireConsole(roles)
    return async (req: { console?: unknown }) => { req.console = mockContext }
  },
}))

import { AppError } from '../src/common/errors'
import { consoleFeeStatementRoutes } from '../src/modules/open-console/fee-statement.routes'

let app: FastifyInstance
let servedRoles: string[]
beforeAll(async () => {
  app = Fastify()
  app.setErrorHandler((error, _req, reply) => {
    const e = error as AppError
    reply.code(e.statusCode ?? 400).send({ error: e.code })
  })
  await app.register(consoleFeeStatementRoutes)
  servedRoles = mockRequireConsole.mock.calls[0][0]
})
afterAll(async () => { await app.close() })
beforeEach(() => {
  jest.clearAllMocks()
  mockConfig.isProduction = false
  mockContext = { role: 'WALLET_INTEGRATOR', scopeId: 'user-1' }
  findUser.mockResolvedValue({ id: 'user-1' })
  findRecipient.mockResolvedValue({ id: 'recipient-1' })
  getFeeStatement.mockResolvedValue({ entries: [], limit: 50, offset: 0 })
})

const get = (query = '') => app.inject({ method: 'GET', url: `/v1/console/fee-statement${query}` })

it('serves only the integrator and node operator roles', () => {
  expect(servedRoles).toEqual(['WALLET_INTEGRATOR', 'NODE_OPERATOR'])
})

it('reads the grant scope, ignoring any owner named in the request', async () => {
  expect((await get('?participantId=someone-else&scopeId=someone-else&limit=5')).statusCode).toBe(200)
  expect(getFeeStatement).toHaveBeenCalledWith('user-1', { limit: 5, offset: 0 })
})

it('refuses a scope that is not an existing user', async () => {
  findUser.mockResolvedValue(null)
  expect((await get()).statusCode).toBe(403)
  expect(getFeeStatement).not.toHaveBeenCalled()
})

it('is closed on a production node until possession of the key is proven', async () => {
  mockConfig.isProduction = true
  const res = await get()
  expect(res.statusCode).toBe(503)
  expect(res.json().error).toBe('FEE_STATEMENT_NOT_OPEN')
  expect(getFeeStatement).not.toHaveBeenCalled()
})

it('says there is no recipient instead of answering an empty statement', async () => {
  findRecipient.mockResolvedValue(null)
  const res = await get('?limit=5')
  expect(res.statusCode).toBe(200)
  expect(res.json().data).toEqual({ state: 'NO_RECIPIENT', entries: null, limit: 5, offset: 0 })
  expect(findRecipient.mock.calls[0][0].where).toEqual({ identityKey: 'user-1' })
  expect(getFeeStatement).not.toHaveBeenCalled()
})

it('answers OK with an empty list only when the participant is a registered recipient', async () => {
  expect((await get()).json().data).toEqual({ state: 'OK', entries: [], limit: 50, offset: 0 })
})

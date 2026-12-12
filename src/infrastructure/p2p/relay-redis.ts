/**
 * The relay's own Redis command connection. A bounded command is required here (a Redis that stops answering must
 * close the sender's socket, not hold it), and the shared client must stay unbounded: it carries blocking reads.
 * A timed-out command may still run on Redis, and an unanswered one is never re-sent: neither is idempotent.
 */
import Redis from 'ioredis'
import { config } from '../../config'
import { childLogger } from '../../common/logger'

export const RELAY_REDIS_COMMAND_TIMEOUT_MS = 2_000

const log = childLogger('relay-redis')

export const relayRedis = new Redis(config.redis.url, {
  lazyConnect: true,
  maxRetriesPerRequest: 3,
  retryStrategy: (attempts: number) => Math.min(attempts * 200, 2000),
  commandTimeout: RELAY_REDIS_COMMAND_TIMEOUT_MS,
  autoResendUnfulfilledCommands: false,
})

relayRedis.on('error', (err) => {
  log.error({ msg: 'Connection error', err: err.message })
})

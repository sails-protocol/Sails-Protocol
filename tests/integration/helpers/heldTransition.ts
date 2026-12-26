import type { PrismaClient } from '@prisma/client'

/**
 * Runs `act` until it waits to write its escrow transition, and calls `look` there: `look` sees what a process that
 * stopped at that write would leave. PostgreSQL itself holds the write (SHARE lets everyone read, nobody insert), so it
 * does not matter which function makes it.
 */
export async function atTransitionWrite<T>(prisma: PrismaClient, act: () => Promise<unknown>, look: () => Promise<T>): Promise<T> {
  let running: Promise<unknown> = Promise.resolve()
  try {
    return await prisma.$transaction(async (tx) => {
      await tx.$executeRawUnsafe('LOCK TABLE "escrow_events" IN SHARE MODE')
      let ended = false
      running = act().catch(() => undefined).then(() => { ended = true })
      for (let i = 0; i < 100; i++) {
        const [{ n }] = await tx.$queryRaw<Array<{ n: number }>>`
          SELECT count(*)::int AS n FROM pg_locks WHERE NOT granted AND relation = 'escrow_events'::regclass`
        if (n > 0) return look()
        if (ended) break
        await new Promise((r) => setTimeout(r, 30))
      }
      throw new Error('the transition write was never reached')
    }, { timeout: 30_000 })
  } finally {
    await running
  }
}

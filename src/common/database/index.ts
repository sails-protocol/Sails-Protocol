/**
 * Database — Prisma client singleton.
 * Referenced by escrow.service.ts, liquidity.service.ts, and
 * common/events/handlers.ts. Nothing that touches Trade/Escrow/Offer/User
 * works without this existing.
 */
import { Prisma, PrismaClient } from '@prisma/client'
import { PrismaPg } from '@prisma/adapter-pg'
import { config } from '../../config'
import { childLogger } from '../logger'
import { assertMigrationsApplied, MigrationRow } from './migration-gate'

const log = childLogger('database')

// Decimal(24, 8) values leave the server as plain digits ("0.0000001", not "1e-7"), so a client can send back what it read.
Prisma.Decimal.set({ toExpNeg: -9 })

declare global {
  // eslint-disable-next-line no-var
  var __prisma: PrismaClient | undefined
}

// Prisma 7 (Dependabot major-version bump, 2026-07-19): `datasources: { db:
// { url } }` in the PrismaClient constructor is gone — the client now
// requires an explicit driver adapter (prisma.config.ts covers the CLI
// side only, not this runtime client). PrismaPg wraps a real `pg` Pool,
// same connection string this always used (config.database.url).
const adapter = new PrismaPg({ connectionString: config.database.url })

// Reuse the client across in-process hot-reloads instead of opening a new connection pool on every file change
// (`npm run dev` uses node --watch, which restarts the whole process, so there this is a no-op).
export const prisma: PrismaClient =
  global.__prisma ??
  new PrismaClient({
    adapter,
    // No per-query log under Jest (NODE_ENV=test): every query became a captured console entry with a stack trace,
    // retained by the test process (CTO 48, CI heap OOM). Errors and warnings are still logged; development unchanged.
    log: config.isProduction || process.env.NODE_ENV === 'test' ? ['error', 'warn'] : ['error', 'warn', 'query'],
  })

if (!config.isProduction) {
  global.__prisma = prisma
}

export async function connectDatabase(): Promise<void> {
  await prisma.$connect()
  if (config.isProduction) {
    await assertMigrationsApplied(
      // R7 (CTO 31 CP079 D3): the runtime role has NO privilege on _prisma_migrations (CTO 225 matrix); the one door is this SECURITY DEFINER function
      // (migration 20261129120000_migration_state_reader). If it is missing or not executable the read fails and the boot is refused, fail-closed.
      () => prisma.$queryRaw<MigrationRow[]>`SELECT migration_name, checksum, finished_at, rolled_back_at FROM public.sails_migration_state()`,
    )
  }
  log.info({ msg: 'Connected' })
}

export async function disconnectDatabase(): Promise<void> {
  await prisma.$disconnect()
}

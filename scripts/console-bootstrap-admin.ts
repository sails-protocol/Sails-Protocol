/**
 * scripts/console-bootstrap-admin.ts — creates the invitation for the first (or a replacement) Console administrator
 * (#885). Offline operator step, same trust boundary as `npm run db:migrate`: it needs the database, not an HTTP route.
 * It creates an invitation only; the person registers their own passkey with it. The token is printed once and is
 * never stored (only its hash is).
 *
 * Usage:
 *   npm run console:bootstrap-admin -- --created-by <label> [--ttl-hours <1-168>] --confirm-bootstrap
 */
import { prisma } from '../src/common/database'
import { createInvite } from '../src/modules/open-console/console.service'

function arg(name: string): string | undefined {
  const i = process.argv.indexOf(`--${name}`)
  return i >= 0 ? process.argv[i + 1] : undefined
}

async function main() {
  const createdBy = arg('created-by')
  if (!createdBy || !process.argv.includes('--confirm-bootstrap')) {
    throw new Error('Usage: --created-by <label> [--ttl-hours <1-168>] --confirm-bootstrap')
  }
  const ttlHours = arg('ttl-hours') === undefined ? 24 : Number(arg('ttl-hours'))
  if (!Number.isInteger(ttlHours) || ttlHours < 1 || ttlHours > 168) throw new Error('--ttl-hours must be 1 to 168')

  const admins = await prisma.consoleGrant.count({ where: { role: 'ADMIN', revokedAt: null, account: { status: 'ACTIVE' } } })
  console.log(`Active administrators today: ${admins}`)
  const invite = await createInvite(`bootstrap:${createdBy}`, { role: 'ADMIN', scopeId: '', ttlHours })
  console.log(`Invitation ${invite.inviteId} expires ${invite.expiresAt.toISOString()}. Registration token (shown once):`)
  console.log(invite.token)
}

main()
  .then(() => prisma.$disconnect())
  .then(() => process.exit(0))
  .catch((err) => {
    console.error('FAILED:', err instanceof Error ? err.message : err)
    process.exit(1)
  })

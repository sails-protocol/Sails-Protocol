// A separate Sails node process for the Gen-2 regtest. It starts from nothing in memory on the same database, Redis
// and chain as the test, registers the event handlers as the server does, runs one operation, prints the result as one
// JSON line and stops. `close-and-stop` closes the escrow with no event handler attached and stops: the published
// transition is never handled in that process, as when a node crashes during publish. (Events reach other processes
// only through the cross-instance fan-out, which app.ts enables and these processes do not load.)
const [op, escrowId, participantId, signature, kind] = process.argv.slice(2)

// The result goes to standard output; the process exits only after the write is flushed (its callback). The end line
// carries the result's length, so the test knows it read the whole result, not a cut one.
const out = (value: unknown) => new Promise<void>((resolve, reject) => {
  const json = JSON.stringify(value)
  process.stdout.write(`\nGEN2_NODE_RESULT ${json}\nGEN2_NODE_END ${json.length}\n`, (e) => (e ? reject(e) : resolve()))
})

async function projected(): Promise<boolean> {
  const { prisma } = require('../../src/common/database')
  const closing = await prisma.escrowEvent.findMany({ where: { escrowId, toStatus: { in: ['COMPLETED', 'REFUNDED'] } }, select: { id: true } })
  if (closing.length === 0) return false
  const claims = await prisma.eventProjectionClaim.count({ where: { projectionKey: 'transition.projected', subjectId: { in: closing.map((c: { id: string }) => c.id) } } })
  return claims === closing.length
}

async function run(): Promise<unknown> {
  if (op !== 'close-and-stop') require('../../src/common/events/handlers').registerEventHandlers()
  const spend = require('../../src/modules/open-settlement/gen2-spend.service')
  switch (op) {
    case 'sign':
      return spend.submitGen2SpendSignature(escrowId, participantId, signature, kind)
    case 'reconcile':
    case 'close-and-stop':
      return spend.submitGen2SpendSignature(escrowId, participantId, 'new process')
    case 'refund':
      return spend.gen2SpendRequestFor(escrowId, participantId, 'REFUND', true).then(() => ({ refused: false }), (e: Error & { code?: string }) => ({ refused: true, by: e.constructor.name, code: e.code, error: e.message }))
    case 'sweep':
      return require('../../src/modules/open-settlement/multisig-release-reorg-sweep').sweepMultisigReleaseReorgs()
    case 'tick': {
      // One settlement reconciler tick, as the server runs it (default options): the node's own close pass included.
      const report = await require('../../src/modules/open-settlement/escrow-settlement-reconciliation.service').reconcilePendingSettlements()
      const mine = (x: { escrowId: string }) => x.escrowId === escrowId
      const closed = report.gen2Closed.filter(mine)
      for (let i = 0; closed.length && i < 120 && !(await projected()); i++) await new Promise((r) => setTimeout(r, 500))
      return { closed, manualReview: report.requiresManualReview.filter(mine), failed: report.failed.filter(mine), projected: await projected() }
    }
    case 'recover': {
      const wasProjected = await projected()
      const report = await require('../../src/modules/open-settlement/escrow-settlement-reconciliation.service').reconcilePendingSettlements({ projectionGraceMs: 0 })
      // A server keeps running while its handlers apply the re-driven event; this process waits for them before stopping.
      for (let i = 0; i < 120 && !(await projected()); i++) await new Promise((r) => setTimeout(r, 500))
      return { wasProjected, projected: await projected(), failed: report.failed.filter((f: { escrowId: string }) => f.escrowId === escrowId) }
    }
    default:
      throw new Error(`unknown operation ${op}`)
  }
}

run().then(
  async (result) => {
    await out({ ok: true, pid: process.pid, result })
    if (op === 'close-and-stop') process.exit(0)
    await require('../../src/common/database').prisma.$disconnect()
    require('../../src/common/redis').redis.disconnect()
    process.exit(0)
  },
  async (e: Error) => {
    await out({ ok: false, pid: process.pid, error: e.message }).catch(() => undefined)
    process.exit(1)
  },
)

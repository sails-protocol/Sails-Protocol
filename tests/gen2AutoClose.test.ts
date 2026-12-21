// Gen-2 escrow closed by the node: closeRecordedGen2Spends() follows the recorded spend and moves the escrow once it is
// buried GEN2_SPEND_CONFIRMATIONS deep, observe-only (never sends), idempotent, bounded. In-memory tables and explorer.
import * as fs from 'fs'
import * as path from 'path'

let mockConfig: any = { features: { gen2TaprootEscrow: true }, multisig: { network: 'regtest' }, settlement: { trustedArbitrators: [] } }
jest.mock('../src/config', () => ({ get config() { return mockConfig } }))
jest.mock('../src/common/redis', () => ({ redis: {} }))
jest.mock('../src/common/redis/atomic-consume', () => ({ atomicConsume: async () => null }))

type Row = Record<string, any>
let escrows: Row[]
let spends: Row[]
let events: Row[]
let published: unknown[][]
let transitions: string[]
let broadcasts: string[]
let explorerReads: string[]
let beforeLock: () => void
let chain: { spentBy: string | null; minedTxid: string | null; minedHeight: number | null; tip: number }

const mockDb: any = {
  escrow: {
    findMany: async ({ where, take }: any) =>
      escrows
        .filter((e) => (where.type === undefined || e.type === where.type) && (!where.status || !where.status.notIn.includes(e.status)))
        .filter((e) => !where.gen2SpendBroadcast || spends.some((s) => s.escrowId === e.id))
        .filter((e) => !where.id || e.id > where.id.gt)
        .sort((a, b) => (a.id < b.id ? -1 : 1))
        .slice(0, take)
        .map((e) => ({ id: e.id })),
    findUnique: async ({ where }: any) => escrows.find((e) => e.id === where.id) ?? null,
    update: async ({ where, data }: any) => Object.assign(escrows.find((e) => e.id === where.id)!, data),
  },
  gen2SpendBroadcast: { findUnique: async ({ where }: any) => spends.find((s) => s.escrowId === where.escrowId) ?? null },
  dispute: { findFirst: async () => null, updateMany: async () => ({ count: 0 }) },
}
jest.mock('../src/common/database', () => ({ get prisma() { return mockDb } }))
jest.mock('../src/modules/open-settlement/gen2-escrow.service', () => ({
  loadEscrow: async (id: string) => {
    const e = escrows.find((x) => x.id === id)
    if (!e) throw new Error(`Escrow ${id} not found`)
    if (e.type !== 'MULTISIG_TAPROOT') throw new Error(`Escrow ${id} is not a Gen-2 Taproot escrow.`)
    return e
  },
  assertActsFor: async () => undefined,
  gen2FundingDepth: async () => 0,
  loadPolicyEscrow: async () => null,
}))
jest.mock('../src/modules/open-settlement/multisig.provider', () => ({
  fetchOutpointSpendStatus: async (txid: string, vout: number) => { explorerReads.push(`${txid}:${vout}`); return { spent: chain.spentBy !== null, spendingTxid: chain.spentBy } },
  fetchTransactionConfirmationStatus: async (txid: string) => (txid === chain.minedTxid && chain.minedHeight !== null ? { confirmed: true, blockHeight: chain.minedHeight } : { confirmed: false, blockHeight: null }),
  fetchChainTipHeight: async () => chain.tip,
  broadcastRawTransaction: async (hex: string) => { broadcasts.push(hex) },
  fetchFeeRateSatsPerVByte: async () => 1,
  fetchAddressUtxos: async () => [], fetchTransactionOutput: async () => null, outpointsClaimedByOtherEscrows: async () => new Set(),
}))
jest.mock('../src/modules/open-settlement/escrow-lifecycle', () => {
  const VALID: Record<string, string[]> = { FUNDS_LOCKED: ['PAYMENT_PENDING', 'DISPUTED', 'REFUNDED', 'EXPIRED'], PAYMENT_PENDING: ['COMPLETED', 'DISPUTED'], DISPUTED: ['COMPLETED', 'REFUNDED', 'SPLIT'], EXPIRED: ['DISPUTED', 'REFUNDED'] }
  return {
    // As escrow-lifecycle.ts: an invalid transition is refused, and the claim is made from the status read under the lock.
    claimEscrowTransition: async (id: string, from: string, to: string) => {
      if (!(VALID[from] ?? []).includes(to)) throw new Error(`Invalid escrow transition: ${from} → ${to}`)
      const e = escrows.find((x) => x.id === id)!
      if (e.status !== from) throw new Error(`already transitioned (${e.status})`)
      transitions.push(`${id}:${from}->${to}`)
      e.status = to
    },
    withEscrowFundingLock: async (_id: string, fn: (tx: any) => Promise<unknown>) => { beforeLock(); return fn(mockDb) },
    recordEscrowTransition: async (_tx: any, id: string, from: string, to: string, by: string, event: string, extra: Row) => {
      if (events.some((ev) => ev.escrowId === id && ev.to === to)) return false
      events.push({ escrowId: id, from, to, by, event, ...extra })
      return `t-${events.length}`
    },
    publishEscrowTransition: async (...args: unknown[]) => { published.push(args) },
    VALID_TRANSITIONS: VALID,
  }
})

import { closeIfBuried, closeRecordedGen2Spends, resetGen2CloseCursor, GEN2_CLOSE_ACTOR, type Gen2CloseReport } from '../src/modules/open-settlement/gen2-spend.service'

const FUND = 'ab'.repeat(32)
const SPEND = 'cd'.repeat(32)
const OTHER = 'ef'.repeat(32)
const report = (): Gen2CloseReport => ({ gen2Closed: [], requiresManualReview: [], failed: [] })
async function tick() {
  const r = report()
  await closeRecordedGen2Spends(r)
  return r
}

beforeEach(() => {
  resetGen2CloseCursor()
  escrows = [{ id: 'e-1', type: 'MULTISIG_TAPROOT', status: 'PAYMENT_PENDING', tradeId: 't-1', txLockId: FUND, txLockVout: 0 }]
  spends = [{ escrowId: 'e-1', txid: SPEND, rawHex: 'recorded-raw-hex', plan: { path: 'BILATERAL', kind: 'RELEASE' } }]
  events = []
  published = []
  transitions = []
  broadcasts = []
  explorerReads = []
  beforeLock = () => undefined
  // The recorded spend is in block 101 and the tip is 102: 2 confirmations.
  chain = { spentBy: SPEND, minedTxid: SPEND, minedHeight: 101, tip: 102 }
})

describe("closeRecordedGen2Spends(): the node closes a Gen-2 escrow on its own", () => {
  it("with 2 confirmations it does not close; with the 3rd it closes once, as the node, with no send", async () => {
    const waiting = await tick()
    expect(waiting).toEqual(report())
    expect(escrows[0].status).toBe('PAYMENT_PENDING')
    expect(events).toEqual([])

    chain.tip = 103
    const closed = await tick()
    expect(closed).toEqual({ gen2Closed: [{ escrowId: 'e-1', txid: SPEND, status: 'COMPLETED' }], requiresManualReview: [], failed: [] })
    expect(escrows[0]).toMatchObject({ status: 'COMPLETED', txReleaseId: SPEND })
    expect(transitions).toEqual(['e-1:PAYMENT_PENDING->COMPLETED'])
    expect(events).toEqual([{ escrowId: 'e-1', from: 'PAYMENT_PENDING', to: 'COMPLETED', by: GEN2_CLOSE_ACTOR, event: 'settlement.escrow.released', txId: SPEND }])
    expect(published).toHaveLength(1)
    expect(broadcasts).toEqual([])
  })

  it("a later tick finds nothing to do: no second transition, event or publication", async () => {
    chain.tip = 103
    await tick()
    const again = await tick()
    expect(again).toEqual(report())
    expect(transitions).toHaveLength(1)
    expect(events).toHaveLength(1)
    expect(published).toHaveLength(1)
  })

  it("when a participant's call closed it first, the node's tick changes nothing", async () => {
    chain.tip = 103
    beforeLock = () => {
      if (escrows[0].status !== 'PAYMENT_PENDING') return
      escrows[0].status = 'COMPLETED'
      events.push({ escrowId: 'e-1', from: 'PAYMENT_PENDING', to: 'COMPLETED', by: 'buyer-1', event: 'settlement.escrow.released', txId: SPEND })
    }
    const r = await tick()
    expect(r.failed).toEqual([])
    expect(r.requiresManualReview).toEqual([])
    expect(transitions).toEqual([])
    expect(events).toHaveLength(1)
    expect(published).toEqual([])
  })

  it("it never sends: an unspent outpoint waits, and the close reports sent false", async () => {
    chain = { spentBy: null, minedTxid: null, minedHeight: null, tip: 200 }
    const r = await tick()
    expect(r).toEqual(report())
    expect(broadcasts).toEqual([])
    expect(escrows[0].status).toBe('PAYMENT_PENDING')

    const direct = await closeIfBuried(escrows[0] as any, spends[0] as any, GEN2_CLOSE_ACTOR, { spent: false, spendingTxid: null } as any, false)
    expect(direct).toMatchObject({ complete: false, sent: false, status: 'PAYMENT_PENDING' })
  })

  it("an outpoint spent by another transaction goes to manual review with its code, and nothing moves", async () => {
    chain = { spentBy: OTHER, minedTxid: OTHER, minedHeight: 100, tip: 200 }
    const r = await tick()
    expect(r.failed).toEqual([])
    expect(r.gen2Closed).toEqual([])
    expect(r.requiresManualReview).toHaveLength(1)
    expect(r.requiresManualReview[0]).toMatchObject({ escrowId: 'e-1' })
    expect(r.requiresManualReview[0].reason).toMatch(/^GEN2_FOREIGN_SPEND:/)
    expect(escrows[0].status).toBe('PAYMENT_PENDING')
    expect(broadcasts).toEqual([])
  })

  it("a reorg before the 3rd confirmation leaves no final state and causes no other spend", async () => {
    // The block holding the spend is replaced: back in the mempool, unconfirmed.
    chain = { spentBy: SPEND, minedTxid: SPEND, minedHeight: null, tip: 103 }
    expect(await tick()).toEqual(report())
    // Mined again one block higher: 2 confirmations, still waiting.
    chain.minedHeight = 102
    expect(await tick()).toEqual(report())
    // Gone from the chain and the mempool: the pass waits and does not send it again.
    chain = { spentBy: null, minedTxid: null, minedHeight: null, tip: 104 }
    expect(await tick()).toEqual(report())
    expect(escrows[0].status).toBe('PAYMENT_PENDING')
    expect(events).toEqual([])
    expect(broadcasts).toEqual([])
  })

  it("a recorded refund closes as REFUNDED", async () => {
    escrows[0].status = 'FUNDS_LOCKED'
    spends[0].plan = { path: 'BILATERAL', kind: 'REFUND' }
    chain.tip = 103
    const r = await tick()
    expect(r.gen2Closed).toEqual([{ escrowId: 'e-1', txid: SPEND, status: 'REFUNDED' }])
    expect(events[0]).toMatchObject({ to: 'REFUNDED', event: 'settlement.escrow.refunded', by: GEN2_CLOSE_ACTOR })
  })

  it("only Gen-2 escrows with a recorded spend and a non-terminal status are read", async () => {
    escrows.push(
      { id: 'e-0', type: 'MULTISIG_TAPROOT', status: 'COMPLETED', tradeId: 't-0', txLockId: FUND, txLockVout: 1, txReleaseId: SPEND },
      { id: 'e-2', type: 'MULTISIG', status: 'PAYMENT_PENDING', tradeId: 't-2', txLockId: FUND, txLockVout: 2 },
      { id: 'e-3', type: 'MULTISIG_TAPROOT', status: 'PAYMENT_PENDING', tradeId: 't-3', txLockId: FUND, txLockVout: 3 },
    )
    spends.push({ escrowId: 'e-0', txid: SPEND, rawHex: 'x', plan: { path: 'BILATERAL', kind: 'RELEASE' } }, { escrowId: 'e-2', txid: SPEND, rawHex: 'x', plan: { path: 'BILATERAL', kind: 'RELEASE' } })
    const r = await tick()
    expect(r.failed).toEqual([])
    expect(r.gen2Closed).toEqual([])
    expect(explorerReads).toEqual([`${FUND}:0`])
  })

  it("the close records the node as a non-participant actor", () => {
    expect(GEN2_CLOSE_ACTOR).toBe('system:gen2-close-reconciler')
  })

  it("by construction, neither the pass nor the close it calls can reach a send", () => {
    const src = fs.readFileSync(path.join(__dirname, '../src/modules/open-settlement/gen2-spend.service.ts'), 'utf8')
    const body = (name: string) => {
      const start = src.indexOf(`export async function ${name}(`)
      expect(start).toBeGreaterThan(-1)
      return src.slice(start, src.indexOf('\n}\n', start))
    }
    for (const name of ['closeRecordedGen2Spends', 'closeIfBuried']) {
      expect(body(name)).not.toMatch(/broadcastRawTransaction|\breconcile\(|submitGen2SpendSignature/)
    }
  })
})

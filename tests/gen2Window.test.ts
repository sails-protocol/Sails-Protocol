/**
 * gen2PaymentWindow (prazos v6 §1.2): derived from recorded facts only. The database is a stub here; the clock,
 * concurrency and boundaries run on real PostgreSQL in tests/integration/gen2PaymentWindow.test.ts.
 */
let mockUncertain = false
jest.mock('../src/common/database', () => ({ prisma: {} }))
jest.mock('../src/modules/open-settlement/escrow-funding-evidence.service', () => ({ escrowFundingEvidenceService: { isFundingUncertain: async () => mockUncertain } }))
import { gen2PaymentWindow } from '../src/modules/open-settlement/gen2-window'

const TX = 'aa'.repeat(32)
const NOW = new Date('2026-12-19T10:20:00.000Z')
type Auth = { role: string; createdAt: Date; fundingTxid?: string; fundingVout?: number }
function db(o: { trade?: unknown; status?: string; txLockId?: string | null; auths?: Auth[] }) {
  return {
    escrow: { findUnique: async () => ({ status: o.status ?? 'FUNDS_LOCKED', txLockId: o.txLockId === undefined ? TX : o.txLockId, txLockVout: 1, commitmentPair: o.trade === null ? null : { trade: o.trade ?? { commitmentVersion: 3, paymentWindowMinutes: 30 } } }) },
    gen2DestinationAuthorization: { findMany: async ({ where }: any) => (o.auths ?? []).filter((a) => (a.fundingTxid ?? TX) === where.fundingTxid && (a.fundingVout ?? 1) === where.fundingVout && where.role.in.includes(a.role)) },
    $queryRaw: async () => [{ t: NOW }],
  } as any
}
const both = (buyer: string, seller: string): Auth[] => [{ role: 'BUYER', createdAt: new Date(buyer) }, { role: 'SELLER', createdAt: new Date(seller) }]

describe("gen2PaymentWindow: derived, never stored", () => {
  beforeEach(() => { mockUncertain = false })

  it("starts at the later of the two authorizations of the bound deposit and lasts the signed minutes; open before its end", async () => {
    const w = await gen2PaymentWindow('e1', db({ auths: both('2026-12-19T10:00:00.000Z', '2026-12-19T10:05:00.000Z') }))
    expect(w).toEqual({ minutes: 30, startsAt: new Date('2026-12-19T10:05:00.000Z'), endsAt: new Date('2026-12-19T10:35:00.000Z'), open: true })
  })

  it("closed at and after its end (the end is exclusive)", async () => {
    expect((await gen2PaymentWindow('e1', db({ auths: both('2026-12-19T09:50:00.000Z', '2026-12-19T09:50:00.000Z') })))!.open).toBe(false) // ends exactly at NOW
    expect((await gen2PaymentWindow('e1', db({ auths: both('2026-12-19T09:00:00.000Z', '2026-12-19T09:00:00.000Z') })))!.open).toBe(false)
  })

  it.each<[string, Parameters<typeof db>[0]]>([
    ['4.1-2: V2 terms (no window field)', { trade: { commitmentVersion: 2 }, auths: both('2026-12-19T10:00:00.000Z', '2026-12-19T10:00:00.000Z') }],
    ['V1 terms', { trade: {}, auths: both('2026-12-19T10:00:00.000Z', '2026-12-19T10:00:00.000Z') }],
    ['no committed pair', { trade: null, auths: both('2026-12-19T10:00:00.000Z', '2026-12-19T10:00:00.000Z') }],
    ['4.1-1: only the seller authorized', { auths: [{ role: 'SELLER', createdAt: new Date('2026-12-19T10:00:00.000Z') }] }],
    ['no bound deposit', { txLockId: null, auths: both('2026-12-19T10:00:00.000Z', '2026-12-19T10:00:00.000Z') }],
    ['an authorization for another outpoint (4.1-12)', { auths: [{ role: 'SELLER', createdAt: new Date('2026-12-19T10:00:00.000Z') }, { role: 'BUYER', createdAt: new Date('2026-12-19T10:00:00.000Z'), fundingVout: 0 }] }],
  ])("no window: %s", async (_n, o) => {
    expect(await gen2PaymentWindow('e1', db(o))).toBeNull()
  })

  it.each(['PAYMENT_PENDING', 'DISPUTED', 'EXPIRED'])("not open once the escrow is %s (the start and end stay what they were)", async (status) => {
    const w = await gen2PaymentWindow('e1', db({ status, auths: both('2026-12-19T10:00:00.000Z', '2026-12-19T10:00:00.000Z') }))
    expect(w).toMatchObject({ startsAt: new Date('2026-12-19T10:00:00.000Z'), open: false })
  })

  it("4.1-13: not open while the funding is uncertain; the start does not move", async () => {
    mockUncertain = true
    const w = await gen2PaymentWindow('e1', db({ auths: both('2026-12-19T10:00:00.000Z', '2026-12-19T10:00:00.000Z') }))
    expect(w).toMatchObject({ startsAt: new Date('2026-12-19T10:00:00.000Z'), open: false })
  })

  it.each<[unknown]>([['30'], [30.5], [null]])("a window that is not an integer (%p) is no window", async (m) => {
    expect(await gen2PaymentWindow('e1', db({ trade: { commitmentVersion: 3, paymentWindowMinutes: m }, auths: both('2026-12-19T10:00:00.000Z', '2026-12-19T10:00:00.000Z') }))).toBeNull()
  })
})

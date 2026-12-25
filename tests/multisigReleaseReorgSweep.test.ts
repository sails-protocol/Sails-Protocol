// tests/multisigReleaseReorgSweep.test.ts
//
// Sails Core Implementation Program M9-F (Release-Leg Finality & Reorg
// Closure) — sweepMultisigReleaseReorgs() unit-level proof, mirroring
// tests/multisigFeeReorgSweep.test.ts's own established pattern: mocked
// Prisma + mocked explorer fetch, no real database or network. Proves
// the DETECTION/CLASSIFICATION logic (Worlds A-E) and that the real
// chain — never a cached evidence row — decides the outcome.

jest.mock('../src/config', () => ({
  config: {
    trade: { multisigReorgSafetyWindowBlocks: 100 },
    multisig: { explorerApiUrl: 'https://mempool.space/testnet/api' },
  },
}))

const mockEscrowFindMany = jest.fn()
// The two capacity queries of a refund: its reservation (still RESERVED here) and the answer of the release function.
const mockQueryRaw = jest.fn()
jest.mock('../src/common/database', () => ({
  prisma: { escrow: { findMany: (...args: unknown[]) => mockEscrowFindMany(...args) }, $queryRaw: (...args: unknown[]) => mockQueryRaw(...args) },
}))

const mockRecord = jest.fn()
const mockListForEscrow = jest.fn()
jest.mock('../src/modules/open-settlement/escrow-release-evidence-repository', () => ({
  escrowReleaseEvidenceRepository: {
    record: (...args: unknown[]) => mockRecord(...args),
    listForEscrow: (...args: unknown[]) => mockListForEscrow(...args),
  },
}))

const fetchMock = jest.fn()

import { sweepMultisigReleaseReorgs } from '../src/modules/open-settlement/multisig-release-reorg-sweep'

// A real transaction spending the fixture's funding outpoint: an unconfirmed one is read back from its bytes.
const RELEASE_TX = new (require('bitcoinjs-lib').Transaction)()
RELEASE_TX.addInput(Buffer.alloc(32, 0xff), 0)
RELEASE_TX.addOutput(Buffer.from(`0014${'11'.repeat(20)}`, 'hex'), 1000n)
const TXID: string = RELEASE_TX.getId()
const CONFLICT_TXID = 'c'.repeat(64)

function escrowFixture(overrides: Record<string, any> = {}) {
  return {
    id: 'escrow-1', type: 'MULTISIG', status: 'COMPLETED', txReleaseId: TXID,
    txLockId: 'f'.repeat(64), txLockVout: 0, feePolicyVersion: { requiredConfirmations: 2 },
    ...overrides,
  }
}

function confirmedEvidence(overrides: Record<string, any> = {}) {
  return { kind: 'OBSERVED_CONFIRMED', txid: TXID, observedAtHeight: 800_000, recordedAt: new Date(), ...overrides }
}

beforeEach(() => {
  jest.clearAllMocks()
  ;(global as any).fetch = fetchMock
  mockListForEscrow.mockResolvedValue([])
  mockRecord.mockResolvedValue({})
  mockQueryRaw.mockResolvedValue([{ reserved: true, released: false, blocked: false, r: 'KEEP:mocked' }])
})

// fetchTransactionExistence (/hex, then /status) and fetchTransactionConfirmationStatus (/status, only for a NEW
// baseline/RECONFIRMED observation) share `/tx/:txid/status`, in that order: a call-order queue tells them apart.
// An absent transaction is a 404 on /hex; /status answers 200 {confirmed:false} for it, as Esplora does.
function mockChain({
  tipHeight,
  existence,
  confirmedStatus,
  outspend,
}: {
  tipHeight: number
  existence?: { exists: boolean; confirmed: boolean }
  confirmedStatus?: { confirmed: boolean; block_height?: number }
  outspend?: { spent: boolean; txid?: string }
}) {
  const statusResponses: any[] = []
  if (existence) {
    statusResponses.push({ ok: true, json: async () => ({ confirmed: existence.confirmed }) })
  }
  const BLOCK_HASH = 'ab'.repeat(32) // the canonical chain has the same block at every height
  statusResponses.push({ ok: true, json: async () => ({ block_hash: BLOCK_HASH, ...(confirmedStatus ?? { confirmed: true, block_height: 800_000 }) }) })
  let statusCallCount = 0

  fetchMock.mockImplementation((url: string) => {
    if (url.includes('/blocks/tip/height')) return Promise.resolve({ ok: true, text: async () => String(tipHeight) })
    if (url.includes('/block-height/')) return Promise.resolve({ ok: true, text: async () => BLOCK_HASH })
    if (url.includes('/outspend/')) {
      return Promise.resolve({ ok: true, json: async () => (outspend ?? { spent: false }) })
    }
    if (url.includes('/hex')) {
      return Promise.resolve(existence && !existence.exists ? { status: 404, ok: false } : { ok: true, text: async () => RELEASE_TX.toHex() })
    }
    if (url.includes('/status')) {
      const response = statusResponses[Math.min(statusCallCount, statusResponses.length - 1)]
      statusCallCount += 1
      return Promise.resolve(response)
    }
    return Promise.resolve({ ok: true, json: async () => ({}) })
  })
}

describe('sweepMultisigReleaseReorgs() — Sails M9-F, C18 closure', () => {
  it('no candidates — a clean, empty result, no explorer call at all', async () => {
    mockEscrowFindMany.mockResolvedValue([])
    const result = await sweepMultisigReleaseReorgs()
    expect(result.observedBaseline).toEqual([])
    expect(fetchMock).not.toHaveBeenCalled()
  })

  it('World A, first-ever observation: canonical + confirmed, no prior baseline — records OBSERVED_CONFIRMED', async () => {
    mockEscrowFindMany.mockResolvedValue([escrowFixture()])
    mockListForEscrow.mockResolvedValue([])
    mockChain({ tipHeight: 800_010, existence: { exists: true, confirmed: true }, confirmedStatus: { confirmed: true, block_height: 800_000 } })

    const result = await sweepMultisigReleaseReorgs()

    expect(result.observedBaseline).toEqual(['escrow-1'])
    expect(mockRecord).toHaveBeenCalledWith(expect.objectContaining({ escrowId: 'escrow-1', kind: 'OBSERVED_CONFIRMED', txid: TXID, observedAtHeight: 800_000 }))
  })

  it('World A, trustworthy baseline already recorded and still within the safety window — left alone, no new evidence written', async () => {
    mockEscrowFindMany.mockResolvedValue([escrowFixture()])
    mockListForEscrow.mockResolvedValue([confirmedEvidence()])
    mockChain({ tipHeight: 800_010, existence: { exists: true, confirmed: true } })

    const result = await sweepMultisigReleaseReorgs()

    expect(result.stillGood).toEqual(['escrow-1'])
    expect(mockRecord).not.toHaveBeenCalled()
  })

  it('World A after a prior REORGED_INVALIDATED — the same txid confirmed again records RECONFIRMED, never silently overwriting the old row', async () => {
    mockEscrowFindMany.mockResolvedValue([escrowFixture()])
    mockListForEscrow.mockResolvedValue([confirmedEvidence(), { kind: 'REORGED_INVALIDATED', txid: TXID, observedAtHeight: null, recordedAt: new Date() }])
    mockChain({ tipHeight: 800_010, existence: { exists: true, confirmed: true }, confirmedStatus: { confirmed: true, block_height: 800_005 } })

    const result = await sweepMultisigReleaseReorgs()

    expect(result.reconfirmed).toEqual(['escrow-1'])
    expect(mockRecord).toHaveBeenCalledWith(expect.objectContaining({ kind: 'RECONFIRMED', txid: TXID }))
  })

  describe("capacity L4: a Gen-2 refund first seen shallow is observed once more when it reaches the spend depth", () => {
    const shallow = (o: Record<string, any> = {}) => confirmedEvidence({ observedAtHeight: 800_000, tipHeightAtObservation: 800_000, ...o }) // depth 1

    it("Gen-2 REFUNDED, same spend in the same block, now at depth >= 3: one new OBSERVED_CONFIRMED with the current tip", async () => {
      mockEscrowFindMany.mockResolvedValue([escrowFixture({ type: 'MULTISIG_TAPROOT', status: 'REFUNDED' })])
      mockListForEscrow.mockResolvedValue([shallow()])
      mockChain({ tipHeight: 800_002, existence: { exists: true, confirmed: true }, confirmedStatus: { confirmed: true, block_height: 800_000 } })
      const result = await sweepMultisigReleaseReorgs()
      expect(result.stillGood).toEqual(['escrow-1'])
      expect(mockRecord).toHaveBeenCalledTimes(1)
      expect(mockRecord).toHaveBeenCalledWith({ escrowId: 'escrow-1', kind: 'OBSERVED_CONFIRMED', txid: TXID, observedAtHeight: 800_000, tipHeightAtObservation: 800_002 })
    })

    it("Gen-1 REFUNDED, same spend in the same block, now at the depth of its fee policy (2): one new OBSERVED_CONFIRMED", async () => {
      mockEscrowFindMany.mockResolvedValue([escrowFixture({ status: 'REFUNDED' })])
      mockListForEscrow.mockResolvedValue([shallow()])
      mockChain({ tipHeight: 800_001, existence: { exists: true, confirmed: true }, confirmedStatus: { confirmed: true, block_height: 800_000 } })
      expect((await sweepMultisigReleaseReorgs()).stillGood).toEqual(['escrow-1'])
      expect(mockRecord).toHaveBeenCalledTimes(1)
      expect(mockRecord).toHaveBeenCalledWith({ escrowId: 'escrow-1', kind: 'OBSERVED_CONFIRMED', txid: TXID, observedAtHeight: 800_000, tipHeightAtObservation: 800_001 })
    })

    it("the same through the buriedEnough branch (past the safety window)", async () => {
      mockEscrowFindMany.mockResolvedValue([escrowFixture({ type: 'MULTISIG_TAPROOT', status: 'REFUNDED' })])
      mockListForEscrow.mockResolvedValue([shallow()])
      mockChain({ tipHeight: 800_500, confirmedStatus: { confirmed: true, block_height: 800_000 } })
      const result = await sweepMultisigReleaseReorgs()
      expect(result.buriedEnough).toEqual(['escrow-1'])
      expect(mockRecord).toHaveBeenCalledWith({ escrowId: 'escrow-1', kind: 'OBSERVED_CONFIRMED', txid: TXID, observedAtHeight: 800_000, tipHeightAtObservation: 800_500 })
    })

    it("the spend now sits in another block: its new position is recorded once and nothing is given back this pass", async () => {
      mockEscrowFindMany.mockResolvedValue([escrowFixture({ type: 'MULTISIG_TAPROOT', status: 'REFUNDED' })])
      mockListForEscrow.mockResolvedValue([shallow()])
      mockChain({ tipHeight: 800_010, existence: { exists: true, confirmed: true }, confirmedStatus: { confirmed: true, block_height: 800_004 } })
      expect((await sweepMultisigReleaseReorgs()).capacity).toEqual([])
      expect(mockRecord.mock.calls).toEqual([[{ escrowId: 'escrow-1', kind: 'OBSERVED_CONFIRMED', txid: TXID, observedAtHeight: 800_004, tipHeightAtObservation: 800_010 }]])
    })

    it.each([
      ["still below the depth (tip one block up)", { type: 'MULTISIG_TAPROOT', status: 'REFUNDED' }, {}, 800_001, { confirmed: true, block_height: 800_000 }],
      ["the spend is no longer confirmed", { type: 'MULTISIG_TAPROOT', status: 'REFUNDED' }, {}, 800_010, { confirmed: false }],
      ["the last observation is already deep enough (never twice)", { type: 'MULTISIG_TAPROOT', status: 'REFUNDED' }, { tipHeightAtObservation: 800_002 }, 800_010, { confirmed: true, block_height: 800_000 }],
      ["the last observation is of another txid", { type: 'MULTISIG_TAPROOT', status: 'REFUNDED' }, { txid: CONFLICT_TXID }, 800_010, { confirmed: true, block_height: 800_000 }],
      ["Gen-1 (MULTISIG) refund still below its fee policy's depth", { status: 'REFUNDED' }, {}, 800_000, { confirmed: true, block_height: 800_000 }],
      ["Gen-1 refund without a confirmation policy", { status: 'REFUNDED', feePolicyVersion: null }, {}, 800_010, { confirmed: true, block_height: 800_000 }],
      ["Gen-1 completed sale: capacity is never asked, nothing recorded", { status: 'COMPLETED' }, {}, 800_010, { confirmed: true, block_height: 800_000 }],
      ["Gen-2 completed sale: capacity is never asked, nothing recorded", { type: 'MULTISIG_TAPROOT', status: 'COMPLETED' }, {}, 800_010, { confirmed: true, block_height: 800_000 }],
    ])("records nothing new: %s", async (_label, escrow, last, tipHeight, confirmedStatus) => {
      mockEscrowFindMany.mockResolvedValue([escrowFixture(escrow)])
      mockListForEscrow.mockResolvedValue([shallow(last)])
      mockChain({ tipHeight, existence: { exists: true, confirmed: true }, confirmedStatus })
      await sweepMultisigReleaseReorgs()
      expect(mockRecord).not.toHaveBeenCalled()
    })
  })

  describe.each([
    ["Gen-2 (3 confirmations)", 'MULTISIG_TAPROOT', 3],
    ["Gen-1 (its fee policy: 2)", 'MULTISIG', 2],
  ])("capacity of a still-reserved refund, %s: its spend is observed again before it is given back (block hash and current depth)", (_rail, type, need) => {
    const releaseMod = require('../src/modules/open-liquidity/offer-capacity-release')
    const HASH = 'ab'.repeat(32)
    const deep = (o: Record<string, any> = {}) => confirmedEvidence({ observedAtHeight: 800_000, tipHeightAtObservation: 800_002, ...o }) // depth 3 when recorded
    let giveBack: jest.SpyInstance
    let reserved: jest.SpyInstance
    let blockReads: string[]
    beforeEach(() => {
      giveBack = jest.spyOn(releaseMod, 'releaseOfferCapacityForEscrow').mockResolvedValue('RELEASED:L4_GEN2_CONFIRMED_REFUND')
      reserved = jest.spyOn(releaseMod, 'offerCapacityStateForEscrow').mockResolvedValue({ reserved: true, released: false, blocked: false })
      blockReads = []
    })
    afterEach(() => { giveBack.mockRestore(); reserved.mockRestore() })

    // /status answers in order (the existence read first, then the re-observation); the last answer repeats.
    function chain({ tip, status, canonical = HASH, hex404 = false, outspend = { spent: false } }: { tip: number; status: any[]; canonical?: string; hex404?: boolean; outspend?: any }) {
      let n = 0
      fetchMock.mockImplementation((url: string) => {
        if (url.includes('/blocks/tip/height')) return Promise.resolve({ ok: true, text: async () => String(tip) })
        if (url.includes('/block-height/')) { blockReads.push(url); return Promise.resolve({ ok: true, text: async () => canonical }) }
        if (url.includes('/hex')) return Promise.resolve(hex404 ? { status: 404, ok: false } : { ok: true, text: async () => RELEASE_TX.toHex() })
        if (url.includes('/outspend/')) return Promise.resolve({ ok: true, json: async () => outspend })
        if (url.includes('/status')) {
          const body = status[Math.min(n++, status.length - 1)]
          return Promise.resolve(body === 500 ? { ok: false, status: 500, json: async () => ({}) } : { ok: true, json: async () => body })
        }
        return Promise.resolve({ ok: true, json: async () => ({}) })
      })
    }
    const refund = (o: Record<string, any> = {}) => mockEscrowFindMany.mockResolvedValue([escrowFixture({ type, status: 'REFUNDED', ...o })])
    const at = (h: number, hash = HASH) => ({ confirmed: true, block_height: h, block_hash: hash })

    it("same block (height and canonical hash) and 3 deep now: given back once", async () => {
      refund(); mockListForEscrow.mockResolvedValue([deep()])
      chain({ tip: 800_010, status: [at(800_000)] })
      const result = await sweepMultisigReleaseReorgs()
      expect(result.stillGood).toEqual(['escrow-1'])
      expect(giveBack).toHaveBeenCalledTimes(1)
      expect(blockReads).toEqual(['https://mempool.space/testnet/api/block-height/800000'])
      expect(mockRecord).not.toHaveBeenCalled()
    })

    it("exactly the required depth now: given back", async () => {
      refund(); mockListForEscrow.mockResolvedValue([deep()])
      chain({ tip: 800_000 + need - 1, status: [at(800_000)] })
      await sweepMultisigReleaseReorgs()
      expect(giveBack).toHaveBeenCalledTimes(1)
    })

    it("the spend moved to another block after the deep observation: KEEP this pass and one new shallow observation (append-only)", async () => {
      refund(); mockListForEscrow.mockResolvedValue([deep()])
      chain({ tip: 800_010, status: [at(800_009)] })
      await sweepMultisigReleaseReorgs()
      expect(giveBack).not.toHaveBeenCalled()
      expect(mockRecord).toHaveBeenCalledTimes(1)
      expect(mockRecord).toHaveBeenCalledWith({ escrowId: 'escrow-1', kind: 'OBSERVED_CONFIRMED', txid: TXID, observedAtHeight: 800_009, tipHeightAtObservation: 800_010 })
    })

    it("the same through the buriedEnough branch: moved block is KEEP with a new observation; same block is given back", async () => {
      refund(); mockListForEscrow.mockResolvedValue([deep()])
      chain({ tip: 800_500, status: [at(800_498)] })
      expect((await sweepMultisigReleaseReorgs()).buriedEnough).toEqual(['escrow-1'])
      expect(giveBack).not.toHaveBeenCalled()
      expect(mockRecord).toHaveBeenCalledWith({ escrowId: 'escrow-1', kind: 'OBSERVED_CONFIRMED', txid: TXID, observedAtHeight: 800_498, tipHeightAtObservation: 800_500 })
      mockRecord.mockClear()
      chain({ tip: 800_500, status: [at(800_000)] })
      await sweepMultisigReleaseReorgs()
      expect(giveBack).toHaveBeenCalledTimes(1)
      expect(mockRecord).not.toHaveBeenCalled()
    })

    it.each([
      ["a different block hash at the same height (the canonical chain has another block there)", [at(800_000)], 'cd'.repeat(32)],
      ["the spend is no longer confirmed at the re-observation (absence)", [{ confirmed: true }, { confirmed: false }], HASH],
      ["the re-observation read fails (query error)", [{ confirmed: true }, 500], HASH],
      ["ambiguous: confirmed without its block hash", [{ confirmed: true, block_height: 800_000 }], HASH],
      ["ambiguous: confirmed with a malformed block hash", [at(800_000, 'zz')], HASH],
    ])("KEEP, nothing recorded: %s", async (_label, status, canonical) => {
      refund(); mockListForEscrow.mockResolvedValue([deep()])
      chain({ tip: 800_010, status, canonical })
      await sweepMultisigReleaseReorgs()
      expect(giveBack).not.toHaveBeenCalled()
      expect(mockRecord).not.toHaveBeenCalled()
    })

    // Every branch that asks for capacity goes through the same re-observation: the first observation, a RECONFIRMED
    // after a flagged reorg, and the explorer-lag branch (the release 404s on /hex but the deposit outpoint is spent by it).
    const reorged = { kind: 'REORGED_INVALIDATED', txid: TXID, observedAtHeight: null, recordedAt: new Date() }
    it.each([
      ["first observation (observedBaseline)", () => { mockListForEscrow.mockResolvedValueOnce([]).mockResolvedValue([deep()]) }, {}],
      ["RECONFIRMED after a flagged reorg", () => { mockListForEscrow.mockResolvedValueOnce([deep(), reorged]).mockResolvedValue([deep(), reorged, deep({ kind: 'RECONFIRMED' })]) }, {}],
      ["explorer lag: /hex 404 but the deposit outpoint is spent by the release", () => { mockListForEscrow.mockResolvedValue([deep()]) }, { hex404: true, outspend: { spent: true, txid: TXID } }],
    ])("%s: given back only when the block hash is the canonical one", async (_label, history, extra) => {
      refund(); history()
      chain({ tip: 800_002, status: [at(800_000)], canonical: 'cd'.repeat(32), ...extra })
      await sweepMultisigReleaseReorgs()
      expect(giveBack).not.toHaveBeenCalled() // different hash at the same height: KEEP
      jest.clearAllMocks(); refund(); history()
      chain({ tip: 800_002, status: [at(800_000)], ...extra })
      await sweepMultisigReleaseReorgs()
      expect(giveBack).toHaveBeenCalledTimes(1)
    })

    it.each([
      ["request pending, nothing else recorded this pass: one new observation, still deep", 'row-1', true, 1],
      ["request pending, but this pass (or another node) already recorded one: no second row", 'row-2', true, 0],
      ["no request pending: nothing recorded", 'row-1', false, 0],
    ])("an open block, %s", async (_label, latestId, reviewPending, rows) => {
      refund(); reserved.mockResolvedValue({ reserved: false, released: true, blocked: true, reviewPending })
      mockListForEscrow.mockResolvedValueOnce([deep({ id: 'row-1' })]).mockResolvedValue([deep({ id: latestId })])
      chain({ tip: 800_010, status: [at(800_000)] })
      await sweepMultisigReleaseReorgs()
      expect(mockRecord.mock.calls).toEqual(Array(rows).fill([{ escrowId: 'escrow-1', kind: 'OBSERVED_CONFIRMED', txid: TXID, observedAtHeight: 800_000, tipHeightAtObservation: 800_010 }]))
    })

    it("KEEP when the reservation read itself fails", async () => {
      refund(); mockListForEscrow.mockResolvedValue([deep()])
      reserved.mockRejectedValue(new Error('db down'))
      chain({ tip: 800_010, status: [at(800_000)] })
      await sweepMultisigReleaseReorgs()
      expect(giveBack).not.toHaveBeenCalled()
    })

    it("same block but one short of the required depth now: KEEP", async () => {
      refund(); mockListForEscrow.mockResolvedValue([deep({ observedAtHeight: 800_009, tipHeightAtObservation: 800_011 })])
      chain({ tip: 800_009 + need - 2, status: [at(800_009)] }) // tip went back below the recorded one
      await sweepMultisigReleaseReorgs()
      expect(giveBack).not.toHaveBeenCalled()
      expect(mockRecord).not.toHaveBeenCalled()
    })

    describe("already released", () => {
      const GIVEN_BACK = { reserved: false, released: true, blocked: false }
      beforeEach(() => { refund(); reserved.mockResolvedValue(GIVEN_BACK); giveBack.mockResolvedValue('NOOP:already_released'); mockListForEscrow.mockResolvedValue([deep()]) })

      it("same block, within the safety window: observed, nothing recorded (the release answers NOOP)", async () => {
        chain({ tip: 800_010, status: [at(800_000)] })
        const result = await sweepMultisigReleaseReorgs()
        expect(blockReads).toHaveLength(1)
        expect(mockRecord).not.toHaveBeenCalled()
        expect(result.capacity).toEqual([{ escrowId: 'escrow-1', outcome: 'NOOP:already_released' }])
      })

      it.each([["no open block", GIVEN_BACK, 0], ["an open block is still followed", { ...GIVEN_BACK, blocked: true }, 1]])("past the safety window: %s", async (_label, capacity, reads) => {
        reserved.mockResolvedValue(capacity)
        chain({ tip: 800_500, status: [at(800_000)] })
        expect((await sweepMultisigReleaseReorgs()).buriedEnough).toEqual(['escrow-1'])
        expect(blockReads).toHaveLength(reads)
        expect(mockRecord).not.toHaveBeenCalled()
      })

      it("in another block and one short of the required depth: REORGED_INVALIDATED with both heights and the depth, flagged for review", async () => {
        chain({ tip: 800_009 + need - 2, status: [at(800_009)] })
        const result = await sweepMultisigReleaseReorgs()
        const reason = `Refund ${TXID} is below its required depth after its offer capacity was given back: observed at height 800000, now at height 800009 with ${need - 1} of ${need} confirmations.`
        expect(mockRecord.mock.calls).toEqual([[{ escrowId: 'escrow-1', kind: 'REORGED_INVALIDATED', txid: TXID, note: `${reason} Manual review required.` }]])
        expect(result.requiresManualReview).toEqual([{ escrowId: 'escrow-1', reason }])
        expect(giveBack).not.toHaveBeenCalled()
      })

      it("in another block with exactly the required depth: its new position only", async () => {
        chain({ tip: 800_009 + need - 1, status: [at(800_009)] })
        expect((await sweepMultisigReleaseReorgs()).requiresManualReview).toEqual([])
        expect(mockRecord.mock.calls).toEqual([[{ escrowId: 'escrow-1', kind: 'OBSERVED_CONFIRMED', txid: TXID, observedAtHeight: 800_009, tipHeightAtObservation: 800_009 + need - 1 }]])
      })

      it("in another block and shallow, Offer already blocked: its new position only, never a second invalidation", async () => {
        reserved.mockResolvedValue({ ...GIVEN_BACK, blocked: true })
        chain({ tip: 800_009 + need - 2, status: [at(800_009)] })
        expect((await sweepMultisigReleaseReorgs()).requiresManualReview).toEqual([])
        expect(mockRecord.mock.calls.map(([row]) => row.kind)).toEqual(['OBSERVED_CONFIRMED'])
      })

      it("the latest observation is itself shallow, same block, still shallow: REORGED_INVALIDATED", async () => {
        mockListForEscrow.mockResolvedValue([deep(), deep({ observedAtHeight: 800_009, tipHeightAtObservation: 800_009 })])
        chain({ tip: 800_009 + need - 2, status: [at(800_009)] })
        await sweepMultisigReleaseReorgs()
        expect(mockRecord.mock.calls.map(([row]) => row.kind)).toEqual(['REORGED_INVALIDATED'])
        expect(mockRecord.mock.calls[0][0].note).toContain(`observed at height 800009, now at height 800009 with ${need - 1} of ${need} confirmations`)
      })

      it.each([
        ["same height as the deep observation, lower tip (a late explorer)", 800_000 + need - 2, 800_000, GIVEN_BACK],
        ["the tip is below the refund's own block (inconsistent read)", 800_005, 800_009, GIVEN_BACK],
        ["shallow in the block already recorded, Offer already blocked", 800_000 + need - 2, 800_000, { ...GIVEN_BACK, blocked: true }],
      ])("nothing recorded: %s", async (_label, tip, height, capacity) => {
        reserved.mockResolvedValue(capacity)
        chain({ tip, status: [at(height)] })
        expect((await sweepMultisigReleaseReorgs()).requiresManualReview).toEqual([])
        expect(mockRecord).not.toHaveBeenCalled()
      })
    })

    it.each(['COMPLETED', 'SPLIT'])("%s: never asked and no block read without an open block and a pending request", async (status) => {
      mockEscrowFindMany.mockResolvedValue([escrowFixture({ type, status })])
      mockListForEscrow.mockResolvedValue([deep()])
      for (const state of [{ reserved: true, released: false, blocked: false }, { reserved: false, released: true, blocked: false }, { reserved: false, released: true, blocked: true }]) {
        reserved.mockResolvedValue({ ...state, reviewPending: false })
        chain({ tip: 800_010, status: [at(800_009)] })
        await sweepMultisigReleaseReorgs()
      }
      expect(blockReads).toEqual([])
      expect(mockRecord).not.toHaveBeenCalled()
      expect(giveBack).not.toHaveBeenCalled()
    })

    it.each([
      ['COMPLETED', "deep in its canonical block: one new observation", {}, 1],
      ['SPLIT', "deep in its canonical block: one new observation", {}, 1],
      ['COMPLETED', "its block is not the canonical one", { canonical: 'cd'.repeat(32) }, 0],
      ['SPLIT', "shallower than required", { tip: 800_000 + need - 2 }, 0],
    ])("%s given back by the previous rule, blocked, request pending, %s", async (status, _label, over, rows) => {
      mockEscrowFindMany.mockResolvedValue([escrowFixture({ type, status })])
      reserved.mockResolvedValue({ reserved: false, released: true, blocked: true, reviewPending: true })
      mockListForEscrow.mockResolvedValue([deep({ id: 'row-1' })])
      const tip = 800_000 + need - 1
      chain({ tip, status: [at(800_000)], ...over })
      await sweepMultisigReleaseReorgs()
      expect(mockRecord.mock.calls).toEqual(Array(rows).fill([{ escrowId: 'escrow-1', kind: 'OBSERVED_CONFIRMED', txid: TXID, observedAtHeight: 800_000, tipHeightAtObservation: tip }]))
      expect(giveBack).not.toHaveBeenCalled() // a sale or a split never asks for capacity
    })

    if (type === 'MULTISIG') {
      it.each([["no policy", null], ["a policy without confirmations", { requiredConfirmations: null }], ["zero confirmations", { requiredConfirmations: 0 }]])("KEEP, never asked: %s", async (_label, feePolicyVersion) => {
        refund({ feePolicyVersion }); mockListForEscrow.mockResolvedValue([deep()])
        chain({ tip: 800_010, status: [at(800_000)] })
        await sweepMultisigReleaseReorgs()
        expect(giveBack).not.toHaveBeenCalled()
        expect(mockRecord).not.toHaveBeenCalled()
      })
    }
  })

  it('World B: mempool-only (exists but not confirmed) — waits, records nothing yet', async () => {
    mockEscrowFindMany.mockResolvedValue([escrowFixture()])
    mockListForEscrow.mockResolvedValue([])
    mockChain({ tipHeight: 800_010, existence: { exists: true, confirmed: false }, outspend: { spent: true, txid: TXID } })

    const result = await sweepMultisigReleaseReorgs()

    expect(result.stillPending).toEqual(['escrow-1'])
    expect(mockRecord).not.toHaveBeenCalled()
  })

  it("World B after a confirmed baseline, Gen-1 (MULTISIG) completed sale: unchanged, still pending and nothing recorded", async () => {
    mockEscrowFindMany.mockResolvedValue([escrowFixture()])
    mockListForEscrow.mockResolvedValue([confirmedEvidence()])
    mockChain({ tipHeight: 800_010, existence: { exists: true, confirmed: false }, outspend: { spent: true, txid: TXID } })

    const result = await sweepMultisigReleaseReorgs()

    expect(result.stillPending).toEqual(['escrow-1'])
    expect(result.requiresManualReview).toEqual([])
    expect(mockRecord).not.toHaveBeenCalled()
  })

  it.each([
    ["Gen-2 completed sale", { type: 'MULTISIG_TAPROOT' }],
    ["Gen-1 refund", { status: 'REFUNDED' }],
  ])("World B after a confirmed baseline, %s: the closed escrow's payout lost its block and is back in the mempool — recorded once and flagged", async (_label, escrow) => {
    mockEscrowFindMany.mockResolvedValue([escrowFixture(escrow)])
    mockListForEscrow.mockResolvedValue([confirmedEvidence()])
    mockChain({ tipHeight: 800_010, existence: { exists: true, confirmed: false }, outspend: { spent: true, txid: TXID } })

    const result = await sweepMultisigReleaseReorgs()

    expect(result.requiresManualReview).toEqual([expect.objectContaining({ escrowId: 'escrow-1', reason: expect.stringMatching(/back in the mempool/) })])
    expect(mockRecord).toHaveBeenCalledTimes(1)
    expect(mockRecord).toHaveBeenCalledWith(expect.objectContaining({ escrowId: 'escrow-1', kind: 'REORGED_INVALIDATED', txid: TXID }))

    // The next run (or after a restart) does not record it twice while it stays unconfirmed.
    mockRecord.mockClear()
    mockListForEscrow.mockResolvedValue([confirmedEvidence(), { kind: 'REORGED_INVALIDATED', txid: TXID, observedAtHeight: null, recordedAt: new Date() }])
    mockChain({ tipHeight: 800_011, existence: { exists: true, confirmed: false }, outspend: { spent: true, txid: TXID } })
    expect((await sweepMultisigReleaseReorgs()).stillPending).toEqual(['escrow-1'])
    expect(mockRecord).not.toHaveBeenCalled()
  })

  it("Gen-2 (MULTISIG_TAPROOT) closed escrows are watched like Gen-1 ones", async () => {
    mockEscrowFindMany.mockResolvedValue([escrowFixture({ type: 'MULTISIG_TAPROOT', status: 'REFUNDED' })])
    mockChain({ tipHeight: 800_010, existence: { exists: true, confirmed: true }, confirmedStatus: { confirmed: true, block_height: 800_000 } })

    expect((await sweepMultisigReleaseReorgs()).observedBaseline).toEqual(['escrow-1'])
    expect(mockEscrowFindMany).toHaveBeenCalledWith(expect.objectContaining({ where: expect.objectContaining({ type: { in: ['MULTISIG', 'MULTISIG_TAPROOT'] } }) }))
  })

  it('World C: T absent, funding outpoint unspent — records REORGED_INVALIDATED and flags manual review, never auto-rebroadcasts', async () => {
    mockEscrowFindMany.mockResolvedValue([escrowFixture()])
    mockListForEscrow.mockResolvedValue([confirmedEvidence()])
    mockChain({ tipHeight: 800_010, existence: { exists: false, confirmed: false }, outspend: { spent: false } })

    const result = await sweepMultisigReleaseReorgs()

    expect(result.requiresManualReview).toHaveLength(1)
    expect(result.requiresManualReview[0].escrowId).toBe('escrow-1')
    expect(mockRecord).toHaveBeenCalledWith(expect.objectContaining({ kind: 'REORGED_INVALIDATED', txid: TXID, note: expect.stringContaining('exact rebroadcast is not possible') }))
  })

  it('World D: T absent, funding outpoint spent by a DIFFERENT transaction — records AMBIGUOUS, fails closed, never reinterprets as success', async () => {
    mockEscrowFindMany.mockResolvedValue([escrowFixture()])
    mockListForEscrow.mockResolvedValue([confirmedEvidence()])
    mockChain({ tipHeight: 800_010, existence: { exists: false, confirmed: false }, outspend: { spent: true, txid: CONFLICT_TXID } })

    const result = await sweepMultisigReleaseReorgs()

    expect(result.requiresManualReview).toHaveLength(1)
    expect(mockRecord).toHaveBeenCalledWith(expect.objectContaining({ kind: 'AMBIGUOUS', txid: CONFLICT_TXID }))
  })

  it('explorer indexing lag: existence check 404s but outspend confirms the SAME txid actually spent it — converges without a spurious reorg record', async () => {
    mockEscrowFindMany.mockResolvedValue([escrowFixture()])
    mockListForEscrow.mockResolvedValue([confirmedEvidence()])
    mockChain({ tipHeight: 800_010, existence: { exists: false, confirmed: false }, outspend: { spent: true, txid: TXID } })

    const result = await sweepMultisigReleaseReorgs()

    expect(result.stillGood).toEqual(['escrow-1'])
    expect(result.requiresManualReview).toEqual([])
    expect(mockRecord).not.toHaveBeenCalled()
  })

  it('legacy escrow with no recorded funding vout — never guesses, fails closed as manual review, no outspend call attempted', async () => {
    mockEscrowFindMany.mockResolvedValue([escrowFixture({ txLockVout: null })])
    mockListForEscrow.mockResolvedValue([confirmedEvidence()])
    mockChain({ tipHeight: 800_010, existence: { exists: false, confirmed: false } })

    const result = await sweepMultisigReleaseReorgs()

    expect(result.requiresManualReview).toHaveLength(1)
    expect(fetchMock).not.toHaveBeenCalledWith(expect.stringContaining('/outspend/'))
    expect(mockRecord).not.toHaveBeenCalled()
  })

  it('buried deep enough (past the safety window) — skipped entirely, only the tip-height call is made', async () => {
    mockEscrowFindMany.mockResolvedValue([escrowFixture()])
    mockListForEscrow.mockResolvedValue([confirmedEvidence({ observedAtHeight: 700_000 })]) // 100_011 deep
    mockChain({ tipHeight: 800_010 })

    const result = await sweepMultisigReleaseReorgs()

    expect(result.buriedEnough).toEqual(['escrow-1'])
    expect(fetchMock).toHaveBeenCalledTimes(1)
  })

  // The false-broadcast case: Esplora's /status says 200 {confirmed:false} for a txid it does not have.
  it("a release the explorer no longer has leaves the pending bucket and goes to reconciliation", async () => {
    mockEscrowFindMany.mockResolvedValue([escrowFixture()])
    mockListForEscrow.mockResolvedValue([])
    mockChain({ tipHeight: 800_010, existence: { exists: false, confirmed: false }, confirmedStatus: { confirmed: false } })

    const result = await sweepMultisigReleaseReorgs()

    expect(result.stillPending).toEqual([])
    expect(result.requiresManualReview).toEqual([expect.objectContaining({ escrowId: 'escrow-1' })])
  })

  // Esplora keeps serving a transaction a reorg removed: /hex answers, /status says unconfirmed.
  it("a release the explorer still serves but no longer shows spending the funding is not pending", async () => {
    mockEscrowFindMany.mockResolvedValue([escrowFixture()])
    mockListForEscrow.mockResolvedValue([])
    mockChain({ tipHeight: 800_010, existence: { exists: true, confirmed: false }, outspend: { spent: true, txid: CONFLICT_TXID } })

    const result = await sweepMultisigReleaseReorgs()

    expect(result.stillPending).toEqual([])
    expect(result.requiresManualReview).toEqual([expect.objectContaining({ escrowId: 'escrow-1' })])
  })

  it('World E: explorer UNKNOWN (non-404 failure) — lands in failed, never coerced into "absent"', async () => {
    mockEscrowFindMany.mockResolvedValue([escrowFixture()])
    mockListForEscrow.mockResolvedValue([])
    fetchMock.mockImplementation((url: string) => {
      if (url.includes('/hex')) return Promise.resolve({ status: 503, ok: false })
      return Promise.resolve({ ok: true, json: async () => ({}) })
    })

    const result = await sweepMultisigReleaseReorgs()

    expect(result.failed).toHaveLength(1)
    expect(result.requiresManualReview).toEqual([])
  })

  it('an escrow that throws mid-sweep lands in failed, not silently dropped — and does not stop the rest of the batch', async () => {
    mockEscrowFindMany.mockResolvedValue([escrowFixture({ id: 'escrow-broken' }), escrowFixture({ id: 'escrow-ok' })])
    mockListForEscrow.mockImplementation(async (escrowId: string) => (escrowId === 'escrow-broken' ? Promise.reject(new Error('DB unavailable')) : []))
    mockChain({ tipHeight: 800_010, existence: { exists: true, confirmed: true }, confirmedStatus: { confirmed: true, block_height: 800_000 } })

    const result = await sweepMultisigReleaseReorgs()

    expect(result.failed).toEqual([{ escrowId: 'escrow-broken', error: 'DB unavailable' }])
    expect(result.observedBaseline).toEqual(['escrow-ok'])
  })
})

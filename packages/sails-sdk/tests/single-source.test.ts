import { GENESIS_HASH, judgeSingleSourceReading, MAX_TIP_AGE_MS, type SingleSourceReading } from '../src/modules/chain-readings'
import { readEsploraSource } from '../src/modules/esplora-reading'

const now = new Date('2026-01-01T12:00:00.000Z')
const hash = 'a'.repeat(64)
const reading = (over: Partial<SingleSourceReading> = {}): SingleSourceReading => ({
  genesisHash: GENESIS_HASH.mainnet!, tipHash: hash, tipHeight: 900_000, tipTimestamp: now.getTime() / 1000 - 300,
  hashAtTipHeight: hash, feeRateSatPerVb: 4, readAt: now, ...over,
})
const judge = (over: Partial<SingleSourceReading> = {}, network = 'mainnet', minTip?: number) => judgeSingleSourceReading(reading(over), network, now, minTip)

describe('judgeSingleSourceReading refusals', () => {
  it('accepts a coherent reading and uses its fee as the reference', () => {
    expect(judge()).toEqual({ ok: true, referenceFeeRate: 4, tipHeight: 900_000 })
  })

  it('refuses the wrong network, by genesis hash and not by name', () => {
    expect(judge({ genesisHash: GENESIS_HASH.testnet! })).toEqual({ ok: false, reason: 'source is on another network' })
    expect(judge({}, 'regtest')).toMatchObject({ ok: false, reason: 'source is on another network' })
    expect(judge({}, 'unknown-network')).toMatchObject({ ok: false })
  })

  it('refuses a tip hash that is not its own chain at that height', () => {
    expect(judge({ hashAtTipHeight: 'b'.repeat(64) })).toMatchObject({ ok: false, reason: expect.stringMatching(/own active chain/) })
    expect(judge({ tipHash: 'xyz', hashAtTipHeight: 'xyz' })).toMatchObject({ ok: false })
  })

  it('refuses a lagging source: an old tip block, or one below a block the wallet already knows', () => {
    expect(judge({ tipTimestamp: now.getTime() / 1000 - MAX_TIP_AGE_MS / 1000 - 1 })).toMatchObject({ ok: false, reason: expect.stringMatching(/too old/) })
    expect(judge({ tipTimestamp: now.getTime() / 1000 - MAX_TIP_AGE_MS / 1000 })).toMatchObject({ ok: true })
    expect(judge({ tipTimestamp: now.getTime() / 1000 + 3 * 3600 })).toMatchObject({ ok: false })
    expect(judge({}, 'mainnet', 900_001)).toMatchObject({ ok: false, reason: expect.stringMatching(/behind a block/) })
    expect(judge({}, 'mainnet', 900_000)).toMatchObject({ ok: true })
  })

  it('refuses a stale or undated read and unusable numbers', () => {
    expect(judge({ readAt: new Date(now.getTime() - 11 * 60_000) })).toMatchObject({ ok: false })
    expect(judge({ readAt: new Date('nope') })).toMatchObject({ ok: false })
    for (const feeRateSatPerVb of [0, -1, NaN, Infinity]) expect(judge({ feeRateSatPerVb })).toMatchObject({ ok: false, reason: 'no usable fee estimate' })
    expect(judge({ tipHeight: -1 })).toMatchObject({ ok: false })
  })
})

describe('readEsploraSource', () => {
  const answers: Record<string, string> = {
    '/block-height/0': GENESIS_HASH.mainnet!,
    '/blocks/tip/hash': hash,
    '/fee-estimates': JSON.stringify({ '1': 9, '3': 4, '6': 2 }),
    [`/block/${hash}`]: JSON.stringify({ id: hash, height: 900_000, timestamp: 1_700_000_000 }),
    '/block-height/900000': hash,
  }
  const serve = (override: Record<string, string | number | Error> = {}): typeof fetch =>
    (async (url: string) => {
      const path = String(url).replace('https://source.test', '')
      const answer = override[path] ?? answers[path]
      if (answer instanceof Error) throw answer
      if (typeof answer === 'number' || answer === undefined) return new Response('', { status: (answer as number) ?? 404 })
      return new Response(answer, { status: 200 })
    }) as typeof fetch
  const read = (override?: Record<string, string | number | Error>) => readEsploraSource('https://source.test', serve(override))

  it('assembles one reading from the documented endpoints, taking the 3-block fee', async () => {
    expect(await read()).toMatchObject({ genesisHash: GENESIS_HASH.mainnet, tipHash: hash, tipHeight: 900_000, tipTimestamp: 1_700_000_000, hashAtTipHeight: hash, feeRateSatPerVb: 4 })
  })

  it.each([
    ['network error', { '/blocks/tip/hash': new Error('offline') }],
    ['HTTP error', { '/fee-estimates': 503 }],
    ['rate limited', { '/block-height/0': 429 }],
    ['invalid JSON', { '/fee-estimates': 'not json' }],
    ['no 3-block estimate', { '/fee-estimates': JSON.stringify({ '6': 2 }) }],
    ['fee as text', { '/fee-estimates': JSON.stringify({ '3': '4' }) }],
    ['block without height', { [`/block/${hash}`]: JSON.stringify({ timestamp: 1 }) }],
    ['tip hash that is not a hash', { '/blocks/tip/hash': '../../tx', '/block/../../tx': JSON.stringify({ height: 900_000, timestamp: 1 }), '/block-height/900000': '../../tx' }],
    ['height unreadable', { '/block-height/900000': 500 }],
  ])('is null when the source is unavailable or malformed: %s', async (_name, override) => {
    expect(await read(override as Record<string, string | number | Error>)).toBeNull()
  })
})

/**
 * Reads one Esplora source for judgeSingleSourceReading(). Any failure (network, HTTP status, shape, time) is null, so
 * the caller signs nothing. The base URL is fixed by the release, never taken from the server or the person.
 */
import { FEE_TARGET_BLOCKS, type SingleSourceReading } from './chain-readings'

const READ_TIMEOUT_MS = 8_000

export async function readEsploraSource(baseUrl: string, fetchImpl: typeof fetch = fetch): Promise<SingleSourceReading | null> {
  const get = async (path: string): Promise<string> => {
    const res = await fetchImpl(`${baseUrl}${path}`, { signal: AbortSignal.timeout(READ_TIMEOUT_MS) })
    if (!res.ok) throw new Error(`${path} answered ${res.status}`)
    return (await res.text()).trim()
  }
  try {
    const [genesisHash, tipHash, fees] = await Promise.all([get('/block-height/0'), get('/blocks/tip/hash'), get('/fee-estimates')])
    // The hash goes into a request path, so only a hash shape may.
    if (!/^[0-9a-f]{64}$/.test(tipHash)) return null
    // Height and time come from the block the tip hash names, so the tip cannot move between two reads.
    const block = JSON.parse(await get(`/block/${tipHash}`)) as { height: unknown; timestamp: unknown }
    if (typeof block.height !== 'number' || typeof block.timestamp !== 'number') return null
    const hashAtTipHeight = await get(`/block-height/${block.height}`)
    const feeRateSatPerVb = (JSON.parse(fees) as Record<string, unknown>)[String(FEE_TARGET_BLOCKS)]
    if (typeof feeRateSatPerVb !== 'number') return null
    return { genesisHash, tipHash, tipHeight: block.height, tipTimestamp: block.timestamp, hashAtTipHeight, feeRateSatPerVb, readAt: new Date() }
  } catch {
    return null
  }
}

/**
 * Whether two chain sources the wallet read itself, a Bitcoin Core node of its own and an Esplora indexer, are good
 * enough to sign against. Pure: the caller does the reading. Anything missing, stale or in doubt means do not sign.
 * It says nothing about a particular deposit: the funding outpoint is checked separately.
 */
export interface NodeReading {
  /** `getblockchaininfo.chain`, mapped (`main` is `mainnet`). The explorer is tied to it by the tip hash. */
  network: string
  /** False while `initialblockdownload` is true. */
  synced: boolean
  /** The `blocks` that `estimatesmartfee` answered with, which can differ from the one asked. */
  targetBlocks: number
  /** `estimatesmartfee 3`, converted to sat/vB. */
  feeRateSatPerVb: number
  tipHeight: number
  /** `getblockhash <explorer tipHeight>`: the node's active-chain hash at the indexer's height. */
  hashAtExplorerTip: string
  readAt: Date
}

export interface ExplorerReading {
  /** `/fee-estimates`, target "3", in sat/vB. */
  feeRateSatPerVb: number
  tipHeight: number
  tipHash: string
  readAt: Date
}

export type ChainReadingsVerdict = { ok: true; referenceFeeRate: number } | { ok: false; reason: string }

export const FEE_TARGET_BLOCKS = 3
export const MAX_READING_AGE_MS = 10 * 60 * 1000
export const MAX_INDEXER_LAG_BLOCKS = 1

export function agreeChainReadings(node: NodeReading, explorer: ExplorerReading, network: string, now: Date): ChainReadingsVerdict {
  const refuse = (reason: string): ChainReadingsVerdict => ({ ok: false, reason })
  if (node.network !== network) return refuse('node is on another network')
  if (node.synced !== true) return refuse('node is not synced')
  if (node.targetBlocks !== FEE_TARGET_BLOCKS) return refuse('no estimate for the 3-block target')
  for (const r of [node, explorer]) {
    const age = now.getTime() - r.readAt.getTime()
    // Written so that an invalid date (NaN) fails too.
    if (!(age >= 0 && age <= MAX_READING_AGE_MS)) return refuse('stale or undated reading')
    if (!(Number.isFinite(r.feeRateSatPerVb) && r.feeRateSatPerVb > 0)) return refuse('no usable fee estimate')
    if (!(Number.isSafeInteger(r.tipHeight) && r.tipHeight >= 0)) return refuse('no usable tip height')
  }
  // An indexer ahead of the node cannot be confirmed by the node, so it is refused like one too far behind.
  const lag = node.tipHeight - explorer.tipHeight
  if (lag < 0 || lag > MAX_INDEXER_LAG_BLOCKS) return refuse(`indexer lag of ${lag} blocks`)
  const hash = /^[0-9a-f]{64}$/
  if (!hash.test(explorer.tipHash) || node.hashAtExplorerTip !== explorer.tipHash) return refuse('indexer tip is not on the node active chain')
  const low = Math.min(node.feeRateSatPerVb, explorer.feeRateSatPerVb)
  const high = Math.max(node.feeRateSatPerVb, explorer.feeRateSatPerVb)
  if (!(high <= 2 * low && high - low <= 3)) return refuse('fee estimates diverge')
  return { ok: true, referenceFeeRate: low }
}

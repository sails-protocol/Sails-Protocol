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

/**
 * One Esplora source the wallet read itself, and what a single source can and cannot show.
 * It shows: the network (hash of block 0), that its own tip hash is the hash it gives for that height, that the tip
 * block is recent, and a fee estimate for a 3-block target in sat/vB.
 * It does not show: that the source is honest or complete (nothing to compare against), how old its fee estimate is,
 * or how the estimate was made. The fee only sets the wallet's ceilings; it never decides where funds go.
 */
export interface SingleSourceReading {
  /** `/block-height/0`. */
  genesisHash: string
  /** `/blocks/tip/hash`, then `/block/:hash` for height and time. */
  tipHash: string
  tipHeight: number
  /** `/block/:hash` `timestamp`, unix seconds. */
  tipTimestamp: number
  /** `/block-height/:tipHeight`: what the source says is the active-chain block at its own tip height. */
  hashAtTipHeight: string
  /** `/fee-estimates`, key "3", sat/vB. */
  feeRateSatPerVb: number
  readAt: Date
}

export type SingleSourceVerdict = { ok: true; referenceFeeRate: number; tipHeight: number } | { ok: false; reason: string }

export const GENESIS_HASH: Readonly<Record<string, string>> = {
  mainnet: '000000000019d6689c085ae165831e934ff763ae46a2a6c172b3f1b60a8ce26f',
  testnet: '000000000933ea01ad0ee984209779baaec3ced90fa3f408719526f8d77f4943',
  signet: '00000008819873e925422c1ff0f99f7cc9bbb232af63a077a480a3633bee1ef6',
  regtest: '0f9188f13cb7b2c71f2a335e3a4fc328bf5beb436012afca590b1a11466e2206',
}
/** Blocks arrive every ten minutes on average; a tip older than this is a source that stopped following the chain. */
export const MAX_TIP_AGE_MS = 3 * 60 * 60 * 1000
/** Consensus lets a block be stamped up to two hours ahead of real time. */
export const MAX_TIP_AHEAD_MS = 2 * 60 * 60 * 1000

/** `minTipHeight`: the highest block the wallet already knows of (for example where its deposit confirmed). */
export function judgeSingleSourceReading(r: SingleSourceReading, network: string, now: Date, minTipHeight = 0): SingleSourceVerdict {
  const refuse = (reason: string): SingleSourceVerdict => ({ ok: false, reason })
  const genesis = GENESIS_HASH[network]
  if (!genesis || r.genesisHash !== genesis) return refuse('source is on another network')
  const age = now.getTime() - r.readAt.getTime()
  if (!(age >= 0 && age <= MAX_READING_AGE_MS)) return refuse('stale or undated reading')
  if (!(Number.isSafeInteger(r.tipHeight) && r.tipHeight >= 0)) return refuse('no usable tip height')
  const hash = /^[0-9a-f]{64}$/
  if (!hash.test(r.tipHash) || r.hashAtTipHeight !== r.tipHash) return refuse('source tip is not its own active chain at that height')
  const tipAge = now.getTime() - r.tipTimestamp * 1000
  if (!(tipAge <= MAX_TIP_AGE_MS && tipAge >= -MAX_TIP_AHEAD_MS)) return refuse('source tip block is too old')
  if (r.tipHeight < minTipHeight) return refuse('source is behind a block the wallet already knows')
  if (!(Number.isFinite(r.feeRateSatPerVb) && r.feeRateSatPerVb > 0)) return refuse('no usable fee estimate')
  return { ok: true, referenceFeeRate: r.feeRateSatPerVb, tipHeight: r.tipHeight }
}

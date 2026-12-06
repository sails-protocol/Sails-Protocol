/**
 * Signing gated by the wallet's two chain readings: agreeChainReadings() first, and only its agreed rate reaches
 * verifyAndSignWithinNetworkConditions(). A reading the caller could not get is passed as null and signs nothing.
 */
import { agreeChainReadings, type ExplorerReading, type NodeReading } from './chain-readings'
import { verifyAndSignWithinNetworkConditions, type MinerFeeConditions, type OperationalSigningResult } from './operational-fee'
import type { ExpectedSigningIntent } from './wallet-verification'

export interface ChainReadingsConditions extends Omit<MinerFeeConditions, 'referenceFeeRate'> {
  node: NodeReading | null
  explorer: ExplorerReading | null
}

export type ChainReadingsSigningResult =
  /** Nothing was signed. `reason` is technical text, not for the person. */
  | { status: 'readingsRefused'; reason: string }
  | OperationalSigningResult

export function verifyAndSignWithChainReadings(
  psbtBase64: string, expected: ExpectedSigningIntent, requiredSignersActual: string[], privateKey: Uint8Array,
  { node, explorer, ...conditions }: ChainReadingsConditions,
): ChainReadingsSigningResult {
  if (!node || !explorer) return { status: 'readingsRefused', reason: 'chain reading unavailable' }
  // The network is the signing intent's own, so a caller cannot judge the readings against another one.
  const verdict = agreeChainReadings(node, explorer, expected.network, new Date())
  if (!verdict.ok) return { status: 'readingsRefused', reason: verdict.reason }
  return verifyAndSignWithinNetworkConditions(
    psbtBase64, expected, requiredSignersActual, privateKey, { ...conditions, referenceFeeRate: verdict.referenceFeeRate })
}

/**
 * vByte estimate of a 2-of-3 P2WSH spend with `outputCount` outputs: the one formula the node's transaction
 * construction, its execution-cost bound and the external arbiter signer all use. Kept apart from
 * execution-cost-policy.ts (which reads the node's config) so the signer can import it without the node's config.
 */
export function estimatedVBytesForOutputCount(outputCount: number): number {
  return 11 + 110 + 43 * outputCount
}

/**
 * How a SPLIT ruling divides a pool between buyer and seller: the buyer gets floor(pool * buyerBps / 10000), the seller
 * the rest. One function for the node's round builder (multisig.provider.ts buildUnsignedSplit) and the external
 * arbiter signer's check, so the two can never disagree on the amounts.
 */
export function splitPool(pool: bigint, buyerBps: number): { buyer: bigint; seller: bigint } {
  if (!Number.isInteger(buyerBps) || buyerBps < 1 || buyerBps > 9999) throw new Error('splitPool: buyerBps must be an integer in [1, 9999]')
  const buyer = (pool * BigInt(buyerBps)) / 10000n
  return { buyer, seller: pool - buyer }
}

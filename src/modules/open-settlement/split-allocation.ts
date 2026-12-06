/**
 * How a SPLIT ruling divides a pool between buyer and seller: the buyer gets floor(pool * buyerBps / 10000), the seller
 * the rest. One function for the node's round builder (multisig.provider.ts buildUnsignedSplit) and the external
 * arbiter signer's check, so the two can never disagree on the amounts. Arithmetic only: each caller keeps its own buyerBps
 * validation (the round builder's dust rules, the signer's verified decision).
 */
export function splitPool(pool: bigint, buyerBps: number): { buyer: bigint; seller: bigint } {
  const buyer = (pool * BigInt(buyerBps)) / 10000n
  return { buyer, seller: pool - buyer }
}

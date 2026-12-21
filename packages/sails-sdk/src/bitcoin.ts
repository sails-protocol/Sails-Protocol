/**
 * Bitcoin escrow chain entry, '@satsails/p2p-trading-sdk/bitcoin': an app that signs Bitcoin escrows outside its page
 * calls registerBitcoinEscrowChain() once at startup, so checkEscrowSigningRequest() and verifyEscrowSigningResponse()
 * from the main entry accept the 'bitcoin' chain. Both entries share one build chunk, so they share one chain registry.
 */
export { registerBitcoinEscrowChain } from './modules/gen2-escrow-verifier'

/**
 * Workspace-internal Bitcoin escrow entry: the one implementation of the Gen-2 escrow policy, for the node in this
 * monorepo. Never part of the published package: it is not reachable from src/index.ts (tsup's only entry) and the
 * package exports only '.'. tests/workspace-bitcoin-entry.test.ts keeps it that way.
 */
export {
  GEN2_POLICY_TEMPLATE,
  buildGen2Policy,
  gen2AccountKeyId,
  verifyGen2Policy,
  gen2EscrowFromPolicy,
  deviceAddressMatchesGen2Escrow,
  gen2PossessionMessage,
  gen2PossessionRequest,
  verifyGen2KeyPossession,
  gen2TapleafHash,
  gen2DestinationMessage,
  gen2DestinationRequest,
  verifyGen2Destination,
  type Gen2DestinationFields,
  gen2PublicPolicy,
  gen2PublicPolicyFromKeys,
  verifyGen2PublicPolicy,
  gen2ProofPsbt,
  type Gen2PublicPolicy,
  descriptorChecksum,
  type Gen2Role,
  type Gen2PolicyKeys,
  type Gen2Policy,
  type Gen2Escrow,
  type Gen2PolicyCheck,
  type Gen2PossessionFields,
  type ConsumeGen2PossessionChallenge,
} from './modules/gen2-escrow'
export {
  gen2SpendPsbt,
  gen2SpendFee,
  gen2SpendSummary,
  GEN2_MAX_FEE_RATE_SAT_PER_VB,
  GEN2_MAX_FEE_PROPORTION_BPS,
  checkGen2SignedPsbt,
  finalizeGen2Psbt,
  type Gen2SpendPath,
  type Gen2Funded,
  type Gen2KeyOrigin,
  type Gen2SpendRequest,
  type Gen2SignedCheck,
  type Gen2SpendSummary,
  gen2PublicSpendSummary,
  type Gen2PublicSpendSummary,
} from './modules/gen2-spend'
export {
  bitcoinEscrowVerifier,
  registerBitcoinEscrowChain,
  gen2SpendRequestSummary,
  type Gen2SpendPayloadV1,
  type Gen2SignedPayloadV1,
} from './modules/gen2-escrow-verifier'

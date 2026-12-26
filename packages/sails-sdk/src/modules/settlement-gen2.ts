/**
 * Calls for a policy escrow's set-up and spend, behind `settlement.gen2` (each needs a session). Every name a caller
 * sees is declared in this one file. The node builds each signer request; these calls only fetch it and send back
 * what the participant's signer answered.
 */
import type { SailsTransport } from "../transport";
import type { AuthorityDecisionInput } from "./settlement";
import type { EscrowSigningRequest } from "./escrow-signing";

export type PolicyEscrowRole = "BUYER" | "SELLER" | "ARBITER_1" | "ARBITER_2" | "ARBITER_3";
export type PolicyEscrowPartyRole = "BUYER" | "SELLER";
export type PolicyEscrowSpendKind = "RELEASE" | "REFUND";

/**
 * Chain fields the node sends with a step (transaction, outputs, amounts, fees): the chain's own module and the
 * participant's signer read them; the common flow carries them as they are.
 */
export interface ChainFields {
  readonly [field: string]: unknown;
}

/** What the participant's signer returned (the signing response's payload), sent on to the node unread. */
export type SignerAnswer = ChainFields;

/** A request for the participant's signer, and who it is for. */
export interface PolicyEscrowSignerRequest {
  escrowId: string;
  role: PolicyEscrowRole;
  request: EscrowSigningRequest;
}

/** A signer request that carries the escrow's policy, and so its address. */
export interface PolicyConfirmationRequest extends PolicyEscrowSignerRequest {
  /**
   * True when the trade is cancelled: do not show the escrow address as a place to deposit and send nothing to it. The step
   * is still answered, to record and refund a deposit already sent. Absent on nodes older than this field.
   */
  tradeCancelled?: boolean;
}

export interface KeyRound extends PolicyEscrowSignerRequest {
  network: string;
  challenges: [string, string];
  expiresInSeconds: number;
}

export interface PossessionRequest extends PolicyConfirmationRequest {
  challenge: string;
  expiresInSeconds: number;
}

/** The payout address request for the funded deposit; the deposit's own fields are chain fields. */
export interface DestinationRequest extends ChainFields {
  escrowId: string;
  role: PolicyEscrowPartyRole;
  address: string;
  request: EscrowSigningRequest;
}

export interface DepositTransaction extends ChainFields {
  escrowId: string;
}

export interface SpendSelection {
  kind?: PolicyEscrowSpendKind;
  cooperative?: boolean;
}

export interface SpendRequest extends ChainFields {
  escrowId: string;
  kind: PolicyEscrowSpendKind;
  decision: { payload: AuthorityDecisionInput; signature: string; arbiterRef: string } | null;
  /** The same spend as a request for the caller's signer; null until the payee has signed its payout address. */
  request: EscrowSigningRequest | null;
}

/** Where the spend stands after a signature: still collecting, sent, seen by the explorer, or the escrow moved. */
export interface SpendSubmission {
  escrowId: string;
  txid: string;
  path: string;
  complete: boolean;
  signers?: PolicyEscrowRole[];
  sent?: boolean;
  seen?: boolean;
  confirmations?: number;
  status?: string;
}

const stepPath = (escrowId: string, step: string): string => `/v1/settlement/gen2/escrows/${escrowId}/${step}`;

export class SailsSettlementGen2Calls {
  constructor(private readonly transport: SailsTransport) {}

  /** Opens a key registration round for a role: the signer answers with its own two leaf keys and their proofs. */
  async keyRound(escrowId: string, role: PolicyEscrowRole): Promise<KeyRound> {
    return this.transport.post<KeyRound>(stepPath(escrowId, "leaf-key-round"), { role }, true);
  }

  /** Sends the signer's answer to the round it was given (the round's role and challenges travel with it). */
  async answerKeyRound(escrowId: string, round: Pick<KeyRound, "role" | "challenges">, answer: SignerAnswer): Promise<{ escrowId: string; role: PolicyEscrowRole; policyBuilt: boolean }> {
    return this.transport.post(stepPath(escrowId, "leaf-key-round/answer"), { ...answer, role: round.role, challenges: round.challenges }, true);
  }

  /** Opens a key possession proof for a role on the built escrow (single use). */
  async possessionRequest(escrowId: string, role: PolicyEscrowRole): Promise<PossessionRequest> {
    return this.transport.post<PossessionRequest>(stepPath(escrowId, "possession-challenge"), { role }, true);
  }

  /** Sends the signer's possession proof for the challenge it was issued. */
  async proveKeyPossession(escrowId: string, proof: { role: PolicyEscrowRole; challenge: string }, answer: SignerAnswer): Promise<{ escrowId: string; role: PolicyEscrowRole; verified: boolean }> {
    return this.transport.post(stepPath(escrowId, "possession"), { ...answer, role: proof.role, challenge: proof.challenge }, true);
  }

  /** The request the caller's signer answers to authorize its payout address for the funded deposit. */
  async destinationRequest(escrowId: string, destination: { role: PolicyEscrowPartyRole; address: string }): Promise<DestinationRequest> {
    return this.transport.post<DestinationRequest>(stepPath(escrowId, "destination-request"), destination, true);
  }

  /** Sends the signer's payout address authorization; once recorded it cannot be changed. */
  async authorizeDestination(escrowId: string, destination: { role: PolicyEscrowPartyRole; address: string }, answer: SignerAnswer): Promise<ChainFields & { escrowId: string; role: PolicyEscrowPartyRole; address: string; authorized: boolean }> {
    return this.transport.post(stepPath(escrowId, "destination"), { ...answer, role: destination.role, address: destination.address }, true);
  }

  /** The request the caller's signer answers to confirm the escrow address built from its keys. */
  async policyConfirmationRequest(escrowId: string): Promise<PolicyConfirmationRequest> {
    return this.transport.get<PolicyConfirmationRequest>(stepPath(escrowId, "policy-confirmation-request"), undefined, true);
  }

  /** Sends the public checksum the caller's signer returned for the escrow address. */
  async confirmPolicy(escrowId: string, role: PolicyEscrowPartyRole, answer: SignerAnswer): Promise<{ escrowId: string; role: PolicyEscrowPartyRole; confirmed: boolean }> {
    return this.transport.post(stepPath(escrowId, "descriptor-confirmation"), { ...answer, role }, true);
  }

  /** The request the caller's signer answers to record the deposit and write its recovery file. */
  async depositRecordRequest(escrowId: string): Promise<PolicyEscrowSignerRequest> {
    return this.transport.get<PolicyEscrowSignerRequest>(stepPath(escrowId, "deposit-record-request"), undefined, true);
  }

  /**
   * Sends the caller's signer answer to the deposit record request once it generated the recovery file. The node records
   * only that it was generated (never the file, never that it was saved); nothing waits for it. Repeating is harmless.
   */
  async recordRecoveryFile(escrowId: string, role: PolicyEscrowPartyRole, answer: SignerAnswer): Promise<{ escrowId: string; role: PolicyEscrowPartyRole; recoveryFile: "generated"; created: boolean }> {
    return this.transport.post(stepPath(escrowId, "recovery-file"), { ...answer, role }, true);
  }

  /** The recorded deposit's transaction (not a proof that it is confirmed). */
  async depositTransaction(escrowId: string): Promise<DepositTransaction> {
    return this.transport.get<DepositTransaction>(stepPath(escrowId, "deposit-tx"), undefined, true);
  }

  /** The recorded unsigned spend the caller's signer signs, with what it must check. */
  async spendRequest(escrowId: string, selection: SpendSelection = {}): Promise<SpendRequest> {
    return this.transport.post<SpendRequest>(stepPath(escrowId, "spend-request"), selection, true);
  }

  /** Sends the caller's signed spend; the node sends the transaction once enough signatures are in. */
  async submitSpend(escrowId: string, answer: SignerAnswer, selection: SpendSelection = {}): Promise<SpendSubmission> {
    return this.transport.post<SpendSubmission>(stepPath(escrowId, "spend-signature"), { ...answer, ...selection }, true);
  }
}

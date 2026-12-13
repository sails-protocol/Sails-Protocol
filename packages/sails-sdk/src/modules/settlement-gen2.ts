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

/** A request for the participant's signer, and who it is for. */
export interface PolicyEscrowSignerRequest {
  escrowId: string;
  role: PolicyEscrowRole;
  request: EscrowSigningRequest;
}

export interface KeyRound extends PolicyEscrowSignerRequest {
  network: string;
  challenges: [string, string];
  expiresInSeconds: number;
}

export interface KeyRoundAnswer {
  role: PolicyEscrowRole;
  challenges: [string, string];
  keys: [string, string];
  signatures: [string, string];
}

export interface DepositTransaction {
  escrowId: string;
  funded: { txid: string; vout: number };
  txHex: string;
}

export interface SpendSelection {
  kind?: PolicyEscrowSpendKind;
  cooperative?: boolean;
}

export interface SpendRequest {
  escrowId: string;
  kind: PolicyEscrowSpendKind;
  path: string;
  txid: string;
  psbt: string;
  funded: { txid: string; vout: number; amountSats: string };
  destination: { role: PolicyEscrowPartyRole; address: string; amountSats: string; signature: string | null };
  feeSats: string;
  maxFeeRateSatPerVb: number;
  maxFeeProportionBps?: number;
  decision: { payload: AuthorityDecisionInput; signature: string; arbiterRef: string } | null;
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

export class SailsSettlementGen2Calls {
  constructor(private readonly transport: SailsTransport) {}

  private path(escrowId: string, step: string): string {
    return `/v1/settlement/gen2/escrows/${escrowId}/${step}`;
  }

  /** Opens a key registration round for a role: the signer answers with its own two leaf keys and their proofs. */
  async keyRound(escrowId: string, role: PolicyEscrowRole): Promise<KeyRound> {
    return this.transport.post<KeyRound>(this.path(escrowId, "leaf-key-round"), { role }, true);
  }

  async answerKeyRound(escrowId: string, answer: KeyRoundAnswer): Promise<{ escrowId: string; role: PolicyEscrowRole; policyBuilt: boolean }> {
    return this.transport.post(this.path(escrowId, "leaf-key-round/answer"), answer, true);
  }

  /** The request the caller's signer answers to confirm the escrow address built from its keys. */
  async policyConfirmationRequest(escrowId: string): Promise<PolicyEscrowSignerRequest> {
    return this.transport.get<PolicyEscrowSignerRequest>(this.path(escrowId, "policy-confirmation-request"), undefined, true);
  }

  /** Sends the public checksum the caller's signer returned for the escrow address. */
  async confirmPolicy(escrowId: string, answer: { role: PolicyEscrowPartyRole; publicDescriptorChecksum: string }): Promise<{ escrowId: string; role: PolicyEscrowPartyRole; confirmed: boolean }> {
    return this.transport.post(this.path(escrowId, "descriptor-confirmation"), answer, true);
  }

  /** The request the caller's signer answers to record the deposit and write its recovery file. */
  async depositRecordRequest(escrowId: string): Promise<PolicyEscrowSignerRequest> {
    return this.transport.get<PolicyEscrowSignerRequest>(this.path(escrowId, "deposit-record-request"), undefined, true);
  }

  /** The recorded deposit's transaction (not a proof that it is confirmed). */
  async depositTransaction(escrowId: string): Promise<DepositTransaction> {
    return this.transport.get<DepositTransaction>(this.path(escrowId, "deposit-tx"), undefined, true);
  }

  /** The recorded unsigned spend the caller's signer signs, with what it must check. */
  async spendRequest(escrowId: string, selection: SpendSelection = {}): Promise<SpendRequest> {
    return this.transport.post<SpendRequest>(this.path(escrowId, "spend-request"), selection, true);
  }

  /** Sends the caller's signed spend; the node sends the transaction once enough signatures are in. */
  async submitSpend(escrowId: string, psbt: string, selection: SpendSelection = {}): Promise<SpendSubmission> {
    return this.transport.post<SpendSubmission>(this.path(escrowId, "spend-signature"), { ...selection, psbt }, true);
  }
}

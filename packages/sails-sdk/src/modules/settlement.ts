/**
 * @satsails/p2p-trading-sdk — Sails OpenSettlement module (verified against
 * src/modules/open-settlement/settlement.routes.ts directly).
 *
 * SDK_GUIDE.md marks this namespace "advanced/direct use" — the six-verb
 * Intent facade's releaseAsset()/dispute() is the path most applications
 * should reach for first, and both are now genuinely implemented there
 * (intent-facade.ts, since RFC-018's Intent → Trade → Escrow link,
 * 2026-07-20). Only `negotiate` still throws SailsNotImplementedError
 * (see intent-facade.ts's own header for why: a shape mismatch against a
 * stateful WebSocketChannel, not a missing backend route). The methods
 * below remain the real, working advanced path for callers operating on
 * `escrowId` directly, exactly like the server route does.
 */
import type { SailsTransport } from "../transport";
import { SailsValidationError } from "../errors";
import type { WalletAdapter } from "../wallet-adapter";
import { sha256 } from "@noble/hashes/sha2.js";
import { bytesToHex, utf8ToBytes } from "../encoding";
import { SailsSettlementGen2Calls } from "./settlement-gen2";
// Missão 11 Fase 9.1 §4/§5 — re-exported (not just imported) so a caller
// depending only on @satsails/p2p-trading-sdk can declare the real
// capability profile this SDK's own escrow-key-derivation.ts/
// wallet-verification.ts modules implement, without also needing a direct
// @satsails/p2p-schemas dependency of their own.
export { MULTISIG_CAPABILITY_PROFILE_V1 } from "@satsails/p2p-schemas";
import type {
  AssetType,
  Dispute,
  DisputeRuling,
  Escrow,
  EscrowPendingTransaction,
  EscrowType,
  PaginatedDisputes,
} from "../types";

/**
 * Missão 13 Fase 2 — INV-12 (`docs/PROTOCOL_INVARIANTS.md`) closure. The
 * server (`src/modules/open-settlement/dispute.service.ts`'s
 * `resolveDispute()`) now REQUIRES a signed authority decision before it
 * will execute any dispute ruling — a caller who is genuinely the
 * assigned arbiter but supplies no valid signature is refused, never
 * falling back to trusting the bare (disputeId, ruling) request body.
 * `resolveDispute()` below builds and signs this artifact for the caller
 * automatically; these exports exist for advanced callers who need to
 * construct or inspect the artifact directly (e.g. an offline signing
 * flow, or displaying exactly what is about to be signed before the
 * caller's wallet prompts them).
 *
 * `canonicalizeAuthorityDecision()`/`hashAuthorityDecision()` mirror
 * `src/modules/open-settlement/arbitration-authority.ts`'s server-side
 * implementation byte-for-byte — the server independently recomputes this
 * exact digest and verifies the signature against it, so any drift
 * between the two would silently break every real resolveDispute() call.
 * Cross-checked directly against the server module by
 * `tests/arbitrationAuthoritySdkParity.test.ts`.
 */
export type AuthorityDecisionOutcome = "RELEASE" | "REFUND" | "SPLIT";

export interface AuthorityDecisionInput {
  disputeId: string;
  escrowId: string;
  appealRound: number;
  authorityId: string;
  outcome: AuthorityDecisionOutcome;
  buyerBps: number | null;
  issuedAt: string; // ISO 8601
  /** Version 2: the decision names the escrow's funding outpoint ("txid:vout", lowercase); issuedAt must be canonical (toISOString()). Required by escrows created with party-signed payout destinations. */
  version?: 2;
  outpoint?: string;
}

const AUTHORITY_DECISION_DOMAIN = "SAILS_AUTHORITY_DECISION_V1";
const AUTHORITY_DECISION_VERSION = 1;
const AUTHORITY_DECISION_DOMAIN_V2 = "SAILS_AUTHORITY_DECISION_V2";
const OUTPOINT = /^[0-9a-f]{64}:(0|[1-9][0-9]{0,9})$/;

export function canonicalizeAuthorityDecision(payload: AuthorityDecisionInput): string {
  const v2 = payload.version === 2;
  if (v2) {
    if (typeof payload.outpoint !== "string" || !OUTPOINT.test(payload.outpoint)) {
      throw new SailsValidationError("Authority decision v2 requires the funding outpoint as lowercase txid:vout");
    }
    if (Number.isNaN(Date.parse(payload.issuedAt)) || new Date(payload.issuedAt).toISOString() !== payload.issuedAt) {
      throw new SailsValidationError("Authority decision v2 requires issuedAt in canonical form (YYYY-MM-DDTHH:mm:ss.sssZ)");
    }
  } else if (payload.version !== undefined || payload.outpoint !== undefined) {
    throw new SailsValidationError("Authority decision: an outpoint is only part of a version 2 decision");
  }
  if (payload.outcome === "SPLIT") {
    if (
      payload.buyerBps === null ||
      !Number.isInteger(payload.buyerBps) ||
      payload.buyerBps < 1 ||
      payload.buyerBps > 9999
    ) {
      throw new SailsValidationError(
        "Authority decision for SPLIT requires an integer buyerBps between 1 and 9999",
      );
    }
  } else if (payload.buyerBps !== null) {
    throw new SailsValidationError(
      `Authority decision for ${payload.outcome} must not carry a buyerBps`,
    );
  }
  return [
    v2 ? AUTHORITY_DECISION_DOMAIN_V2 : AUTHORITY_DECISION_DOMAIN,
    v2 ? "2" : String(AUTHORITY_DECISION_VERSION),
    payload.disputeId,
    payload.escrowId,
    String(payload.appealRound),
    payload.authorityId,
    payload.outcome,
    payload.buyerBps === null ? "" : String(payload.buyerBps),
    payload.issuedAt,
    ...(v2 ? [payload.outpoint as string] : []),
  ].join("|");
}

/** The raw 32-byte sha256 digest a wallet actually signs — never the hex string's own bytes. */
export function hashAuthorityDecision(payload: AuthorityDecisionInput): Uint8Array {
  return sha256(utf8ToBytes(canonicalizeAuthorityDecision(payload)));
}

/**
 * M10 SDK Adapter — the frozen four-state condition vocabulary
 * (`packages/sails-core/src/condition-result.ts`, internal/unpublished).
 * This is a structural, string-for-string mirror declared here in the
 * public SDK — never an import of `@sails/core` itself, which remains
 * internal and unpublished (docs/CORE_IMPLEMENTATION_ARCHITECTURE.md
 * §18). The wire format crossing HTTP is just these four strings, so
 * this type faithfully represents what the server actually returns
 * without creating any dependency on the Core package.
 */
export type ConditionResult = "SATISFIED" | "NOT_YET_SATISFIED" | "UNSATISFIABLE" | "UNKNOWN";

export interface SemanticIdentity {
  name: string;
  version: string;
}

/** ArbitrationOutcomeContent + destinations, field-complete — see economic-outcome.ts server-side. */
export interface DisputeRulingOutcome {
  ruling: AuthorityDecisionOutcome;
  totalUnits: string;
  asset: string;
  allocations: { beneficiary: string; basisPoints: number }[];
  remainderBeneficiary: string;
  destinations: { beneficiary: string; destination: string }[];
}

export interface DisputeRulingAttribution {
  actor: string;
  /** Hex-encoded raw signature — the same value canonicalizeAuthorityDecision()/hashAuthorityDecision() produce the signable digest for. Preserved (not hidden) so a caller can independently re-verify it — see this module's own resolveDisputeWithWallet(). */
  signatureHex: string;
  resolvedIdentityReference: string | null;
}

/**
 * M10 SDK Adapter — the historical semantic record for one dispute's
 * specific appeal round, as Core's own frozen evaluators actually
 * authorized it. See SailsSettlementModule.getSemanticRecord()'s own
 * header comment for the full contract.
 */
export interface DisputeRulingSemanticRecord {
  disputeId: string;
  escrowId: string;
  appealRound: number;
  rulesetIdentity: SemanticIdentity;
  evaluatorIdentity: SemanticIdentity;
  profileIdentity: SemanticIdentity;
  conditionResult: ConditionResult;
  attribution: DisputeRulingAttribution | null;
  outcome: DisputeRulingOutcome | null;
}

/**
 * BACKLOG.md's own "Participant payout address" gap, closed 2026-08-04 —
 * see the server's payout-address.service.ts for the full rationale. One
 * row per (participant, asset); a BTC address and an EVM address for the
 * same participant are unrelated values, not one field.
 */
export interface PayoutAddress {
  id: string;
  participantId: string;
  asset: AssetType;
  address: string;
  createdAt: string;
  updatedAt: string;
}

/**
 * Missão 11 Fase 9.3.4 — the shape `getPayoutAddress()` actually
 * returns. Deliberately NOT `PayoutAddress` — the full row (including
 * `id`/`createdAt`/`updatedAt`) is never returned by either method now:
 * `setPayoutAddress()` and `getPayoutAddress()` are both authenticated
 * and self-referential (the caller can only act on/read their own
 * registered address — F-06, System Coherence & Integration Audit,
 * 2026-09-13, corrected `getPayoutAddress()` from a public, no-session
 * lookup to this same self-scoped shape). This projection returns only
 * participantId/asset (the lookup keys) and address (the committed
 * payout destination) — never internal bookkeeping, per INV-OP-10's
 * minimum-necessary-disclosure rule, independent of the auth question.
 * See `src/modules/open-settlement/payout-address.service.ts`'s
 * `PublicPayoutAddressView` (the server-side source of this shape).
 */
export interface PublicPayoutAddress {
  participantId: string;
  asset: AssetType;
  address: string;
}

/**
 * GET /v1/settlement/escrow/:id/deposits — the deposits seen at a MULTISIG escrow's address, classified against the
 * server's own expected value (`expectedSats`, never recalculated by the client). Read-only. `source.available: false`
 * means the explorer could not be read, never "no deposits". Only the escrow status FUNDS_LOCKED means funded.
 */
/** One line of the caller's own fee entitlements. `txid` and `confirmations.current` are null until a payout is sent. */
export interface FeeStatementEntry {
  id: string;
  date: string;
  type: 'ALLOCATION' | 'REVERSAL';
  /** Signed, in the asset's smallest unit (satoshis for BTC); may be fractional. */
  amount: string;
  nativeDecimals: number;
  asset: string;
  network: string | null;
  status: 'RECEIVABLE' | 'REVERSED' | 'UNDER_REVIEW';
  origin: { rail: string; feeObligationId: string };
  txid: string | null;
  confirmations: { current: number | null; required: number | null };
  batch: { id: string; total: string } | null;
}

/** `NO_RECIPIENT`: no distribution recipient is registered for the caller. The statement is unavailable, not zero. */
export type FeeStatement =
  | { state: 'OK'; entries: FeeStatementEntry[]; limit: number; offset: number }
  | { state: 'NO_RECIPIENT'; entries: null; limit: number; offset: number };

export interface EscrowDeposits {
  source: { available: boolean; checkedAt: string };
  expectedSats: number;
  requiredConfirmations: number;
  deposits: Array<{
    txid: string;
    vout: number;
    sats: number;
    confirmations: number;
    classification: "BOUND" | "EXACT_CANDIDATE" | "AMOUNT_MISMATCH" | "CLAIMED_BY_OTHER_ESCROW";
    returnable: "NOT_APPLICABLE" | "KEY_CONTROL_PROOF_REQUIRED" | "RESOLUTION_ONLY";
    returnRequest: null;
    review: null;
  }>;
}

/** A participant's next action on a two-of-three-plus-arbiters escrow, as GET …/steps reports it. */
export type EscrowNextStep =
  | "register-key" | "prove-possession" | "wait-for-other-keys" | "confirm-descriptor" | "wait-for-funding" | "bind-deposit"
  | "authorize-destination" | "wait-for-other-destination" | "mark-payment" | "wait-for-payment" | "request-spend" | "sign-spend" | "wait-for-spend" | "wait-for-confirmations" | "done";

/** One spend plan the caller's role signs: its kind, the path it takes and its transaction id. */
export interface EscrowStepPlan {
  kind: string;
  path: string;
  txid: string;
}

/** Where each of the caller's roles stands (read-only; parties and arbiters see only their own roles). */
export interface EscrowStepsView {
  escrowId: string;
  status: string;
  policyReady: boolean;
  /** Where to deposit, once every role proved its key and both parties confirmed the descriptor; null before. `amount` is a decimal string in `asset` units. */
  deposit: { address: string; amount: string; asset: string } | null;
  /**
   * Why the node holds the deposit address back now (then `deposit` is null), before anyone is asked to send: its
   * code (FUNDING_CLOSED, TRADE_CANCELLED, GEN2_FEE_TOO_HIGH_FOR_AMOUNT, GEN2_FEE_RATE_ABOVE_CAP, GEN2_FEE_ESTIMATE_UNAVAILABLE, GEN2_FEE_ESTIMATE_STALE)
   * and the node's figures. Null when the address may be shown, or once a deposit is bound or seen.
   */
  depositRefusal?: { code: string; details: unknown } | null;
  /** Confirmed outputs at the deposit address none of which is the exact escrow amount (sats as strings); not offered for binding. */
  depositMismatch?: { expectedSats: string; seenSats: string[] } | null;
  /** Before the deposit is bound: "detected" (an output of exactly the escrow amount, not yet confirmed), "confirmed" (confirmed, not yet bound), or null. */
  depositObserved?: "detected" | "confirmed" | null;
  /**
   * True when the node could not read the deposit address now, before a deposit is bound: `depositObserved` and
   * `depositMismatch` are then empty because nothing was read, not because nothing is there. Do not show the address or
   * say "no deposit" meanwhile. Absent on nodes older than this field.
   */
  depositCheckUnavailable?: boolean;
  funded: { txid: string; vout: number } | null;
  /**
   * The complete spend recorded for this escrow. `seen`: the network shows the deposit spent by exactly this txid; only
   * then may a screen say "sent". `unavailable`: the network could not be read, which proves neither that it was sent
   * nor that it was not. Both are absent on nodes older than this field.
   */
  spend: { txid: string; seen?: boolean; unavailable?: boolean } | null;
  roles: Array<{
    role: string;
    keyRegistered: boolean;
    possessionVerified: boolean;
    /** Parties only. */
    descriptorConfirmed?: boolean;
    /** Parties only: whether the role's signer reported it generated the recovery file. Never that the person saved it; nothing waits for it. */
    recoveryFile?: "not-generated" | "generated";
    /** Parties only. */
    destination?: { address: string; funded: { txid: string; vout: number } } | null;
    signed: EscrowStepPlan[];
    pending: EscrowStepPlan[];
    next: EscrowNextStep;
  }>;
  /** The deposit's confirmations as the explorer sees them now; null = no deposit recorded. A null count = no reading. */
  /** state: 'confirmed' (in a block), 'unconfirmed' (mempool), 'missing' (a successful read no longer knows the bound deposit), 'unknown' (the read failed). No state authorizes a new spend or a resend. */
  depositChain: { confirmations: number | null; required: number; state?: 'confirmed' | 'unconfirmed' | 'missing' | 'unknown' } | null;
  /** The single release field. 'confirmed' = at least `required` confirmations. A null count = no reading; a reorg can lower it. 'broadcast' means the complete spend is RECORDED for sending, never that it is on the network: for that, read `spend.seen`. */
  release: {
    state: "not-broadcast" | "broadcast" | "confirmed";
    txid: string | null;
    confirmations: number | null;
    required: number;
  };
  /**
   * Before the plan of a due spend exists (the release once the payment is marked, or a ruling's spend): whether its
   * network fee fits the limits now. `state` is "ok" or the refusal code the spend request would return;
   * `nothingSent` is set only when the node confirms no transaction of this escrow was sent. `chain` holds the
   * chain's own figures. Null when no spend is due, or its plan or a spend is already recorded.
   */
  spendFee?: { kind: string; path: string; state: string; nothingSent?: true; chain: Record<string, unknown> } | null;
  /**
   * The plan of the spend due now and who still signs it, as roles and counts only (no key, address or signature).
   * `signedBy`: roles whose signature the node checked on this plan; `awaitingParties`: the leaf's parties not yet
   * signed; `operatorsNeeded`: operator signatures still missing on a ruling's path (2 of 3), 0 on the cooperative one.
   * Null while no plan of the due spend is recorded, and once a spend was sent (then see `spend` and `release`).
   * Before the plan exists, the role that asks for it has `next: "request-spend"`.
   */
  spendSigning?: { kind: string; path: string; txid: string; signedBy: string[]; awaitingParties: string[]; operatorsNeeded: number } | null;
  /**
   * Who already signed the cooperative refund of this deposit, as roles only (no signature or transaction): shown to the
   * two parties while the refund can still happen (FUNDS_LOCKED, EXPIRED or DISPUTED, nothing sent). Null for anyone
   * else, before its plan exists, and for a plan of another deposit output.
   */
  refundSigning?: { kind: 'REFUND'; path: 'BILATERAL'; txid: string; signedBy: ('BUYER' | 'SELLER')[]; awaitingParties: ('BUYER' | 'SELLER')[] } | null;
  /**
   * The window both parties signed in the trade terms (version 3), derived by the node: it starts at the later of the
   * two payout-address authorizations for the bound deposit and lasts `windowMinutes`. Null without V3 terms or before
   * both authorizations. Its end moves no BTC and never closes the dispute; it only changes what `allowed` says. The node
   * never reads the payment between the parties: only its mark.
   */
  deadlines?: { windowMinutes: number; windowStartsAt: string; windowEndsAt: string; windowOpen: boolean } | null;
  /**
   * What the node allows now. `canPay`: pay outside the escrow now (never with a refund signature recorded, uncertain
   * funding or a closed window). `canRequestRefund` / `canSignRefund`: the seller's cooperative refund, not while the
   * window is open unless the buyer already signed it (the node refuses that signature with GEN2_PAYMENT_WINDOW_OPEN).
   */
  allowed?: { canPay: boolean; canMark: boolean; canRequestRefund: boolean; canSignRefund: boolean; canDispute: boolean };
}

/** The smallest amount the node accepts for a new escrow of `asset` now, or why it cannot say. */
export interface EscrowMinimumAmount {
  asset: string;
  /** "ok" with `minAmount`; otherwise "fee-rate-above-cap", "no-estimate" or "stale-estimate", and `minAmount` is null. */
  state: "ok" | "fee-rate-above-cap" | "no-estimate" | "stale-estimate";
  /** Decimal string in `asset` units. The node checks it again when an offer is published and before a deposit address is issued. */
  minAmount: string | null;
  /** When the node last read the network fee estimate successfully (null with none): it bounds the age of the data on the node, not when the estimate was computed. */
  fetchedAt: string | null;
  /** The last moment the node still uses that reading (null with none); past it the node refuses until a new reading. */
  validUntil: string | null;
  /** The node's own clock now. */
  serverTime: string;
  /** The chain's own figures behind the minimum. */
  chain: Record<string, unknown>;
}

export interface ReleaseApproval {
  id: string;
  escrowId: string;
  approverId: string;
  approvedAt: string;
}

export interface ReleaseApprovalsResult {
  approvals: ReleaseApproval[];
  readyToRelease: boolean;
}

// F5 (docs/TECHNICAL_DEBT_AUDIT.md #52) — the canonical escrow-creation
// structural contract, shared with the backend
// (src/modules/open-settlement/escrow.service.ts, settlement.routes.ts's
// createEscrowSchema), all three of which now import the SAME
// type/enum-value source instead of each redeclaring their own copy.
// See packages/sails-p2p-schemas/src/escrow.ts for the full rationale
// and scope.
export type { CreateEscrowInput } from "@satsails/p2p-schemas";
import type { CreateEscrowInput } from "@satsails/p2p-schemas";

/**
 * SAFE_GUARD_EVM's real bundle shape (server-side `SafeGuardBundle`,
 * `safe-guard-evm.provider.ts`) — every other escrow type's
 * `unsignedPsbtBase64` is genuinely opaque to this SDK (the server never
 * inspects it either, per that file's own comment), but SAFE_GUARD_EVM's
 * `guardDeployment` is the one piece a caller structurally cannot get
 * anywhere else: deploying `SailsEscrowSafe` needs no trade-party
 * signature at all (its constructor args are immutable and fixed by the
 * time this bundle exists), so ANY funded account — typically the
 * seller, motivated to move the trade forward — can permissionlessly
 * submit `{ to, data }` with their own gas, before the actual
 * release/refund signature round below even begins. Found and closed as
 * a real gap (2026-08-02, multisig-coverage-per-asset audit
 * follow-through): the server has computed this since `safe-guard-evm.provider.ts`
 * shipped, but no SDK surface ever let a caller reach it.
 */
export interface SafeGuardBundle {
  path: "COOPERATIVE" | "DISPUTED_RELEASE" | "DISPUTED_REFUND";
  userOpHash: string;
  toAddress: string;
  guardAddress: string;
  guardDeployment: { to: string; data: string };
}

/**
 * Parses a SAFE_GUARD_EVM escrow's `unsignedPsbtBase64` (from
 * `initiateRelease()`/`initiateRefund()`/`getPendingTransaction()`) into
 * its real structured shape. Throws a clear error for any other escrow
 * type's bundle (MULTISIG's literal PSBT, LIGHTNING_HODL's Ark tx JSON)
 * rather than returning a nonsense partial parse — this is deliberately
 * not a generic "try to parse whatever" helper.
 *
 * Deliberately does NOT submit `guardDeployment` itself — this SDK has
 * no hard dependency on ethers/viem/any specific EVM library (browser +
 * Node compatibility, `encoding.ts`'s own header comment), so the
 * caller submits `{ to, data }` via whatever wallet/provider they
 * already use, e.g. `provider.sendTransaction({ to, data })` (ethers) or
 * `walletClient.sendTransaction({ to, data })` (viem). No value field —
 * this transaction deploys a contract, it never carries native currency.
 */
export function parseSafeGuardBundle(
  unsignedPsbtBase64: string,
): SafeGuardBundle {
  let bundle: unknown;
  try {
    bundle = JSON.parse(unsignedPsbtBase64);
  } catch (err) {
    throw new Error(
      `parseSafeGuardBundle: not valid JSON — this isn't a SAFE_GUARD_EVM bundle: ${err instanceof Error ? err.message : String(err)}`,
    );
  }
  const b = bundle as Partial<SafeGuardBundle>;
  if (!b.guardAddress || !b.guardDeployment?.to || !b.guardDeployment?.data) {
    throw new Error(
      "parseSafeGuardBundle: missing guardAddress/guardDeployment — this is not a SAFE_GUARD_EVM bundle " +
        "(MULTISIG/LIGHTNING_HODL PSBTs have a different, opaque shape entirely)",
    );
  }
  return b as SafeGuardBundle;
}

// Mirrors escrow.service.ts's RECOMMENDED_ESCROW_TYPE exactly (found during
// the multisig-coverage-per-asset audit: `create()` used to forward
// whatever `type` the caller passed, including undefined — the server then
// defaulted every omitted type to a hardcoded 'MULTISIG' regardless of
// `asset`, which is how sails-ui's Trade.tsx create() call, which never
// sets `type`, silently created a Bitcoin-shaped escrow for every asset).
// Failing fast here, client-side, before ever hitting the network, is the
// better DX — the same "don't let the integrator hold the footgun"
// standard Breez SDK/WDK apply to their own SDKs.
const RECOMMENDED_ESCROW_TYPE: Partial<Record<AssetType, EscrowType>> = {
  BTC: "MULTISIG",
  LN_BTC: "LIGHTNING_HODL",
  USDT_ERC20: "WDK_USDT_EVM",
};

export function recommendedEscrowType(
  asset: AssetType,
): EscrowType | undefined {
  return RECOMMENDED_ESCROW_TYPE[asset];
}

export class SailsSettlementModule {
  /** A policy escrow's set-up and spend calls (names provisional). */
  readonly gen2: SailsSettlementGen2Calls;

  constructor(private readonly transport: SailsTransport) {
    this.gen2 = new SailsSettlementGen2Calls(transport);
  }

  /**
   * Requires an active session. If `type` is omitted, it's resolved via
   * `recommendedEscrowType(input.asset)` — throws immediately, before any
   * network call, for an asset with no real SettlementProvider yet, rather
   * than silently sending an unrelated escrow type to the server.
   *
   * For BTC an omitted type is sent as omitted: the node takes the rail of the
   * trade's committed (signed) pair, verbatim. A Gen-2 pair creates a
   * `MULTISIG_TAPROOT` escrow; a Gen-1 (`MULTISIG`) pair is refused, because new
   * Gen-1 escrows are closed: 409, `SailsError` code `GEN1_CREATION_CLOSED`.
   * Neither the SDK nor the node ever switches one type for another. An explicit
   * `type` is sent as given. Existing Gen-1 escrows are unaffected.
   */
  async create(input: Omit<CreateEscrowInput, 'type'> & { type?: CreateEscrowInput['type'] | 'MULTISIG_TAPROOT' }): Promise<Escrow> {
    const type = input.type ?? recommendedEscrowType(input.asset);
    if (!type) {
      throw new Error(
        `@satsails/p2p-trading-sdk: no real SettlementProvider exists yet for asset '${input.asset}' — pass type: 'MOCK' explicitly if a fake/test escrow is actually intended.`,
      );
    }
    // An omitted BTC type is left to the node, which reads it from the committed pair (never a client-side default).
    const body = input.type === undefined && input.asset === "BTC" ? { ...input } : { ...input, type };
    return this.transport.post<Escrow>("/v1/settlement/escrow", body, true);
  }

  /**
   * Requires an active session — Missão 06.8 (2026-08-16) made this a
   * party/arbiter-scoped read server-side (it used to be a public read);
   * this call was never updated to match and 401'd unconditionally until
   * this fix. Only the trade's buyer/seller or an assigned dispute
   * arbiter may fetch it.
   */
  async get(escrowId: string): Promise<Escrow> {
    return this.transport.get<Escrow>(
      `/v1/settlement/escrow/${escrowId}`,
      undefined,
      true,
    );
  }

  /** The caller's own fee entitlements, newest first. A failed read rejects; it never resolves as empty. */
  async getFeeStatement(
    page: { limit?: number; offset?: number } = {},
  ): Promise<FeeStatement> {
    return this.transport.get<FeeStatement>(
      '/v1/settlement/fee-statement',
      page,
      true,
    );
  }

  /** The deposits seen at a MULTISIG escrow's address (read-only; same readers as get()). */
  async getDeposits(escrowId: string): Promise<EscrowDeposits> {
    return this.transport.get<EscrowDeposits>(
      `/v1/settlement/escrow/${escrowId}/deposits`,
      undefined,
      true,
    );
  }

  /**
   * The smallest amount the node accepts for a new policy escrow now (BTC), computed by the node at the current
   * network fee: show it before an offer is published. No session needed; never computed by the client.
   */
  async getMinimumAmount(): Promise<EscrowMinimumAmount> {
    return this.transport.get<EscrowMinimumAmount>("/v1/settlement/gen2/minimum-amount");
  }

  /**
   * Where each of the caller's roles stands on a policy escrow, what it does next, and the deposit and release
   * confirmations read from the chain (read-only; needs a session). The payment between the parties is not here.
   */
  async getSteps(escrowId: string): Promise<EscrowStepsView> {
    return this.transport.get<EscrowStepsView>(
      `/v1/settlement/gen2/escrows/${escrowId}/steps`,
      undefined,
      true,
    );
  }

  /**
   * Requires an active session. UI-audit gap (2026-08-03) — the operator/
   * arbiter console's resolve/appeal/evidence/contest actions were all
   * real and callable but had nothing to fetch a disputeId from. Always
   * scoped server-side to the calling participant's own arbiterId
   * (dispute.service.ts's listForArbiter()) — there is no way to pass a
   * different arbiter's id and see their caseload instead of your own.
   */
  async listDisputes(pagination?: {
    limit?: number;
    offset?: number;
  }): Promise<PaginatedDisputes> {
    return this.transport.get<PaginatedDisputes>(
      "/v1/settlement/disputes",
      { limit: pagination?.limit, offset: pagination?.offset },
      true,
    );
  }

  /**
   * Requires an active session — same Missão 06.8 fix as get() above,
   * same reason: this route is now party/arbiter-scoped server-side, not
   * a public read, and this call 401'd unconditionally until fixed.
   */
  async getDispute(disputeId: string): Promise<Dispute> {
    return this.transport.get<Dispute>(
      `/v1/settlement/disputes/${disputeId}`,
      undefined,
      true,
    );
  }

  /**
   * M10 SDK Adapter — the historical semantic read surface. Answers
   * "what did Core actually authorize for this dispute's specific
   * appeal round," not "what is the dispute's current state"
   * (`getDispute()` above — see `Dispute.ruling`'s own JSDoc for why
   * that field is a convenience/current representation only).
   * `appealRound` is required and never defaulted, matching the
   * server route's own deliberate choice not to guess which historical
   * round a caller means.
   *
   * Throws `SailsNotFoundError` when no semantic record exists for this
   * `(disputeId, appealRound)` pair. This is DELIBERATELY distinguishable
   * from `conditionResult: 'UNKNOWN'`, which only ever appears inside a
   * successful response for a record that DOES exist — never treat a
   * `SailsNotFoundError` here as equivalent to an `UNKNOWN` condition
   * result; they answer different questions ("does a decision exist"
   * vs. "was Core's own evaluation of it certain").
   *
   * Authorized readers: the trade's buyer or seller only — narrower
   * than `getDispute()`. Neither the dispute's current arbiter nor the
   * specific historical actor who made this decision receives implicit
   * read access here; see the server route's own comment
   * (`settlement.routes.ts`) for why — economic authority to decide is
   * a different question from information-access authority to read
   * about the decision, and this is currently an open policy question,
   * not silently resolved either way.
   *
   * This method performs zero interpretation: it returns exactly what
   * the server's authoritative record contains, unmodified. It never
   * evaluates, infers, or reconstructs protocol meaning — the actual
   * evaluators live in `@sails/core` (internal, unpublished, never
   * imported by this SDK).
   */
  async getSemanticRecord(
    disputeId: string,
    appealRound: number,
  ): Promise<DisputeRulingSemanticRecord> {
    return this.transport.get<DisputeRulingSemanticRecord>(
      `/v1/settlement/disputes/${disputeId}/semantic-record`,
      { appealRound },
      true,
    );
  }

  /**
   * Requires an active session. The client-held-keys write path for
   * MULTISIG/LIGHTNING_HODL escrow — submit only the public half of a
   * keypair generated via `generateEscrowKeypair()` (`escrow-key.ts`);
   * the private key never leaves the caller. Once both the trade's buyer
   * and seller have each called this once, the server derives and
   * persists the real deposit address (`Escrow.multisigAddr`) — see
   * `escrow.service.ts`'s `submitParticipantKey()`.
   *
   * `capabilityProfile` (Missão 11 Fase 9.1 §4/§5, fail-closed since Fase
   * 9.1.1) is a self-declared statement of which capability bundle this
   * caller's own client implements — pass `MULTISIG_CAPABILITY_PROFILE_V1`
   * (re-exported from this module) if the caller is this SDK's own
   * reference flow. **For a MULTISIG escrow specifically, this is not
   * optional in practice**: the server rejects the commit (deposit-address
   * derivation) once both parties' keys exist unless BOTH declared a
   * known, compatible profile — an omitted declaration blocks exactly
   * like an unrecognized one (`capability-profile.ts`'s own header
   * comment on the server side has the full CTO decision). Escrow types
   * with no wired requirement (LIGHTNING_HODL/SAFE_GUARD_EVM today)
   * still accept an omitted value with no effect.
   *
   * `payoutDestination`: where this party's share is paid, signed with the private key of `pubkeyHex`
   * (`signPayoutDestination()`, payout-destination.ts) over the escrow's commitment digest, its id, the caller's role,
   * the destination and the network. Required by MULTISIG escrows created with signed payout destinations: until both
   * parties submitted theirs, the escrow has no deposit address. It cannot be changed afterwards.
   */
  async submitKey(
    escrowId: string,
    pubkeyHex: string,
    capabilityProfile?: string,
    payoutDestination?: { destination: string; network: "mainnet" | "testnet" | "regtest"; signature: string },
  ): Promise<{
    escrow: Escrow;
    buyerKeySubmitted: boolean;
    sellerKeySubmitted: boolean;
  }> {
    return this.transport.post(
      `/v1/settlement/escrow/${escrowId}/submit-key`,
      { pubkey: pubkeyHex, ...(capabilityProfile ? { capabilityProfile } : {}), ...(payoutDestination ? { payoutDestination } : {}) },
      true,
    );
  }

  /**
   * Requires an active session. CREATED -> FUNDS_LOCKED.
   *
   * `outpoint` ("txid:vout", Bitcoin escrows only) names the deposit to record. Use it when the node answered
   * `FUNDING_AMBIGUOUS` (several outputs of the exact amount: the seller chooses which one funds the escrow), or, after
   * the trade was cancelled, `FUNDING_AMOUNT_MISMATCH`: that output is recorded at its real value and can only be
   * refunded. Both errors list the outputs with their values. The choice cannot be undone: show both to the seller first.
   */
  async lock(escrowId: string, outpoint?: string): Promise<Escrow> {
    return this.transport.post<Escrow>(
      `/v1/settlement/escrow/${escrowId}/lock`,
      outpoint ? { outpoint } : undefined,
      true,
    );
  }

  /** Requires an active session. FUNDS_LOCKED -> PAYMENT_PENDING. */
  async markPaymentSent(escrowId: string): Promise<Escrow> {
    return this.transport.post<Escrow>(
      `/v1/settlement/escrow/${escrowId}/payment-sent`,
      undefined,
      true,
    );
  }

  /**
   * Requires an active session. PAYMENT_PENDING (or
   * PENDING_BANK_SETTLEMENT) -> COMPLETED.
   *
   * Sails Core Implementation Program M8-R2 (Destination Authority
   * Conformance, 2026-09-11, `docs/DESTINATION_AUTHORITY_ARCHITECTURE.md`)
   * — `toAddress` is now optional and, if supplied, IGNORED by the
   * server for this route. Destination Authority belongs to the buyer
   * (the beneficiary of a release) alone: the server always resolves
   * their own registered `PayoutAddress` (see `setPayoutAddress()`
   * below) — the release-triggering counterparty (the seller) can no
   * longer choose or substitute where funds go, closing the exact
   * caller-supplied-execution-time-destination pattern
   * (`docs/DESTINATION_AUTHORITY_ARCHITECTURE.md` Model E) that document
   * already rejected. Kept in the signature only for source
   * compatibility with existing callers; passing it has no effect.
   */
  async release(escrowId: string, toAddress?: string): Promise<Escrow> {
    return this.transport.post<Escrow>(
      `/v1/settlement/escrow/${escrowId}/release`,
      { toAddress },
      true,
    );
  }

  /** Requires an active session. -> DISPUTED, persists a Dispute row and assigns an arbiter (RFC-007 D4). */
  async dispute(
    escrowId: string,
    reason: string,
    evidence?: unknown[],
  ): Promise<Dispute> {
    return this.transport.post<Dispute>(
      `/v1/settlement/escrow/${escrowId}/dispute`,
      { reason, evidence },
      true,
    );
  }

  /**
   * Missão 11 Fase 8.1 LB-05 — the public SDK wrapper for the seller-only
   * expiry-recovery route (`POST /v1/settlement/escrow/:id/initiate-
   * expiry-recovery`), previously reachable only via a raw, undocumented
   * HTTP call. No privileged bypass: this hits the exact same route any
   * compatible wallet can call through the public protocol contract.
   *
   * Eligibility (server-enforced, not re-validated client-side — this
   * method exists to make the call reachable, not to duplicate the
   * server's own authorization logic): the escrow's status must be
   * `EXPIRED` (only reached from `FUNDS_LOCKED` once its own timelock has
   * genuinely passed with no cooperative resolution), and the
   * authenticated caller must be this trade's seller — the only party
   * with locked collateral at stake in this specific state. A caller who
   * doesn't meet either condition receives the server's own rejection
   * (a `ValidationError`/`ForbiddenError`-mapped response), not a
   * generic failure.
   *
   * Reuses the existing dispute machinery server-side — the returned
   * `Dispute` is a real dispute row (`status: 'OPENED'`), resolved
   * through the same arbiter/ruling flow (`resolveDispute()`,
   * `getDisputeService()`) every other dispute already is. There is no
   * separate "recovery" resolution path to poll; check the returned
   * dispute's own status/ruling the same way `dispute()`'s result would
   * be checked.
   */
  async initiateExpiryRecovery(escrowId: string): Promise<Dispute> {
    return this.transport.post<Dispute>(
      `/v1/settlement/escrow/${escrowId}/initiate-expiry-recovery`,
      undefined,
      true,
    );
  }

  /** Requires an active session. -> REFUNDED. */
  async refund(escrowId: string): Promise<Escrow> {
    return this.transport.post<Escrow>(
      `/v1/settlement/escrow/${escrowId}/refund`,
      undefined,
      true,
    );
  }

  /**
   * Phase 2 (2026-07-27), MULTISIG only. Requires an active session AND
   * the same authorization release() already requires (seller, or the
   * assigned dispute arbiter). Builds and persists an unsigned release
   * PSBT server-side — does NOT move funds or transition the escrow by
   * itself. Each id in the response's `requiredSigners` must call
   * `submitTransactionSignature()` with their own signed copy
   * (`signEscrowPsbt()`, `escrow-key.ts`) before the release actually
   * completes.
   *
   * M8-R2 (2026-09-11) — same status as `release()`'s own `toAddress`
   * above: optional, and ignored by the server. The buyer's own
   * registered `PayoutAddress` is resolved and persisted onto the
   * pending transaction's own `toAddress` at this exact call — before
   * any signature is collected — and is never re-resolved afterward, so
   * neither a later `PayoutAddress` rotation nor a retried
   * `submitTransactionSignature()` call can change where this specific
   * pending release pays out.
   */
  async initiateRelease(
    escrowId: string,
    toAddress?: string,
  ): Promise<EscrowPendingTransaction> {
    return this.transport.post(
      `/v1/settlement/escrow/${escrowId}/initiate-release`,
      { toAddress },
      true,
    );
  }

  /** Mirror of initiateRelease() above, for refund. */
  async initiateRefund(escrowId: string): Promise<EscrowPendingTransaction> {
    return this.transport.post(
      `/v1/settlement/escrow/${escrowId}/initiate-refund`,
      undefined,
      true,
    );
  }

  /**
   * Submits the caller's own independently-signed copy of the pending
   * transaction's unsigned PSBT (sign it first with `signEscrowPsbt()`).
   * `complete: true` in the response means every required signer has now
   * submitted and the escrow has actually finalized (combined, broadcast,
   * and transitioned) — check `getPendingTransaction()`/`get()` for the
   * resulting `txReleaseId` if needed.
   *
   * `pendingTransactionId` (optional, Issue #239) binds the signature to that
   * exact round (`EscrowPendingTransaction.id` from `getPendingTransaction()`):
   * the server refuses it if the escrow's live round is a different one. For
   * MULTISIG the server also refuses any PSBT that does not add exactly one
   * SIGHASH_ALL signature, by the caller's registered key, to that round.
   */
  async submitTransactionSignature(
    escrowId: string,
    signedPsbtBase64: string,
    pendingTransactionId?: string,
  ): Promise<{ complete: boolean }> {
    return this.transport.post(
      `/v1/settlement/escrow/${escrowId}/submit-transaction-signature`,
      { signedPsbtBase64, ...(pendingTransactionId ? { pendingTransactionId } : {}) },
      true,
    );
  }

  /**
   * Issue #239 - the seller withdraws a cooperative MULTISIG signing round
   * that is not fully signed (`pendingTransactionId` names the exact round).
   * Retired, NOT revoked: signatures already handed out stay valid for that
   * exact transaction until the funding outpoint is spent by another one.
   * Only the seller may call it, never in a dispute (there, only a valid
   * ruling replaces the round). `outcome: 'GONE'` means the round no longer
   * exists (already retired, replaced or finalized).
   */
  async cancelPendingTransaction(
    escrowId: string,
    pendingTransactionId: string,
  ): Promise<{ outcome: 'CANCELLED' | 'GONE'; pendingTransactionId: string; retirementId?: string; note?: string }> {
    return this.transport.post(
      `/v1/settlement/escrow/${escrowId}/cancel-pending-transaction`,
      { pendingTransactionId },
      true,
    );
  }

  /**
   * Requires an active session; only the escrow's trade party or
   * assigned arbiter may read it (P3-F01, Pre-M3 Reality Gate,
   * 2026-09-13). Throws `SailsNotFoundError` if no signing round is in
   * flight for this escrow.
   *
   * Corrected from "No active session required": that was true when
   * this method was first written, but the server route
   * (`settlement.routes.ts`) was independently hardened to
   * `requireAuth` + party/arbiter scoping (its own comment: "real
   * financial data, readable by anyone who knew or guessed an
   * escrowId") without this SDK method being updated to match — this
   * call has 401'd unconditionally for every real caller since that
   * server-side fix landed, the same class of drift `get()`/
   * `getDispute()`/`listDisputes()` above were already corrected for.
   */
  async getPendingTransaction(
    escrowId: string,
  ): Promise<EscrowPendingTransaction> {
    return this.transport.get(
      `/v1/settlement/escrow/${escrowId}/pending-transaction`,
      undefined,
      true,
    );
  }

  /**
   * Requires an active session AND that the caller is the dispute's
   * assigned arbiter (RFC-007 D4) — the server rejects this otherwise.
   *
   * RFC-021 D9 (2026-08-02) — for `ruling: 'SPLIT'`, `splitBuyerBps`
   * (buyer's share, out of 10000 — the seller gets the exact remainder)
   * is required — a real ruling decision, not a destination. Only
   * supported for escrows backed by MOCK, WDK_USDT_EVM, or MULTISIG —
   * SAFE_GUARD_EVM's immutable Guard contract and LIGHTNING_HODL's
   * fixed-leaf VtxoScript each have a real, provider-specific reason
   * they can't represent a partial payout (see each provider's own
   * source for the full reasoning); the server returns a clear error
   * for those, not a silent no-op.
   *
   * **`releaseToAddress`/`refundToAddress` (2026-08-04, extended
   * 2026-09-11, M8-R/M8-R2, `docs/DESTINATION_AUTHORITY_ARCHITECTURE.md`):
   * accepted but INERT for every rail** — the beneficiary's own
   * registered `PayoutAddress` (`setPayoutAddress()` below) is the only
   * destination that ever governs a ruling's execution. This method no
   * longer requires either for any ruling, including RELEASE/SPLIT —
   * that requirement was removed here specifically because enforcing it
   * client-side, after the server made the value inert, would force
   * every caller to keep supplying a meaningless placeholder just to
   * pass this check. Kept in the signature for source compatibility.
   *
   * Missão 13 Fase 2 (INV-12) — `docs/API_STABLE.md`'s own additive-only
   * precedent for this exact method (new params appended at the end,
   * same as `refundToAddress`/`splitBuyerBps` before it): the server now
   * REQUIRES a signed authority decision (see `AuthorityDecisionInput`'s
   * own header comment above), so these two new trailing params are not
   * optional in the sense of "may be omitted" — they're the manual/
   * advanced path for a caller who already has a signature (e.g. an
   * offline-signing flow). Most callers should use
   * `resolveDisputeWithWallet()` below instead, which builds and signs
   * the decision automatically.
   */
  async resolveDispute(
    disputeId: string,
    ruling: DisputeRuling,
    releaseToAddress?: string,
    refundToAddress?: string,
    splitBuyerBps?: number,
    authoritySignature?: string,
    authorityIssuedAt?: string,
    /** 2 when the signature covers a version 2 decision (escrows with party-signed payout destinations). */
    authorityDecisionVersion?: 2,
  ): Promise<Dispute> {
    if (ruling === "SPLIT" && splitBuyerBps === undefined) {
      throw new SailsValidationError(
        'resolveDispute() with ruling "SPLIT" requires splitBuyerBps',
      );
    }
    if (!authoritySignature || !authorityIssuedAt) {
      throw new SailsValidationError(
        'resolveDispute() requires authoritySignature and authorityIssuedAt (Missão 13 Fase 2, INV-12) — ' +
          "use resolveDisputeWithWallet() to have the SDK build and sign this automatically, " +
          "or construct it yourself with canonicalizeAuthorityDecision()/hashAuthorityDecision().",
      );
    }
    return this.transport.post<Dispute>(
      `/v1/settlement/disputes/${disputeId}/resolve`,
      { ruling, releaseToAddress, refundToAddress, splitBuyerBps, authoritySignature, authorityIssuedAt, authorityDecisionVersion },
      true,
    );
  }

  /**
   * Missão 13 Fase 2 (INV-12) — the convenience path most callers should
   * use: fetches the dispute (for its `escrowId`/`appealRound`/
   * `arbiterId`), builds the canonical authority decision, and asks
   * `wallet.signMessage()` to sign it — the caller's private key never
   * leaves their own wallet, the same shape `proof.ts`'s
   * `attachEvidence()` already established. Throws `SailsValidationError`
   * if the dispute has no assigned arbiter yet (nothing to attribute a
   * decision to) — same validation as `resolveDispute()` otherwise.
   */
  async resolveDisputeWithWallet(
    disputeId: string,
    ruling: DisputeRuling,
    // Same minimal-interface convention identity.ts's
    // `authenticateWithWallet()` already established — signing an
    // authority decision only ever needs `signMessage()`, never the full
    // `WalletAdapter` surface (balances, transactions, peer id, ...), so
    // a caller isn't forced to implement methods this call never touches.
    wallet: Pick<WalletAdapter, "signMessage">,
    releaseToAddress?: string,
    refundToAddress?: string,
    splitBuyerBps?: number,
    /** The escrow's funding outpoint ("txid:vout"): signs a version 2 decision, required by escrows with party-signed payout destinations. */
    fundingOutpoint?: string,
  ): Promise<Dispute> {
    const dispute = await this.getDispute(disputeId);
    if (!dispute.arbiterId) {
      throw new SailsValidationError(
        `Dispute ${disputeId} has no assigned arbiter yet — cannot produce an authority decision for it`,
      );
    }
    const authorityIssuedAt = new Date().toISOString();
    const buyerBps = ruling === "SPLIT" ? (splitBuyerBps ?? null) : null;
    const digest = hashAuthorityDecision({
      disputeId,
      escrowId: dispute.escrowId,
      appealRound: dispute.appealRound,
      authorityId: dispute.arbiterId,
      outcome: ruling,
      buyerBps,
      issuedAt: authorityIssuedAt,
      ...(fundingOutpoint !== undefined ? { version: 2 as const, outpoint: fundingOutpoint } : {}),
    });
    const signatureBytes = await wallet.signMessage(digest);
    return this.resolveDispute(
      disputeId,
      ruling,
      releaseToAddress,
      refundToAddress,
      splitBuyerBps,
      bytesToHex(signatureBytes),
      authorityIssuedAt,
      fundingOutpoint !== undefined ? 2 : undefined,
    );
  }

  /**
   * RFC-021 D6 — requires an active session AND that the caller is a
   * party to the trade. Only meaningful when the server is configured
   * with ARBITRATION_MODE=market. `appealFeeRequired` is informational
   * (see dispute.service.ts's own header comment) — this call does not
   * itself collect payment.
   */
  async appealDispute(
    disputeId: string,
  ): Promise<{ dispute: Dispute; appealFeeRequired: string }> {
    return this.transport.post(
      `/v1/settlement/disputes/${disputeId}/appeal`,
      undefined,
      true,
    );
  }

  /**
   * RFC-021 D8 — requires an active session AND that the caller is a
   * party to the trade. Attaches more evidence to an already-open
   * dispute (raiseDispute()'s own initial `evidence` param only covers
   * what existed at open time). May trigger a QVAC auto-resolution
   * attempt server-side (config-gated, opt-in per deployment) — this
   * call itself never returns a ruling, only the updated Dispute row.
   *
   * `idempotencyKey` (CROSS-LAYER-SEMANTIC-CORRECTIVE-1, item 37,
   * 2026-09-13) — optional; omit it and a retry after a timeout can
   * append a duplicate evidence entry (and re-trigger QVAC auto-
   * resolution a second time for it). Pass a value your own application
   * generates once per user-initiated evidence-submission attempt — see
   * `SailsOpenP2PModule.trade()`'s own doc comment for the full
   * contract.
   */
  async submitDisputeEvidence(
    disputeId: string,
    descriptor: { type: string; uri?: string; note?: string },
    idempotencyKey?: string,
  ): Promise<Dispute> {
    return this.transport.post<Dispute>(
      `/v1/settlement/disputes/${disputeId}/evidence`,
      { ...descriptor, idempotencyKey },
      true,
    );
  }

  /**
   * RFC-021 D8 — requires an active session AND that the caller is a
   * party to the trade. Rejects a proposed automated ruling while the
   * dispute is `AUTO_PROPOSED` and its contest window hasn't closed,
   * forcing the dispute back onto its already-assigned human arbiter —
   * no new arbiter assignment happens as a result of this call.
   */
  async contestAutoResolution(disputeId: string): Promise<Dispute> {
    return this.transport.post<Dispute>(
      `/v1/settlement/disputes/${disputeId}/contest`,
      undefined,
      true,
    );
  }

  /**
   * RFC-015 — two-person control. Records the calling participant's
   * approval for a MULTISIG escrow release. `release()` checks
   * `escrowService.hasDualApproval()` itself (gated behind
   * `config.features.requireDualApprovalForRelease`) rather than
   * this route enforcing anything directly — this route's only
   * job is recording "who approved," not deciding when release is
   * allowed to proceed.
   */
  async approveRelease(
    escrowId: string,
  ): Promise<{ approval: ReleaseApproval; readyToRelease: boolean }> {
    return this.transport.post(
      `/v1/settlement/escrow/${escrowId}/approve-release`,
      undefined,
      true,
    );
  }

  /**
   * Returns the list of participants who have approved release for
   * this escrow, and whether enough approvals exist for the release
   * to proceed. Requires an active session; only the escrow's trade
   * party or assigned arbiter may read it (P3-F02, Pre-M3 Reality
   * Gate, 2026-09-13).
   *
   * Corrected from "No active session required — same as get() above
   * for escrows (read-only, no participant-scoping)": that comparison
   * was already wrong when written — `get()` above requires an active
   * session too (see its own comment) — and the server route itself
   * (`settlement.routes.ts`) independently requires `requireAuth` +
   * party/arbiter scoping ("who has approved a release is trade-party/
   * arbiter-scoped information, not public"). This call has 401'd
   * unconditionally for every real caller since that server-side fix
   * landed.
   */
  async getReleaseApprovals(escrowId: string): Promise<ReleaseApprovalsResult> {
    return this.transport.get(
      `/v1/settlement/escrow/${escrowId}/release-approvals`,
      undefined,
      true,
    );
  }

  // CROSS-LAYER-SEMANTIC-CORRECTIVE-1 (item 38, 2026-09-13) —
  // registerArbiter()/getArbiterProfile()/ArbiterProfile removed from
  // this module. They duplicated arbitration.ts's register()/getProfile()
  // for the exact same two live routes
  // (POST /v1/settlement/arbitration/register,
  // GET /v1/settlement/arbitration/profile/:id) with a WRONG shape —
  // different field names than the real response (`market-arbitration.provider.ts`'s
  // toCandidate() returns participantId/monetaryCollateral/collateralAsset/
  // arbiterReputation/effectiveStake, not this module's own
  // reputationScore/activeDisputes/registeredAt), an incorrectly
  // non-nullable collateralAsset, and an unreachable `| null` return type
  // (this SDK's transport always throws SailsNotFoundError on a 404,
  // never resolves null). Deletion, not deprecation: neither method nor
  // `ArbiterProfile` was ever part of docs/API_STABLE.md's frozen
  // contract (only arbitration.ts's register()/getProfile() → ArbiterCandidate
  // are documented there), and grepping packages/sails-ui/src confirmed
  // zero call sites for either. Use `arbitration.register()`/
  // `arbitration.getProfile()` → `ArbiterCandidate` instead — the one
  // canonical, correct, documented representation of this endpoint pair.
  // See docs/CROSS_LAYER_SEMANTIC_CONTRACT_AUDIT.md's CSC-D01 for the
  // full evidence trail.

  /**
   * Requires an active session. Registers/overwrites the caller's own
   * payout address for a given asset (idempotent upsert) — once set,
   * `resolveDispute()`/`releaseFunds()`/`splitFunds()` no longer require
   * an explicit `releaseToAddress` for this asset (`escrow.service.ts`'s
   * `resolvePayoutAddress()` falls back to this).
   */
  async setPayoutAddress(input: {
    asset: AssetType;
    address: string;
  }): Promise<PayoutAddress> {
    return this.transport.post<PayoutAddress>(
      "/v1/settlement/payout-addresses",
      input,
      true,
    );
  }

  /**
   * Requires an active session, self-scoped — the server only permits a
   * caller to look up their own registered payout address
   * (F-06, System Coherence & Integration Audit, 2026-09-13; Privacy
   * Decision Review, COHERENCE-CORRECTIVE-1).
   *
   * Corrected from "public read, no session required — a counterparty
   * legitimately needs to look up who they're paying": that rationale
   * described no real caller. Every real release path resolves the
   * beneficiary's own registered address server-side (M8-R2) rather
   * than accepting one from any caller, and this SDK's own only real
   * consumer (packages/sails-ui/src/pages/Trade.tsx) always calls this
   * with the logged-in user's own id.
   *
   * Missão 11 Fase 9.3.4 — narrowed from `PayoutAddress` to
   * `PublicPayoutAddress`: the server no longer returns `id`/
   * `createdAt`/`updatedAt` here at all (a privacy-minimization fix,
   * not a client-side filter, unchanged by the F-06 correction above).
   */
  async getPayoutAddress(
    participantId: string,
    asset: AssetType,
  ): Promise<PublicPayoutAddress> {
    return this.transport.get<PublicPayoutAddress>(
      `/v1/settlement/payout-addresses/${participantId}/${asset}`,
      undefined,
      true,
    );
  }
}

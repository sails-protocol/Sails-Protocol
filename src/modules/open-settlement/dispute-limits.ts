/**
 * Dispute intake limits (CTO 31 CP081 D1, 2026-11-29).
 *
 * MAX_INITIAL_DISPUTE_EVIDENCE bounds the evidence descriptors accepted in the
 * request that OPENS a dispute (POST /v1/settlement/escrow/:id/dispute, and
 * DisputeService.raiseDispute() for any caller). It is a per-request bound, not a
 * cap on a dispute's total evidence: further descriptors are still attached one per
 * call through submitEvidence() (POST /v1/settlement/disputes/:id/evidence).
 *
 * Why it exists: raiseDispute() resolves every initial descriptor in parallel
 * (OpenProof/database lookups per item) before the dispute is opened, so an
 * unbounded array multiplied backend work per request. Documented in
 * docs/rfcs/RFC-021-market-based-arbitration-and-payment-trust.md (Specification)
 * and docs/API_REFERENCE.md.
 *
 * Kept in its own dependency-free module on purpose: the route schema and the
 * service guard share one value, and several tests mock dispute.service.ts wholesale.
 */
export const MAX_INITIAL_DISPUTE_EVIDENCE = 20

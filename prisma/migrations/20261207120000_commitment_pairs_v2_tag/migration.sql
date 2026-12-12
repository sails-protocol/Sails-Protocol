-- E25/E26 F4: a commitment pair may carry a TradeCommitmentV2 (docs/TRADE_COMMITMENT_V2.md).
--
-- K4 (migration 20261120120000) pinned the arbitration commitment's domain tag to 'sails-trade-commitment-v1', so no V2
-- pair could be stored. This replaces ONLY that CHECK. The version and the tag are bound to each other explicitly:
--   - no "commitmentVersion" key        -> V1, tag 'sails-trade-commitment-v1';
--   - "commitmentVersion" = 2 (number)  -> V2, tag 'sails-trade-commitment-v2';
--   - any other version, or a mismatched tag -> refused.
-- Every other K4 binding is unchanged. Additive: no row is rewritten, no backfill; existing V1 pairs satisfy the new CHECK.
--
-- Reversal (manual, not applied automatically; refused while a V2 pair exists, by design):
--   ALTER TABLE "commitment_pairs" DROP CONSTRAINT "commitment_pairs_k4_binding_check";
--   ALTER TABLE "commitment_pairs" ADD CONSTRAINT "commitment_pairs_k4_binding_check" CHECK (<the K4 body of 20261120120000>);

-- The ALTER takes an ACCESS EXCLUSIVE lock on "commitment_pairs": give up instead of queueing behind live traffic.
SET lock_timeout = '5s';

ALTER TABLE "commitment_pairs" DROP CONSTRAINT "commitment_pairs_k4_binding_check";

ALTER TABLE "commitment_pairs" ADD CONSTRAINT "commitment_pairs_k4_binding_check" CHECK (
    "rail" = ("trade"->>'rail')
    AND "anchorRef" = ("trade"->>'anchorRef')
    AND "feePolicyVersionId" = ("trade"->>'feePolicyVersionId')
    AND "capability" = ("arbitration"->>'arbitrationCapability')
    AND "commitmentDigest" = ("arbitration"->>'commitmentDigest')
    -- IS TRUE: a CHECK passes on NULL, and a missing key makes the jsonb comparison NULL; unknown is a refusal here.
    AND (
        (NOT ("trade" ? 'commitmentVersion') AND ("arbitration"->>'commitmentDomainTag') = 'sails-trade-commitment-v1')
        OR (("trade"->'commitmentVersion') = '2'::jsonb AND ("arbitration"->>'commitmentDomainTag') = 'sails-trade-commitment-v2')
    ) IS TRUE
    AND ("arbitration"->>'anchorRef') = ("trade"->>'anchorRef')
    AND ("arbitration"->>'makerPublicKey') = ("trade"->>'makerPublicKey')
    AND ("arbitration"->>'takerPublicKey') = ("trade"->>'takerPublicKey')
    AND ("arbitration"->>'rail') = ("trade"->>'rail')
    AND ("arbitration"->>'proposedAt') = ("trade"->>'proposedAt')
    AND ("arbitration"->>'expiresAt') = ("trade"->>'expiresAt')
);

RESET lock_timeout;

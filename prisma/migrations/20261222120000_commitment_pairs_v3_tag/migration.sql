-- migration-class: contract: the CHECK is only widened (one V3 arm; every V1/V2 row and combination accepted today stays accepted, wrong version/tag pairs stay refused); a previous node never writes V3. Rollback past it is refused once a V3 pair exists (see the Reversal note).
-- A commitment pair may carry a TradeCommitmentV3 (docs/TRADE_COMMITMENT_V3.md): the V2 fields plus the payment window
-- both parties sign (paymentWindowMinutes).
--
-- The K4 CHECK (last replaced by 20261207120000) binds the version to the arbitration commitment's domain tag and accepts
-- only V1 and V2, so no V3 pair could be stored. This replaces ONLY that CHECK, adding one arm:
--   - no "commitmentVersion" key        -> V1, tag 'sails-trade-commitment-v1';   (unchanged)
--   - "commitmentVersion" = 2 (number)  -> V2, tag 'sails-trade-commitment-v2';   (unchanged)
--   - "commitmentVersion" = 3 (number)  -> V3, tag 'sails-trade-commitment-v3';   (new)
--   - any other version, or a mismatched tag (V3 with the V2 tag, V2 with the V3 tag, ...) -> refused.
-- Every other K4 binding is unchanged. Additive: no column, no row is rewritten, no backfill; existing V1/V2 pairs satisfy it.
--
-- Reversal (manual, not applied automatically): restore the CHECK body of 20261207120000. It is REFUSED while any V3 pair
-- exists (ADD CONSTRAINT validates every row), by design: those pairs are signed terms of real trades and are never
-- rewritten or deleted to make a reversal pass. Reversing therefore requires that no V3 pair was ever stored; once one
-- exists, the only way back is forward (a node that reads V3), see docs/TRADE_COMMITMENT_V3.md "Upgrade and rollback".
--   ALTER TABLE "commitment_pairs" DROP CONSTRAINT "commitment_pairs_k4_binding_check";
--   ALTER TABLE "commitment_pairs" ADD CONSTRAINT "commitment_pairs_k4_binding_check" CHECK (<the body of 20261207120000>);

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
        OR (("trade"->'commitmentVersion') = '3'::jsonb AND ("arbitration"->>'commitmentDomainTag') = 'sails-trade-commitment-v3')
    ) IS TRUE
    AND ("arbitration"->>'anchorRef') = ("trade"->>'anchorRef')
    AND ("arbitration"->>'makerPublicKey') = ("trade"->>'makerPublicKey')
    AND ("arbitration"->>'takerPublicKey') = ("trade"->>'takerPublicKey')
    AND ("arbitration"->>'rail') = ("trade"->>'rail')
    AND ("arbitration"->>'proposedAt') = ("trade"->>'proposedAt')
    AND ("arbitration"->>'expiresAt') = ("trade"->>'expiresAt')
);

RESET lock_timeout;

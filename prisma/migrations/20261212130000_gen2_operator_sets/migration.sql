-- Gen-2 Taproot escrow: the operator sets that Gen-2 arbitration policy versions name
-- (policyVersion 'sails-arbitration-gen2-quorum-v1/<digest of the set>').
-- Content-addressed and append-only: a set is recorded once by its digest and never changes, so the arbitrators of an
-- escrow always come from the policy version its parties signed, never from the node's current configuration.
-- Additive: one new table, no existing row touched. Reuses gen2_records_refuse_mutation() (20261212120000).
--
-- Reversal (manual, refused while a Gen-2 pair references a set, by design):
--   DROP TABLE "gen2_operator_sets";

SET lock_timeout = '5s';

CREATE TABLE "gen2_operator_sets" (
  "digest" TEXT NOT NULL,
  "operatorIds" TEXT[] NOT NULL,
  "operatorPublicKeys" TEXT[] NOT NULL,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "gen2_operator_sets_pkey" PRIMARY KEY ("digest"),
  CONSTRAINT "gen2_operator_sets_digest_check" CHECK ("digest" ~ '^[0-9a-f]{64}$'),
  CONSTRAINT "gen2_operator_sets_ids_check" CHECK (cardinality("operatorIds") = 3),
  CONSTRAINT "gen2_operator_sets_keys_check" CHECK (cardinality("operatorPublicKeys") = 3)
);

CREATE TRIGGER gen2_operator_sets_immutability_guard
BEFORE UPDATE OR DELETE ON "gen2_operator_sets"
FOR EACH ROW
EXECUTE FUNCTION gen2_records_refuse_mutation();

CREATE TRIGGER gen2_operator_sets_truncate_guard
BEFORE TRUNCATE ON "gen2_operator_sets"
FOR EACH STATEMENT
EXECUTE FUNCTION gen2_records_refuse_mutation();

RESET lock_timeout;

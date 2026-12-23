-- Offer capacity unblock: the refund must have been observed again after the request and at most 15 minutes before the unblock.
--
--   1. escrow_release_evidence."dbRecordedAt": when the database stored the row, by the database clock, whatever the client sends.
--      Rows written before this migration keep NULL and never count as recent. "recordedAt" is unchanged.
--   2. escrow_release_evidence is append-only in the database: UPDATE, DELETE and TRUNCATE are refused (the code only inserts).
--   3. offer_capacity_execute_unblock refuses with E2520 unless the observation its proof used is OBSERVED_CONFIRMED, newer than the
--      request, at most 15 minutes old and the last one stored for the escrow. Everything else in the function is unchanged
--      (reviewer role, independence, signature, digest, E2510 to E2519), and nothing is unblocked automatically.
--
-- No row is rewritten. Apply before starting the node version that comes with it; the previous node version works on this schema.
--
-- Reversal (manual, not applied automatically):
--   recreate offer_capacity_execute_unblock from 20261222130000_offer_capacity_outcome_rule;
--   DROP FUNCTION offer_capacity_observation_is_fresh(timestamptz, timestamptz, timestamptz);
--   DROP FUNCTION offer_capacity_observation_is_latest(timestamptz, timestamptz[]);
--   DROP TRIGGER escrow_release_evidence_stamp ON escrow_release_evidence; DROP FUNCTION escrow_release_evidence_stamp();
--   DROP TRIGGER escrow_release_evidence_immutability_guard ON escrow_release_evidence;
--   DROP TRIGGER escrow_release_evidence_truncate_guard ON escrow_release_evidence;
--   the column may stay (nullable, read by nothing else).

SET lock_timeout = '5s';

ALTER TABLE "escrow_release_evidence" ADD COLUMN "dbRecordedAt" TIMESTAMPTZ(3);

-- Truncated to the column's precision, never rounded up: a stamp is never ahead of the clock it was read from.
CREATE FUNCTION escrow_release_evidence_stamp()
RETURNS TRIGGER AS $$
BEGIN
  NEW."dbRecordedAt" := date_trunc('milliseconds', clock_timestamp());
  RETURN NEW;
END;
$$ LANGUAGE plpgsql SET search_path = pg_catalog, public;

CREATE TRIGGER escrow_release_evidence_stamp
BEFORE INSERT ON "escrow_release_evidence"
FOR EACH ROW
EXECUTE FUNCTION escrow_release_evidence_stamp();

CREATE TRIGGER escrow_release_evidence_immutability_guard
BEFORE UPDATE OR DELETE ON "escrow_release_evidence"
FOR EACH ROW
EXECUTE FUNCTION gen2_records_refuse_mutation();

CREATE TRIGGER escrow_release_evidence_truncate_guard
BEFORE TRUNCATE ON "escrow_release_evidence"
FOR EACH STATEMENT
EXECUTE FUNCTION gen2_records_refuse_mutation();

-- Pure: no table, no clock. NULL when any argument is NULL, so callers test IS NOT TRUE.
CREATE FUNCTION offer_capacity_observation_is_fresh(p_stamp timestamptz, p_requested_at timestamptz, p_now timestamptz)
RETURNS boolean AS $$
  SELECT p_stamp > p_requested_at AND p_stamp <= p_now AND p_now - p_stamp <= interval '15 minutes'
$$ LANGUAGE sql IMMUTABLE SET search_path = pg_catalog, public;

-- Pure. False when another stamp is later or EQUAL; NULL stamps are rows older than this migration and do not count.
CREATE FUNCTION offer_capacity_observation_is_latest(p_stamp timestamptz, p_others timestamptz[])
RETURNS boolean AS $$
  SELECT p_stamp IS NOT NULL AND NOT EXISTS (SELECT 1 FROM unnest(p_others) AS other(stamp) WHERE other.stamp >= p_stamp)
$$ LANGUAGE sql IMMUTABLE SET search_path = pg_catalog, public;

CREATE OR REPLACE FUNCTION offer_capacity_execute_unblock(p_request_id text, p_reviewer_key text, p_signature text)
RETURNS text AS $$
DECLARE
  q record;
  b record;
  v text;
  o record;
  bad record;
BEGIN
  IF NOT pg_has_role(session_user, 'sails_capacity_reviewer', 'member') THEN
    RAISE EXCEPTION 'E25_UNBLOCK_NOT_REVIEWER: only the reviewer role may execute an unblock' USING ERRCODE = 'E2512';
  END IF;
  IF p_reviewer_key IS NULL OR p_reviewer_key !~ '^[0-9a-f]{64}$' OR p_signature IS NULL OR p_signature !~ '^[0-9a-f]{128}$' THEN
    RAISE EXCEPTION 'E25_UNBLOCK_BAD_SIGNATURE_SHAPE: reviewer key (64 hex) and signature (128 hex) are required' USING ERRCODE = 'E2513';
  END IF;

  SELECT x."id", x."blockId", x."ownerPublicKey", x."logicalOfferId", x."evidence", x."requesterKey", x."requestedBySession", x."digest", x."executedAt", x."requestedAt"
    INTO q FROM "offer_capacity_unblock_requests" x WHERE x."id" = p_request_id FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'E25_UNBLOCK_NO_REQUEST: unknown request' USING ERRCODE = 'E2514'; END IF;
  IF q."executedAt" IS NOT NULL THEN RETURN 'NOOP:already_executed'; END IF;

  -- independence: A and B can never be the same effective principal. A requester session role that no longer exists FAILS CLOSED.
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = q."requestedBySession") THEN
    RAISE EXCEPTION 'E25_UNBLOCK_SAME_PRINCIPAL: the requester session role cannot be resolved; independence cannot be proven' USING ERRCODE = 'E2515';
  END IF;
  IF q."requestedBySession" = session_user OR pg_has_role(session_user, q."requestedBySession", 'member') OR pg_has_role(q."requestedBySession", session_user, 'member')
     OR q."requesterKey" = p_reviewer_key THEN
    RAISE EXCEPTION 'E25_UNBLOCK_SAME_PRINCIPAL: the reviewer must be independent of the requester' USING ERRCODE = 'E2515';
  END IF;

  SELECT x."escrowId", x."blockedAt", x."clearedAt" INTO b FROM "offer_capacity_blocks" x WHERE x."id" = q."blockId" FOR UPDATE;
  IF q."digest" IS DISTINCT FROM offer_capacity_unblock_digest(q."id", q."blockId", q."ownerPublicKey", q."logicalOfferId", b."blockedAt", q."evidence", q."requesterKey") THEN
    RAISE EXCEPTION 'E25_UNBLOCK_DIGEST_MISMATCH: the stored request does not match its canonical digest' USING ERRCODE = 'E2516';
  END IF;
  IF b."clearedAt" IS NOT NULL THEN
    RAISE EXCEPTION 'E25_UNBLOCK_STALE: the block of this request is already cleared' USING ERRCODE = 'E2517';
  END IF;

  -- the same standard the release used, re-derived now from persisted facts on the blocking escrow: L4 for a Gen-2 escrow,
  -- the unchanged L3 criterion for every other rail
  IF EXISTS (SELECT 1 FROM "escrows" es WHERE es."id" = b."escrowId" AND es."type"::text = 'MULTISIG_TAPROOT') THEN
    v := offer_capacity_release_proof(b."escrowId");
  ELSE
    v := offer_capacity_settlement_proof(b."escrowId");
  END IF;
  IF v LIKE 'KEEP:%' THEN
    RAISE EXCEPTION 'E25_UNBLOCK_EVIDENCE_INSUFFICIENT: %', v USING ERRCODE = 'E2518';
  END IF;
  -- the very observation the proof used must be a confirmed one, stored after this request, at most 15 minutes ago, and the last
  -- one stored for the escrow (its row is locked by the proof). Anything missing refuses: IS NOT TRUE, never NOT.
  SELECT x."kind"::text AS kind, x."dbRecordedAt" AS stamp INTO o
    FROM "escrow_release_evidence" x WHERE x."id" = substr(v, 7)::jsonb->>'releaseEvidenceId' AND x."escrowId" = b."escrowId";
  IF NOT FOUND OR o."kind" <> 'OBSERVED_CONFIRMED'
     OR offer_capacity_observation_is_fresh(o.stamp, q."requestedAt", clock_timestamp()) IS NOT TRUE
     OR offer_capacity_observation_is_latest(o.stamp, (SELECT array_agg(y."dbRecordedAt") FROM "escrow_release_evidence" y
          WHERE y."escrowId" = b."escrowId" AND y."id" <> substr(v, 7)::jsonb->>'releaseEvidenceId')) IS NOT TRUE THEN
    RAISE EXCEPTION 'E25_UNBLOCK_EVIDENCE_NOT_FRESH: the refund must be observed again after this request, at most 15 minutes before the unblock' USING ERRCODE = 'E2520';
  END IF;
  -- any unreconciled evidence (reorg, replacement, ambiguity) anywhere in the Offer's scope refuses the unblock
  SELECT e."id" INTO bad
    FROM "offer_capacity_reservations" r
    JOIN "trades" t ON t."tradeIntentId" = r."tradeIntentId"
    JOIN "escrows" e ON e."tradeId" = t."id"
   WHERE r."ownerPublicKey" = q."ownerPublicKey" AND r."logicalOfferId" = q."logicalOfferId"
     AND ( (SELECT f."kind"::text FROM "escrow_funding_evidence" f WHERE f."escrowId" = e."id" ORDER BY f."recordedAt" DESC, f."id" DESC LIMIT 1) IN ('REORGED_INVALIDATED', 'REPLACEMENT_OBSERVED', 'AMBIGUOUS')
        OR (SELECT x."kind"::text FROM "escrow_release_evidence" x WHERE x."escrowId" = e."id" ORDER BY x."recordedAt" DESC, x."id" DESC LIMIT 1) IN ('REORGED_INVALIDATED', 'REPLACEMENT_OBSERVED', 'AMBIGUOUS') )
   LIMIT 1;
  IF FOUND THEN
    RAISE EXCEPTION 'E25_UNBLOCK_SCOPE_AMBIGUOUS: unreconciled evidence remains in the Offer scope (escrow %)', bad."id" USING ERRCODE = 'E2519';
  END IF;

  UPDATE "offer_capacity_unblock_requests" SET "reviewerKey" = p_reviewer_key, "reviewerSession" = session_user, "reviewerSignature" = p_signature, "executedAt" = clock_timestamp()
   WHERE "id" = q."id" AND "executedAt" IS NULL;
  UPDATE "offer_capacity_blocks" SET "clearedAt" = clock_timestamp(), "clearedByRequestId" = q."id" WHERE "id" = q."blockId" AND "clearedAt" IS NULL;
  RETURN 'EXECUTED';
END;
$$ LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public;

REVOKE ALL ON FUNCTION escrow_release_evidence_stamp() FROM PUBLIC;
REVOKE ALL ON FUNCTION offer_capacity_observation_is_fresh(timestamptz, timestamptz, timestamptz) FROM PUBLIC;
REVOKE ALL ON FUNCTION offer_capacity_observation_is_latest(timestamptz, timestamptz[]) FROM PUBLIC;

RESET lock_timeout;

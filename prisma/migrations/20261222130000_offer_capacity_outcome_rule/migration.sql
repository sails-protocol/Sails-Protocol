-- Offer capacity: the release rule by OUTCOME. A completed sale consumes the capacity it reserved, a split stays retained until
-- it has its own rule, and only outcomes in which no volume was traded give it back:
--
--   L1  cancelled trade, no escrow                                         (unchanged)
--   L2  MULTISIG escrow refunded and never funded                          (unchanged)
--   L3  MULTISIG escrow REFUNDED, settlement proven final                  (offer_capacity_settlement_proof, unchanged and not recreated)
--   L4  MULTISIG_TAPROOT escrow REFUNDED: the recorded REFUND plan, its broadcast and the escrow's txReleaseId are the same
--       transaction, the REFUNDED transition is recorded, and the reorg sweep's latest release evidence confirms that txid at a
--       depth >= 3 (= GEN2_SPEND_CONFIRMATIONS, src/modules/open-settlement/gen2-gate.ts:12; a test pins both)
--   L5  MULTISIG_TAPROOT escrow still CREATED for a CANCELLED trade, no deposit recorded NOR observed: either no deposit address
--       ever existed (no row in gen2_escrow_policies nor gen2_escrow_public_policies), or the latest deposit absence check of the
--       policy address saw 0/0 transactions, after the cancellation, at most 10 minutes ago. An unavailable or inconclusive
--       explorer read records nothing, so the reservation stays. A late deposit keeps the existing recovery path: this changes
--       offer capacity only, never the state of any funds.
--       L5 RELEASE DISABLED PENDING DESIGN: offer_capacity_try_release returns KEEP:l5_release_disabled_pending_design for every
--       cancelled trade whose Gen-2 escrow is still CREATED. The rule, the absence table and its writer stay, with no effect.
--   COMPLETED -> KEEP:sale_consumes_capacity; SPLIT -> KEEP:split_retained_until_rule.
--
-- offer_capacity_settlement_proof is NOT recreated. The reorg-unblock reviewer (20261122133000) keeps exactly its criterion
-- for every rail but Gen-2; a Gen-2 block is judged by the L4 proof, the same one its release used. The new wrapper
-- offer_capacity_release_proof decides by outcome and calls offer_capacity_settlement_proof for L3.
-- A later invalidation blocks an L4 release (the unchanged block trigger); an L5 release is not blocked by this migration. Nothing existing is rewritten: no UPDATE
-- of any reservation (no retroactive release), and every earlier migration stays as it is.
--
-- Reversal (manual, not applied automatically):
--   recreate offer_capacity_try_release and offer_capacity_reservations_guard from 20261122132000_offer_capacity_release;
--   recreate offer_capacity_block_on_evidence and offer_capacity_execute_unblock from 20261122133000_offer_capacity_block_unblock;
--   DROP FUNCTION offer_capacity_release_proof(text);
--   DROP FUNCTION gen2_record_deposit_absence(text, text, integer, integer, integer, text);
--   DROP TABLE gen2_deposit_absence_checks; DROP FUNCTION gen2_deposit_absence_checks_stamp();

SET lock_timeout = '5s';

-- Deposit absence facts of a Gen-2 escrow address (L5). Append-only; written ONLY through gen2_record_deposit_absence below.
CREATE TABLE "gen2_deposit_absence_checks" (
    "id" TEXT NOT NULL,
    "escrowId" TEXT NOT NULL,
    "address" TEXT NOT NULL,
    "chainTxCount" INTEGER NOT NULL,
    "mempoolTxCount" INTEGER NOT NULL,
    "tipHeight" INTEGER NOT NULL,
    "checkedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "source" TEXT NOT NULL,

    CONSTRAINT "gen2_deposit_absence_checks_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "gen2_deposit_absence_checks_counts_check" CHECK ("chainTxCount" >= 0 AND "mempoolTxCount" >= 0 AND "tipHeight" > 0)
);

CREATE INDEX "gen2_deposit_absence_checks_escrowId_checkedAt_idx" ON "gen2_deposit_absence_checks"("escrowId", "checkedAt");

ALTER TABLE "gen2_deposit_absence_checks"
  ADD CONSTRAINT "gen2_deposit_absence_checks_escrowId_fkey"
  FOREIGN KEY ("escrowId") REFERENCES "escrows"("id") ON DELETE RESTRICT ON UPDATE RESTRICT;

-- checkedAt always comes from the database clock (UTC, as Prisma stores timestamps), whoever inserts.
CREATE OR REPLACE FUNCTION gen2_deposit_absence_checks_stamp()
RETURNS TRIGGER AS $$
BEGIN
  NEW."checkedAt" := clock_timestamp() AT TIME ZONE 'UTC';
  RETURN NEW;
END;
$$ LANGUAGE plpgsql SET search_path = pg_catalog, public;

CREATE TRIGGER gen2_deposit_absence_checks_stamp
BEFORE INSERT ON "gen2_deposit_absence_checks"
FOR EACH ROW
EXECUTE FUNCTION gen2_deposit_absence_checks_stamp();

CREATE TRIGGER gen2_deposit_absence_checks_immutability_guard
BEFORE UPDATE OR DELETE ON "gen2_deposit_absence_checks"
FOR EACH ROW
EXECUTE FUNCTION gen2_records_refuse_mutation();

CREATE TRIGGER gen2_deposit_absence_checks_truncate_guard
BEFORE TRUNCATE ON "gen2_deposit_absence_checks"
FOR EACH STATEMENT
EXECUTE FUNCTION gen2_records_refuse_mutation();

-- The only writer of deposit absence facts. Takes no date; checks everything the database can check: a Gen-2 escrow, the address
-- of its policy (v1 first, then v2, the order of loadPolicyEscrow), counts >= 0, and a tip height not behind the highest height
-- the node already recorded. Static SQL only; its one write is the INSERT. Returns the new fact's id.
CREATE OR REPLACE FUNCTION gen2_record_deposit_absence(p_escrow_id text, p_address text, p_chain_tx_count integer, p_mempool_tx_count integer, p_tip_height integer, p_source text)
RETURNS text AS $$
DECLARE
  e_type text;
  policy_address text;
  highest integer;
  new_id text;
BEGIN
  SELECT es."type"::text INTO e_type FROM "escrows" es WHERE es."id" = p_escrow_id;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'gen2_record_deposit_absence: escrow % not found', p_escrow_id USING ERRCODE = 'check_violation';
  END IF;
  IF e_type <> 'MULTISIG_TAPROOT' THEN
    RAISE EXCEPTION 'gen2_record_deposit_absence: escrow % is not a Gen-2 escrow', p_escrow_id USING ERRCODE = 'check_violation';
  END IF;
  policy_address := coalesce(
    (SELECT p."address" FROM "gen2_escrow_policies" p WHERE p."escrowId" = p_escrow_id),
    (SELECT p."address" FROM "gen2_escrow_public_policies" p WHERE p."escrowId" = p_escrow_id));
  IF policy_address IS NULL THEN
    RAISE EXCEPTION 'gen2_record_deposit_absence: escrow % has no deposit address', p_escrow_id USING ERRCODE = 'check_violation';
  END IF;
  IF p_address IS DISTINCT FROM policy_address THEN
    RAISE EXCEPTION 'gen2_record_deposit_absence: address is not the deposit address of escrow %', p_escrow_id USING ERRCODE = 'check_violation';
  END IF;
  IF p_chain_tx_count IS NULL OR p_chain_tx_count < 0 OR p_mempool_tx_count IS NULL OR p_mempool_tx_count < 0 THEN
    RAISE EXCEPTION 'gen2_record_deposit_absence: transaction counts must be >= 0' USING ERRCODE = 'check_violation';
  END IF;
  IF p_source IS NULL OR length(p_source) = 0 OR length(p_source) > 200 THEN
    RAISE EXCEPTION 'gen2_record_deposit_absence: source must be 1..200 characters' USING ERRCODE = 'check_violation';
  END IF;
  SELECT greatest(
    coalesce((SELECT max(a."tipHeight") FROM "gen2_deposit_absence_checks" a), 0),
    coalesce((SELECT max(x."tipHeightAtObservation") FROM "escrow_release_evidence" x), 0),
    coalesce((SELECT max(f."tipHeightAtObservation") FROM "escrow_funding_evidence" f), 0)) INTO highest;
  IF p_tip_height IS NULL OR p_tip_height < 1 OR p_tip_height < highest THEN
    RAISE EXCEPTION 'gen2_record_deposit_absence: tip height % is behind the highest recorded height %', p_tip_height, highest USING ERRCODE = 'check_violation';
  END IF;
  new_id := gen_random_uuid()::text;
  INSERT INTO "gen2_deposit_absence_checks" ("id", "escrowId", "address", "chainTxCount", "mempoolTxCount", "tipHeight", "source")
  VALUES (new_id, p_escrow_id, p_address, p_chain_tx_count, p_mempool_tx_count, p_tip_height, p_source);
  RETURN new_id;
END;
$$ LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public;

-- A release must carry one of the five kinds and a proof; the guard stays immutable for everything else.
CREATE OR REPLACE FUNCTION offer_capacity_reservations_guard()
RETURNS TRIGGER AS $$
BEGIN
  IF NEW."id" IS DISTINCT FROM OLD."id" OR NEW."ownerPublicKey" IS DISTINCT FROM OLD."ownerPublicKey" OR NEW."logicalOfferId" IS DISTINCT FROM OLD."logicalOfferId"
     OR NEW."tradeIntentId" IS DISTINCT FROM OLD."tradeIntentId" OR NEW."commitmentPairId" IS DISTINCT FROM OLD."commitmentPairId"
     OR NEW."amount" IS DISTINCT FROM OLD."amount" OR NEW."capacityRevisionObserved" IS DISTINCT FROM OLD."capacityRevisionObserved"
     OR NEW."capacityTotalAtReservation" IS DISTINCT FROM OLD."capacityTotalAtReservation" OR NEW."offerRevision" IS DISTINCT FROM OLD."offerRevision"
     OR NEW."offerEnvelopeDigest" IS DISTINCT FROM OLD."offerEnvelopeDigest" OR NEW."reservedAt" IS DISTINCT FROM OLD."reservedAt" THEN
    RAISE EXCEPTION 'offer_capacity_reservations: a reservation is immutable (id=%)', OLD."id" USING ERRCODE = 'check_violation';
  END IF;
  IF OLD."state" = 'RELEASED' THEN
    RAISE EXCEPTION 'offer_capacity_reservations: RELEASED is terminal (id=%)', OLD."id" USING ERRCODE = 'check_violation';
  END IF;
  IF NEW."state" = 'RELEASED' AND (NEW."releaseKind" NOT IN ('L1_TRADE_CANCELLED_NO_ESCROW', 'L2_NEVER_FUNDED_REFUND', 'L3_FINALIZED_SETTLEMENT',
                                                            'L4_GEN2_CONFIRMED_REFUND', 'L5_GEN2_CANCELLED_NO_DEPOSIT')
      OR NEW."releaseProof" IS NULL OR length(NEW."releaseProof") < 10) THEN
    RAISE EXCEPTION 'offer_capacity_reservations: a release needs one of the five release kinds and its proof (id=%)', OLD."id" USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

-- Invalidation evidence after a release blocks the Offer's capacity (20261122133000), now also for L4: a confirmed Gen-2
-- refund later reorged, replaced or ambiguous. L1 has no escrow and so no evidence; L5 is not added here. Body, triggers and
-- privileges otherwise unchanged.
CREATE OR REPLACE FUNCTION offer_capacity_block_on_evidence()
RETURNS TRIGGER AS $$
DECLARE
  cap record;
BEGIN
  FOR cap IN
    SELECT DISTINCT r."ownerPublicKey", r."logicalOfferId"
      FROM "offer_capacity_reservations" r
      JOIN "trades" t ON t."tradeIntentId" = r."tradeIntentId"
      JOIN "escrows" e ON e."tradeId" = t."id"
     WHERE e."id" = NEW."escrowId" AND r."state" = 'RELEASED'
       AND r."releaseKind" IN ('L2_NEVER_FUNDED_REFUND', 'L3_FINALIZED_SETTLEMENT', 'L4_GEN2_CONFIRMED_REFUND')
  LOOP
    INSERT INTO "offer_capacity_blocks" ("id", "ownerPublicKey", "logicalOfferId", "escrowId", "reason")
      VALUES (gen_random_uuid()::text, cap."ownerPublicKey", cap."logicalOfferId", NEW."escrowId", 'EVIDENCE_' || NEW."kind"::text)
      ON CONFLICT ("ownerPublicKey", "logicalOfferId", "escrowId") WHERE "clearedAt" IS NULL DO NOTHING;
  END LOOP;
  RETURN NULL;
END;
$$ LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public;

-- The release proof by outcome, wrapping the unchanged L3 proof. Returns 'FINAL:<json>' or 'KEEP:<reason>'. Not SECURITY DEFINER:
-- it runs with the rights of offer_capacity_try_release (its only caller); EXECUTE is revoked from PUBLIC and never granted.
CREATE OR REPLACE FUNCTION offer_capacity_release_proof(p_escrow_id text)
RETURNS text AS $$
DECLARE
  e record;
  b record;
  rel record;
  rel_n int;
BEGIN
  SELECT es."id", es."status"::text AS status, es."type"::text AS type, es."txLockId", es."txReleaseId" INTO e FROM "escrows" es WHERE es."id" = p_escrow_id FOR UPDATE;
  IF NOT FOUND THEN RETURN 'KEEP:escrow_not_found'; END IF;
  IF e."status" = 'COMPLETED' THEN RETURN 'KEEP:sale_consumes_capacity'; END IF;
  IF e."status" = 'SPLIT' THEN RETURN 'KEEP:split_retained_until_rule'; END IF;
  IF e."status" <> 'REFUNDED' THEN RETURN 'KEEP:escrow_not_terminal_' || e."status"; END IF;
  IF e."type" = 'MULTISIG' THEN RETURN offer_capacity_settlement_proof(e."id"); END IF;
  IF e."type" <> 'MULTISIG_TAPROOT' THEN RETURN 'KEEP:rail_without_onchain_finality_evidence'; END IF;

  -- L4: the Gen-2 confirmed refund
  PERFORM 1 FROM "disputes" d WHERE d."escrowId" = e."id" AND d."status" <> 'RESOLVED' FOR SHARE;
  IF FOUND THEN RETURN 'KEEP:open_dispute'; END IF;
  IF EXISTS (SELECT 1 FROM "escrow_pending_transactions" p WHERE p."escrowId" = e."id") THEN RETURN 'KEEP:pending_transaction'; END IF;
  IF e."txLockId" IS NULL THEN RETURN 'KEEP:gen2_no_recorded_deposit'; END IF;
  IF e."txReleaseId" IS NULL THEN RETURN 'KEEP:gen2_no_recorded_spend'; END IF;
  SELECT bc."id", bc."planId", bc."txid", pl."kind", pl."txid" AS plan_txid, pl."escrowId" AS plan_escrow_id INTO b
    FROM "gen2_spend_broadcasts" bc JOIN "gen2_spend_plans" pl ON pl."id" = bc."planId" WHERE bc."escrowId" = e."id";
  IF NOT FOUND THEN RETURN 'KEEP:gen2_no_broadcast'; END IF;
  IF b."txid" <> e."txReleaseId" OR b.plan_txid <> b."txid" OR b.plan_escrow_id <> e."id" THEN RETURN 'KEEP:gen2_broadcast_mismatch'; END IF;
  IF b."kind" <> 'REFUND' THEN RETURN 'KEEP:gen2_spend_not_refund'; END IF;
  IF NOT EXISTS (SELECT 1 FROM "escrow_events" ev WHERE ev."escrowId" = e."id" AND ev."toStatus" = 'REFUNDED') THEN
    RETURN 'KEEP:gen2_refund_transition_not_recorded';
  END IF;
  SELECT count(*) INTO rel_n FROM "escrow_release_evidence" x WHERE x."escrowId" = e."id";
  IF rel_n = 0 THEN RETURN 'KEEP:no_release_evidence'; END IF;
  IF (SELECT count(*) FROM "escrow_release_evidence" x WHERE x."escrowId" = e."id" AND x."recordedAt" = (SELECT max(x2."recordedAt") FROM "escrow_release_evidence" x2 WHERE x2."escrowId" = e."id")) > 1 THEN
    RETURN 'KEEP:release_evidence_tie';
  END IF;
  SELECT x."id", x."kind"::text AS kind, x."txid", x."observedAtHeight", x."tipHeightAtObservation" INTO rel
    FROM "escrow_release_evidence" x WHERE x."escrowId" = e."id" ORDER BY x."recordedAt" DESC, x."id" DESC LIMIT 1;
  IF rel."kind" NOT IN ('OBSERVED_CONFIRMED', 'RECONFIRMED') THEN RETURN 'KEEP:release_not_confirmed_or_reorged'; END IF;
  IF rel."txid" IS DISTINCT FROM e."txReleaseId" THEN RETURN 'KEEP:release_evidence_other_txid'; END IF;
  -- 3 = GEN2_SPEND_CONFIRMATIONS (src/modules/open-settlement/gen2-gate.ts:12); the test pins both
  IF rel."observedAtHeight" IS NULL OR rel."tipHeightAtObservation" IS NULL OR rel."tipHeightAtObservation" < rel."observedAtHeight"
     OR (rel."tipHeightAtObservation" - rel."observedAtHeight" + 1) < 3 THEN RETURN 'KEEP:release_not_deep_enough'; END IF;
  RETURN 'FINAL:' || format('{"rule":"L4","escrowId":"%s","planId":"%s","broadcastTxid":"%s","releaseEvidenceId":"%s","observedAtHeight":%s,"tipHeightAtObservation":%s,"required":3}',
        e."id", b."planId", b."txid", rel."id", rel."observedAtHeight", rel."tipHeightAtObservation");
END;
$$ LANGUAGE plpgsql SET search_path = pg_catalog, public;

-- The reorg unblock (20261122133000) judges a Gen-2 block by the L4 proof. Only that branch changes; independence, digest,
-- staleness and the Offer-scope evidence check are unchanged, and the unblock still needs a request and an independent reviewer.
CREATE OR REPLACE FUNCTION offer_capacity_execute_unblock(p_request_id text, p_reviewer_key text, p_signature text)
RETURNS text AS $$
DECLARE
  q record;
  b record;
  v text;
  bad record;
BEGIN
  IF NOT pg_has_role(session_user, 'sails_capacity_reviewer', 'member') THEN
    RAISE EXCEPTION 'E25_UNBLOCK_NOT_REVIEWER: only the reviewer role may execute an unblock' USING ERRCODE = 'E2512';
  END IF;
  IF p_reviewer_key IS NULL OR p_reviewer_key !~ '^[0-9a-f]{64}$' OR p_signature IS NULL OR p_signature !~ '^[0-9a-f]{128}$' THEN
    RAISE EXCEPTION 'E25_UNBLOCK_BAD_SIGNATURE_SHAPE: reviewer key (64 hex) and signature (128 hex) are required' USING ERRCODE = 'E2513';
  END IF;

  SELECT x."id", x."blockId", x."ownerPublicKey", x."logicalOfferId", x."evidence", x."requesterKey", x."requestedBySession", x."digest", x."executedAt"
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

CREATE OR REPLACE FUNCTION offer_capacity_try_release(p_trade_intent_id text)
RETURNS text AS $$
DECLARE
  r record;
  cur_state text;
  t record;
  e record;
  policy_address text;
  a record;
  kind text;
  proof text;
  v text;
BEGIN
  SELECT x."id", x."ownerPublicKey", x."logicalOfferId", x."state" INTO r FROM "offer_capacity_reservations" x WHERE x."tradeIntentId" = p_trade_intent_id;
  IF NOT FOUND THEN RETURN 'NOOP:no_reservation'; END IF;
  IF r."state" = 'RELEASED' THEN RETURN 'NOOP:already_released'; END IF;

  -- 1) capacity row, then re-read the reservation under the lock (a concurrent release/reserve is serialized here)
  PERFORM 1 FROM "offer_capacity" c WHERE c."ownerPublicKey" = r."ownerPublicKey" AND c."logicalOfferId" = r."logicalOfferId" FOR UPDATE;
  SELECT x."state" INTO cur_state FROM "offer_capacity_reservations" x WHERE x."id" = r."id" FOR UPDATE;
  IF cur_state = 'RELEASED' THEN RETURN 'NOOP:already_released'; END IF;

  -- 2) the trade, FOR UPDATE: its committed status is read under a lock that conflicts with a concurrent escrow INSERT's FK check
  SELECT tr."id", tr."status"::text AS status, tr."cancelledAt" INTO t FROM "trades" tr WHERE tr."tradeIntentId" = p_trade_intent_id FOR UPDATE;
  IF NOT FOUND THEN RETURN 'KEEP:trade_not_found'; END IF;

  -- 3) the escrow of the trade (if any), locked; its disputes FOR SHARE
  SELECT es."id", es."status"::text AS status, es."type"::text AS type, es."multisigAddr", es."txLockId", es."txReleaseId", es."feePolicyVersionId"
    INTO e FROM "escrows" es WHERE es."tradeId" = t."id" FOR UPDATE;

  IF NOT FOUND THEN
    IF t."status" = 'CANCELLED' THEN
      kind := 'L1_TRADE_CANCELLED_NO_ESCROW';
      proof := format('{"rule":"L1","tradeId":"%s","tradeStatus":"CANCELLED","escrow":null}', t."id");
    ELSE RETURN 'KEEP:no_escrow_but_trade_not_cancelled'; END IF;
  ELSIF e."type" = 'MULTISIG' AND e."status" = 'REFUNDED' AND e."multisigAddr" IS NULL AND e."txLockId" IS NULL AND e."txReleaseId" IS NULL
       AND NOT EXISTS (SELECT 1 FROM "disputes" d WHERE d."escrowId" = e."id")
       AND NOT EXISTS (SELECT 1 FROM "escrow_pending_transactions" p WHERE p."escrowId" = e."id")
       AND NOT EXISTS (SELECT 1 FROM "escrow_funding_evidence" f WHERE f."escrowId" = e."id")
       AND NOT EXISTS (SELECT 1 FROM "escrow_release_evidence" x WHERE x."escrowId" = e."id")
       AND NOT EXISTS (SELECT 1 FROM "wdk_transfer_attempts" w WHERE w."escrowId" = e."id")
       AND NOT EXISTS (SELECT 1 FROM "fee_collection_evidence" fe JOIN "fee_obligations" fo ON fo."id" = fe."feeObligationId" WHERE fo."escrowId" = e."id") THEN
    kind := 'L2_NEVER_FUNDED_REFUND';
    proof := format('{"rule":"L2","escrowId":"%s","status":"REFUNDED","addressAssigned":false,"fundingEvidence":0,"releaseEvidence":0}', e."id");
  ELSIF e."type" = 'MULTISIG_TAPROOT' AND e."status" = 'CREATED' THEN
    -- L5: a cancelled Gen-2 trade whose escrow never received a deposit, recorded nor observed
    IF t."status" <> 'CANCELLED' THEN RETURN 'KEEP:escrow_not_terminal_CREATED'; END IF;
    -- L5 release disabled pending design: the reservation stays. The rule below and the absence facts are kept, with no effect.
    RETURN 'KEEP:l5_release_disabled_pending_design';
    IF e."txLockId" IS NOT NULL OR e."txReleaseId" IS NOT NULL
       OR EXISTS (SELECT 1 FROM "disputes" d WHERE d."escrowId" = e."id")
       OR EXISTS (SELECT 1 FROM "escrow_pending_transactions" p WHERE p."escrowId" = e."id")
       OR EXISTS (SELECT 1 FROM "escrow_funding_evidence" f WHERE f."escrowId" = e."id")
       OR EXISTS (SELECT 1 FROM "escrow_release_evidence" x WHERE x."escrowId" = e."id")
       OR EXISTS (SELECT 1 FROM "gen2_spend_plans" pl WHERE pl."escrowId" = e."id")
       OR EXISTS (SELECT 1 FROM "gen2_spend_broadcasts" bc WHERE bc."escrowId" = e."id")
       OR EXISTS (SELECT 1 FROM "gen2_destination_authorizations" da WHERE da."escrowId" = e."id") THEN
      RETURN 'KEEP:gen2_deposit_not_proven_absent';
    END IF;
    policy_address := coalesce(
      (SELECT p."address" FROM "gen2_escrow_policies" p WHERE p."escrowId" = e."id"),
      (SELECT p."address" FROM "gen2_escrow_public_policies" p WHERE p."escrowId" = e."id"));
    IF policy_address IS NULL THEN
      proof := format('{"rule":"L5","escrowId":"%s","tradeId":"%s","address":null,"absenceCheckId":null}', e."id", t."id");
    ELSE
      IF (SELECT count(*) FROM "gen2_deposit_absence_checks" ac WHERE ac."escrowId" = e."id"
            AND ac."checkedAt" = (SELECT max(ac2."checkedAt") FROM "gen2_deposit_absence_checks" ac2 WHERE ac2."escrowId" = e."id")) > 1 THEN
        RETURN 'KEEP:absence_check_tie';
      END IF;
      SELECT ac."id", ac."address", ac."chainTxCount", ac."mempoolTxCount", ac."checkedAt" INTO a
        FROM "gen2_deposit_absence_checks" ac WHERE ac."escrowId" = e."id" ORDER BY ac."checkedAt" DESC, ac."id" DESC LIMIT 1;
      -- the latest fact only: a later observation of any transaction keeps the reservation; 10 minutes is the freshness limit
      IF NOT FOUND OR a."address" <> policy_address OR a."chainTxCount" <> 0 OR a."mempoolTxCount" <> 0
         OR t."cancelledAt" IS NULL OR a."checkedAt" <= t."cancelledAt"
         OR a."checkedAt" < (clock_timestamp() AT TIME ZONE 'UTC') - interval '10 minutes' THEN
        RETURN 'KEEP:gen2_deposit_not_proven_absent';
      END IF;
      proof := format('{"rule":"L5","escrowId":"%s","tradeId":"%s","address":"%s","absenceCheckId":"%s"}', e."id", t."id", policy_address, a."id");
    END IF;
    kind := 'L5_GEN2_CANCELLED_NO_DEPOSIT';
  ELSE
    v := offer_capacity_release_proof(e."id");
    IF v LIKE 'KEEP:%' THEN RETURN v; END IF;
    proof := substr(v, 7);
    kind := CASE WHEN e."type" = 'MULTISIG_TAPROOT' THEN 'L4_GEN2_CONFIRMED_REFUND' ELSE 'L3_FINALIZED_SETTLEMENT' END;
  END IF;

  UPDATE "offer_capacity_reservations" SET "state" = 'RELEASED', "releasedAt" = clock_timestamp(), "releaseKind" = kind, "releaseProof" = proof
   WHERE "id" = r."id" AND "state" = 'RESERVED';
  RETURN 'RELEASED:' || kind;
END;
$$ LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public;

REVOKE ALL ON TABLE "gen2_deposit_absence_checks" FROM PUBLIC;
REVOKE ALL ON FUNCTION gen2_deposit_absence_checks_stamp() FROM PUBLIC;
REVOKE ALL ON FUNCTION gen2_record_deposit_absence(text, text, integer, integer, integer, text) FROM PUBLIC;
REVOKE ALL ON FUNCTION offer_capacity_release_proof(text) FROM PUBLIC;
REVOKE ALL ON FUNCTION offer_capacity_try_release(text) FROM PUBLIC;

RESET lock_timeout;

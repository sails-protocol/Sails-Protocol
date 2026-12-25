-- Runtime privilege matrix (CTO 221/225). Run as sails_migrator after every
-- `prisma migrate deploy` (scripts/migrate-deploy-safe.sh does it). Idempotent.
--
-- Every table in schema public has exactly one class below. The runtime role
-- (sails_runtime) gets only what its class allows; there are no default
-- privileges, so a table added by a new migration is unreachable by the
-- runtime until it is classified here, and this script refuses to run while
-- any table is unclassified (fail-closed). Classes:
--   read           SELECT                          (frozen by trigger)
--   append         SELECT, INSERT                  (append-only / write-once)
--   mutable        SELECT, INSERT, UPDATE          (column guards stay in triggers)
--   append_delete  SELECT, INSERT, DELETE          (rows written once, then retired)
--   mutable_delete SELECT, INSERT, UPDATE, DELETE  (none today)
-- TRUNCATE, REFERENCES, TRIGGER and any DDL are never granted. The class is
-- the least privilege the runtime code needs today (writes inventoried in
-- src/ on 2026-11-15); widening one is a reviewed change to this file.
-- A few append-only tables have a single column the runtime may set once; that
-- column alone gets UPDATE (runtime_column_update below), never the table.
-- The script fails if sails_runtime does not exist: scripts/migrate-deploy-safe.sh
-- only calls it once MIGRATION_DATABASE_URL marks the database as segregated.
--
-- The classification applied here is also recorded in schema sails_meta
-- (runtime_table_class, runtime_column_update), readable by the runtime: the
-- boot check (src/common/database/runtime-privileges.ts) compares the runtime's
-- EFFECTIVE table and column privileges against it, so there is one inventory
-- and a stray grant made between deploys is refused at the next boot.
DO $grants$
DECLARE
  runtime_role constant text := 'sails_runtime';
  r record;
  -- F4 (invariant 3b): columns of "escrows" that the runtime may NEVER write. The two legacy marks are written only by the cut
  -- migration; commitmentPairId is set at INSERT and never updated. A table-level INSERT/UPDATE grant cannot carve a column out
  -- (REVOKE of a column does nothing under a table-level grant), so "escrows" gets COLUMN-level INSERT and UPDATE below.
  escrows_no_insert constant text[] := ARRAY['legacyPreCommitmentAt', 'addressPresentAtCutAt'];
  escrows_no_update constant text[] := ARRAY['legacyPreCommitmentAt', 'addressPresentAtCutAt', 'commitmentPairId'];
  escrows_insert_cols text;
  escrows_update_cols text;
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = runtime_role) THEN
    RAISE EXCEPTION 'role % does not exist: run scripts/db/bootstrap-roles.js before the runtime grants', runtime_role;
  END IF;

  CREATE SCHEMA IF NOT EXISTS sails_meta;
  REVOKE ALL ON SCHEMA sails_meta FROM PUBLIC;
  CREATE TABLE IF NOT EXISTS sails_meta.runtime_table_class (table_name text PRIMARY KEY, class text NOT NULL
    CHECK (class IN ('read', 'append', 'mutable', 'append_delete', 'mutable_delete')));
  CREATE TABLE IF NOT EXISTS sails_meta.runtime_column_update (table_name text, column_name text, PRIMARY KEY (table_name, column_name));
  DELETE FROM sails_meta.runtime_table_class;
  DELETE FROM sails_meta.runtime_column_update;
  INSERT INTO sails_meta.runtime_table_class VALUES
    -- frozen legacy fee distribution (20260823020000 write freeze)
    ('fee_distributions', 'read'),
    ('fee_distribution_batches', 'read'),
    ('fee_distribution_batch_items', 'read'),
    -- append-only / write-once records
    ('offer_envelopes', 'append'),
    ('escrow_payout_destinations', 'append'),
    ('gen2_escrow_keys', 'append'),
    ('gen2_escrow_leaf_keys', 'append'),
    ('gen2_escrow_policies', 'append'),
    ('gen2_escrow_public_policies', 'append'),
    ('gen2_key_possessions', 'append'),
    ('gen2_descriptor_confirmations', 'append'),
    ('gen2_recovery_file_records', 'append'),
    ('gen2_operator_sets', 'append'),
    ('gen2_destination_authorizations', 'append'),
    ('gen2_spend_signatures', 'append'),
    ('gen2_spend_plans', 'append'),
    ('gen2_spend_broadcasts', 'append'),
    ('gen2_deposit_absence_checks', 'read'), -- capacity L5: the runtime only READS deposit absence facts; it writes them solely through the SECURITY DEFINER gen2_record_deposit_absence (never 'append')
    ('escrow_pending_round_retirements', 'append'),
    ('entitlement_ledger_entries', 'append'),
    ('distribution_policy_recipients', 'append'),
    ('distribution_recipients', 'append'),
    ('fee_collection_evidence', 'append'),
    ('escrow_funding_evidence', 'append'),
    ('escrow_release_evidence', 'append'),
    ('escrow_events', 'append'),
    ('durable_events', 'append'),
    ('event_projection_claims', 'append'),
    ('correspondence_evaluations', 'append'),
    ('messages', 'append'),
    ('reputation_events', 'append'),
    ('capability_execution_authorizations', 'append'),
    ('economic_disposition_authorizations', 'append'),
    ('claims', 'append'),
    ('proofs', 'append'),
    ('verifications', 'append'),
    ('custody_attestations', 'append'), -- + UPDATE (supersededAt) only, see runtime_column_update
    ('intent_events', 'append'),        -- + UPDATE (publishedAt) only: hash-chained history, publication marker
    ('deployment_mode', 'read'),        -- F4 gate 3: environment marker; the runtime may only READ it (the MOCK exemption of the escrow trigger depends on it)
    ('offer_capacity', 'append'),       -- M-1b: + UPDATE of the declaration columns only; the BLOCK columns are written solely by the SECURITY DEFINER evidence trigger and the reviewer function
    ('offer_capacity_reservations', 'read'), -- M-1b: the runtime only READS reservations; the reservation is written by the SECURITY DEFINER COMMITTED trigger function (GK B4), released by the slice-3 path
    ('offer_capacity_unblock_requests', 'read'), -- M-1b: append-only trail written ONLY by the SECURITY DEFINER request/execute functions
    ('offer_capacity_blocks', 'read'), -- M-1b: append-only reorg block table, written ONLY by the SECURITY DEFINER evidence trigger and the reviewer function
    ('console_audit_events', 'append'),  -- Sails Console access trail
    ('commitment_pairs', 'append'),     -- E25/E26 F3: + UPDATE of the signing/withdraw columns only; the pair itself is immutable (trigger)
    -- mutable state (write-once columns are still guarded by triggers)
    ('payout_batches', 'mutable'),
    ('payout_batch_items', 'append'),
    ('payout_batch_entries', 'mutable'),
    ('payout_carries', 'mutable'),
    ('users', 'mutable'),
    ('console_accounts', 'mutable'),
    ('console_grants', 'mutable'),
    ('console_invites', 'mutable'),
    ('console_passkeys', 'mutable'),
    ('console_wallet_bindings', 'mutable'),
    ('offers', 'mutable'),
    ('trades', 'mutable'),
    ('escrows', 'mutable'),
    ('wdk_transfer_attempts', 'mutable'),
    ('signature_collection_finalization_attempts', 'mutable'),
    ('fee_policy_versions', 'mutable'),
    ('fee_obligations', 'mutable'),
    ('distribution_policy_versions', 'mutable'),
    ('disputes', 'mutable'),
    ('dispute_transition_outbox', 'mutable'),
    ('dispute_appeal_fees', 'mutable'),
    ('arbiter_profiles', 'mutable'),
    ('payment_accounts', 'mutable'),
    ('payout_addresses', 'mutable'),
    ('vouches', 'mutable'),
    ('intents', 'mutable'),
    ('capability_grants', 'mutable'),
    ('escrow_release_approvals', 'mutable'),
    ('escrow_participant_keys', 'mutable'),
    ('escrow_transaction_signatures', 'mutable'),
    ('evidence_references', 'mutable'),
    ('idempotency_keys', 'mutable'),
    -- rows the runtime creates and later deletes, never updates
    ('escrow_pending_transactions', 'append_delete'),
    ('semantic_transition_records', 'append_delete');

  -- One-time column transitions the trigger already constrains (NULL -> timestamp).
  INSERT INTO sails_meta.runtime_column_update VALUES
    ('custody_attestations', 'supersededAt'), -- custody-attestation-repository.ts create(): supersedes the previous attestation
    ('intent_events', 'publishedAt'),         -- intent-repository.ts markEventPublished()/publishOwedEvent()
    -- E25/E26 F3 (commitment-pair.service.ts signPair()/withdrawPair()): one UPDATE per party writes its two
    -- signatures and its stamp once (NULL -> value), plus the state; the trigger refuses everything else.
    ('offer_capacity', 'capacityTotal'), ('offer_capacity', 'capacityRevision'), ('offer_capacity', 'declaredAt'),
    ('offer_capacity', 'declaration'), ('offer_capacity', 'declarationSignature'), ('offer_capacity', 'updatedAt'),
    ('commitment_pairs', 'state'),
    ('commitment_pairs', 'committedAnchorRef'),
    ('commitment_pairs', 'makerTradeSig'),
    ('commitment_pairs', 'makerArbitrationSig'),
    ('commitment_pairs', 'makerReceivedAt'),
    ('commitment_pairs', 'takerTradeSig'),
    ('commitment_pairs', 'takerArbitrationSig'),
    ('commitment_pairs', 'takerReceivedAt'),
    ('commitment_pairs', 'withdrawnBy'),
    ('commitment_pairs', 'withdrawProof');

  FOR r IN
    SELECT t.tablename FROM pg_tables t
    WHERE t.schemaname = 'public' AND t.tablename <> '_prisma_migrations'
      AND NOT EXISTS (SELECT 1 FROM sails_meta.runtime_table_class c WHERE c.table_name = t.tablename)
  LOOP
    RAISE EXCEPTION 'table public.% has no runtime privilege class: add it to scripts/db/runtime-grants.sql', r.tablename;
  END LOOP;
  FOR r IN
    SELECT c.table_name FROM sails_meta.runtime_table_class c
    WHERE NOT EXISTS (SELECT 1 FROM pg_tables t WHERE t.schemaname = 'public' AND t.tablename = c.table_name)
  LOOP
    RAISE EXCEPTION 'classified table public.% does not exist: remove it from scripts/db/runtime-grants.sql', r.table_name;
  END LOOP;

  EXECUTE format('GRANT CONNECT ON DATABASE %I TO %I', current_database(), runtime_role);
  EXECUTE format('REVOKE CREATE ON SCHEMA public FROM PUBLIC');
  EXECUTE format('REVOKE CREATE ON SCHEMA public FROM %I', runtime_role);
  EXECUTE format('GRANT USAGE ON SCHEMA public TO %I', runtime_role);
  EXECUTE format('REVOKE ALL ON ALL TABLES IN SCHEMA public FROM %I', runtime_role);
  EXECUTE 'REVOKE ALL ON ALL TABLES IN SCHEMA public FROM PUBLIC';
  -- A table-level REVOKE also revokes every column-level grant on that table (PostgreSQL REVOKE semantics), so
  -- stale column grants are cleared here too; tests/integration/runtimePrivileges.test.ts proves it (MG1/MG2).
  EXECUTE format('REVOKE ALL ON ALL SEQUENCES IN SCHEMA public FROM %I', runtime_role);
  EXECUTE format('GRANT USAGE, SELECT ON ALL SEQUENCES IN SCHEMA public TO %I', runtime_role);

  FOR r IN SELECT table_name, class FROM sails_meta.runtime_table_class LOOP
    EXECUTE format('GRANT %s ON public.%I TO %I',
      CASE r.class
        WHEN 'read' THEN 'SELECT'
        WHEN 'append' THEN 'SELECT, INSERT'
        WHEN 'mutable' THEN 'SELECT, INSERT, UPDATE'
        WHEN 'append_delete' THEN 'SELECT, INSERT, DELETE'
        WHEN 'mutable_delete' THEN 'SELECT, INSERT, UPDATE, DELETE'
      END, r.table_name, runtime_role);
  END LOOP;
  FOR r IN SELECT u.table_name, u.column_name FROM sails_meta.runtime_column_update u LOOP
    EXECUTE format('GRANT UPDATE (%I) ON public.%I TO %I', r.column_name, r.table_name, runtime_role);
  END LOOP;
  -- F4: "escrows" keeps its class (mutable: SELECT, INSERT, UPDATE) but INSERT and UPDATE become COLUMN-level, minus the columns
  -- above. The boot check only flags a privilege BEYOND the class, so this subset passes it unchanged. SELECT stays table-level.
  SELECT string_agg(quote_ident(a.attname), ', ' ORDER BY a.attnum) INTO escrows_insert_cols
    FROM pg_attribute a
    WHERE a.attrelid = 'public.escrows'::regclass AND a.attnum > 0 AND NOT a.attisdropped AND a.attname <> ALL (escrows_no_insert);
  SELECT string_agg(quote_ident(a.attname), ', ' ORDER BY a.attnum) INTO escrows_update_cols
    FROM pg_attribute a
    WHERE a.attrelid = 'public.escrows'::regclass AND a.attnum > 0 AND NOT a.attisdropped AND a.attname <> ALL (escrows_no_update);
  EXECUTE format('REVOKE INSERT, UPDATE ON public.escrows FROM %I', runtime_role);
  EXECUTE format('GRANT INSERT (%s) ON public.escrows TO %I', escrows_insert_cols, runtime_role);
  EXECUTE format('GRANT UPDATE (%s) ON public.escrows TO %I', escrows_update_cols, runtime_role);
  -- Read-only for the runtime: the boot check reads the recorded classification.
  EXECUTE format('GRANT USAGE ON SCHEMA sails_meta TO %I', runtime_role);
  EXECUTE format('REVOKE ALL ON ALL TABLES IN SCHEMA sails_meta FROM %I', runtime_role);
  EXECUTE format('GRANT SELECT ON sails_meta.runtime_table_class, sails_meta.runtime_column_update TO %I', runtime_role);
  -- The callable SECURITY DEFINER functions belong to named roles only: the same state the migrations leave, set again on every run.
  -- Direct grants stay (the requester's and the reviewer's, docs/DEPLOYMENT.md 6.3). Never ON ALL FUNCTIONS: triggers call some as the writer.
  EXECUTE 'REVOKE EXECUTE ON FUNCTION offer_capacity_request_unblock(text, jsonb, text) FROM PUBLIC';
  EXECUTE 'REVOKE EXECUTE ON FUNCTION offer_capacity_execute_unblock(text, text, text), offer_capacity_try_release(text), offer_capacity_settlement_proof(text), gen2_record_deposit_absence(text, text, integer, integer, integer, text) FROM PUBLIC';
  -- The functions only triggers or other functions use belong to nobody else: also the state the migrations leave.
  EXECUTE 'REVOKE EXECUTE ON FUNCTION commitment_pairs_reserve_capacity(), offer_capacity_block_on_evidence(), gen2_deposit_absence_checks_stamp(), escrow_release_evidence_stamp(), '
    || 'offer_capacity_release_proof(text), offer_capacity_unblock_digest(text, text, text, text, timestamptz, jsonb, text), '
    || 'offer_capacity_observation_is_fresh(timestamptz, timestamptz, timestamptz), offer_capacity_observation_is_latest(timestamptz, timestamptz[]) FROM PUBLIC';
  EXECUTE format('REVOKE EXECUTE ON FUNCTION offer_capacity_request_unblock(text, jsonb, text) FROM %I', runtime_role);
  EXECUTE format('GRANT EXECUTE ON FUNCTION offer_capacity_try_release(text) TO %I', runtime_role);
  -- Capacity L5 (migration 20261222130000): the one writer of deposit absence facts; EXECUTE is revoked from PUBLIC by that migration.
  EXECUTE format('GRANT EXECUTE ON FUNCTION gen2_record_deposit_absence(text, text, integer, integer, integer, text) TO %I', runtime_role);
  -- R7 (CTO 31 CP079 D3): the runtime reads the migration bookkeeping ONLY through this function (migration 20261129120000); SELECT on _prisma_migrations stays ungranted.
  EXECUTE format('REVOKE ALL ON FUNCTION public.sails_migration_state() FROM PUBLIC');
  EXECUTE format('GRANT EXECUTE ON FUNCTION public.sails_migration_state() TO %I', runtime_role);
END
$grants$;

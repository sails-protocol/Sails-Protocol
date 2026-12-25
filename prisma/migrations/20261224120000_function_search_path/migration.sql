-- One form for the search_path setting of the functions that set their own, the same convention sails_migration_state follows.
--
-- Only the setting changes: no function body, permission, table or row. Applying it twice gives the same result, and the previous
-- node version works on this schema. A later CREATE OR REPLACE of one of these functions must repeat the setting
-- (tests/integration/f4RuntimeGrants.test.ts checks it).
--
-- Reversal (manual, not applied automatically): the same statements with search_path = pg_catalog, public.

SET lock_timeout = '5s';

ALTER FUNCTION commitment_pairs_reserve_capacity() SET search_path = pg_catalog, public, pg_temp;
ALTER FUNCTION offer_capacity_block_on_evidence() SET search_path = pg_catalog, public, pg_temp;
ALTER FUNCTION offer_capacity_settlement_proof(text) SET search_path = pg_catalog, public, pg_temp;
ALTER FUNCTION offer_capacity_try_release(text) SET search_path = pg_catalog, public, pg_temp;
ALTER FUNCTION offer_capacity_request_unblock(text, jsonb, text) SET search_path = pg_catalog, public, pg_temp;
ALTER FUNCTION offer_capacity_execute_unblock(text, text, text) SET search_path = pg_catalog, public, pg_temp;
ALTER FUNCTION gen2_record_deposit_absence(text, text, integer, integer, integer, text) SET search_path = pg_catalog, public, pg_temp;
ALTER FUNCTION offer_capacity_release_proof(text) SET search_path = pg_catalog, public, pg_temp;
ALTER FUNCTION offer_capacity_observation_is_fresh(timestamptz, timestamptz, timestamptz) SET search_path = pg_catalog, public, pg_temp;
ALTER FUNCTION offer_capacity_observation_is_latest(timestamptz, timestamptz[]) SET search_path = pg_catalog, public, pg_temp;
ALTER FUNCTION escrow_release_evidence_stamp() SET search_path = pg_catalog, public, pg_temp;
ALTER FUNCTION gen2_deposit_absence_checks_stamp() SET search_path = pg_catalog, public, pg_temp;

RESET lock_timeout;

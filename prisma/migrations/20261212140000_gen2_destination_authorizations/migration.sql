-- Gen-2 Taproot escrow: each party's payout destination authorization.
-- A destination authorization is signed on the party's device with its escrow key, for one escrow, one funded outpoint
-- and one address; anyone holding the policy re-verifies it. Write-once: an authorized address is final.
-- Additive: one new append-only table, no existing row touched. Reuses gen2_records_refuse_mutation() (20261212120000).
--
-- Reversal (manual, refused while a destination exists, by design):
--   DROP TABLE "gen2_destination_authorizations";

SET lock_timeout = '5s';

CREATE TABLE "gen2_destination_authorizations" (
  "id" TEXT NOT NULL,
  "escrowId" TEXT NOT NULL,
  "role" TEXT NOT NULL,
  "fundingTxid" TEXT NOT NULL,
  "fundingVout" INTEGER NOT NULL,
  "address" TEXT NOT NULL,
  "signature" TEXT NOT NULL,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "gen2_destination_authorizations_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "gen2_destination_authorizations_role_check" CHECK ("role" IN ('BUYER', 'SELLER')),
  CONSTRAINT "gen2_destination_authorizations_txid_check" CHECK ("fundingTxid" ~ '^[0-9a-f]{64}$'),
  CONSTRAINT "gen2_destination_authorizations_vout_check" CHECK ("fundingVout" >= 0),
  CONSTRAINT "gen2_destination_authorizations_signature_check" CHECK ("signature" ~ '^[0-9a-f]{128}$')
);

CREATE UNIQUE INDEX "gen2_destination_authorizations_escrowId_role_key" ON "gen2_destination_authorizations"("escrowId", "role");

ALTER TABLE "gen2_destination_authorizations"
  ADD CONSTRAINT "gen2_destination_authorizations_escrowId_fkey"
  FOREIGN KEY ("escrowId") REFERENCES "escrows"("id") ON DELETE RESTRICT ON UPDATE RESTRICT;

CREATE TRIGGER gen2_destination_authorizations_immutability_guard
BEFORE UPDATE OR DELETE ON "gen2_destination_authorizations"
FOR EACH ROW
EXECUTE FUNCTION gen2_records_refuse_mutation();

CREATE TRIGGER gen2_destination_authorizations_truncate_guard
BEFORE TRUNCATE ON "gen2_destination_authorizations"
FOR EACH STATEMENT
EXECUTE FUNCTION gen2_records_refuse_mutation();

RESET lock_timeout;

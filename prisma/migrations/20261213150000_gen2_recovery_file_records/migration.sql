-- Gen-2 Taproot escrow: a party's signer confirmed it generated the escrow recovery file for the bound deposit. Additive:
-- one new append-only table. The node never receives the file and does not record that the person saved it; a missing
-- record blocks nothing (deposit, payout address, release, refund and dispute do not read it).
-- Reuses gen2_records_refuse_mutation() (20261212120000).
--
-- Reversal (manual, refused while a record exists, by design):
--   DROP TABLE "gen2_recovery_file_records";

SET lock_timeout = '5s';

CREATE TABLE "gen2_recovery_file_records" (
  "id" TEXT NOT NULL,
  "escrowId" TEXT NOT NULL,
  "role" TEXT NOT NULL,
  "fundingTxid" TEXT NOT NULL,
  "fundingVout" INTEGER NOT NULL,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "gen2_recovery_file_records_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "gen2_recovery_file_records_role_check" CHECK ("role" IN ('BUYER', 'SELLER')),
  CONSTRAINT "gen2_recovery_file_records_txid_check" CHECK ("fundingTxid" ~ '^[0-9a-f]{64}$'),
  CONSTRAINT "gen2_recovery_file_records_vout_check" CHECK ("fundingVout" >= 0)
);

CREATE UNIQUE INDEX "gen2_recovery_file_records_escrowId_role_key" ON "gen2_recovery_file_records"("escrowId", "role");

ALTER TABLE "gen2_recovery_file_records"
  ADD CONSTRAINT "gen2_recovery_file_records_escrowId_fkey"
  FOREIGN KEY ("escrowId") REFERENCES "escrows"("id") ON DELETE RESTRICT ON UPDATE RESTRICT;

CREATE TRIGGER gen2_recovery_file_records_immutability_guard
BEFORE UPDATE OR DELETE ON "gen2_recovery_file_records"
FOR EACH ROW
EXECUTE FUNCTION gen2_records_refuse_mutation();

CREATE TRIGGER gen2_recovery_file_records_truncate_guard
BEFORE TRUNCATE ON "gen2_recovery_file_records"
FOR EACH STATEMENT
EXECUTE FUNCTION gen2_records_refuse_mutation();

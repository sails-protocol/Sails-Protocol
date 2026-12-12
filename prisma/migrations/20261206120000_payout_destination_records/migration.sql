-- Party-signed payout destinations for new MULTISIG escrows, and the version of the authority decision a dispute holds.
--
-- escrows."payoutRecordsRequired": added as false for every existing row (no backfill: they keep today's flow), then
-- the default becomes true, so any escrow created from now on, by any path, requires the records unless the code says
-- otherwise. Write-once: it never changes after the insert.
-- escrow_payout_destinations: append-only. One record per (escrow, role, signing key); the record of the key that is
-- current when the deposit address is committed is the one that counts. Never updated or deleted.
-- disputes."authorityDecisionVersion": NULL is the existing decision format; 2 is the decision bound to the funding
-- outpoint. Cleared with the other authority fields when an appeal reopens the dispute.
--
-- Reversal (manual, not applied automatically):
--   DROP TABLE "escrow_payout_destinations"; DROP FUNCTION escrow_payout_destinations_refuse_mutation();
--   DROP TRIGGER escrows_payout_records_required_guard ON "escrows"; DROP FUNCTION escrows_payout_records_required_fixed();
--   ALTER TABLE "escrows" DROP COLUMN "payoutRecordsRequired"; ALTER TABLE "disputes" DROP COLUMN "authorityDecisionVersion";

SET lock_timeout = '5s';

ALTER TABLE "escrows" ADD COLUMN "payoutRecordsRequired" BOOLEAN NOT NULL DEFAULT false;
ALTER TABLE "escrows" ALTER COLUMN "payoutRecordsRequired" SET DEFAULT true;

CREATE OR REPLACE FUNCTION escrows_payout_records_required_fixed()
RETURNS TRIGGER AS $$
BEGIN
  IF NEW."payoutRecordsRequired" IS DISTINCT FROM OLD."payoutRecordsRequired" THEN
    RAISE EXCEPTION 'escrows: payoutRecordsRequired is fixed at creation (id=%)', OLD.id USING ERRCODE = 'integrity_constraint_violation';
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

CREATE TRIGGER escrows_payout_records_required_guard
BEFORE UPDATE OF "payoutRecordsRequired" ON "escrows"
FOR EACH ROW
EXECUTE FUNCTION escrows_payout_records_required_fixed();

CREATE TABLE "escrow_payout_destinations" (
  "id" TEXT NOT NULL,
  "escrowId" TEXT NOT NULL,
  "role" TEXT NOT NULL,
  "destination" TEXT NOT NULL,
  "network" TEXT NOT NULL,
  "commitmentDigest" TEXT NOT NULL,
  "signerPubkey" TEXT NOT NULL,
  "signature" TEXT NOT NULL,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "escrow_payout_destinations_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "escrow_payout_destinations_role_check" CHECK ("role" IN ('BUYER', 'SELLER')),
  CONSTRAINT "escrow_payout_destinations_network_check" CHECK ("network" IN ('mainnet', 'testnet', 'regtest'))
);

CREATE UNIQUE INDEX "escrow_payout_destinations_escrowId_role_signerPubkey_key"
  ON "escrow_payout_destinations"("escrowId", "role", "signerPubkey");

ALTER TABLE "escrow_payout_destinations"
  ADD CONSTRAINT "escrow_payout_destinations_escrowId_fkey"
  FOREIGN KEY ("escrowId") REFERENCES "escrows"("id") ON DELETE RESTRICT ON UPDATE RESTRICT;

CREATE OR REPLACE FUNCTION escrow_payout_destinations_refuse_mutation()
RETURNS TRIGGER AS $$
BEGIN
  RAISE EXCEPTION 'escrow_payout_destinations: signed payout destinations are append-only (%)', TG_OP
    USING ERRCODE = 'integrity_constraint_violation';
END;
$$ LANGUAGE plpgsql;

CREATE TRIGGER escrow_payout_destinations_immutability_guard
BEFORE UPDATE OR DELETE ON "escrow_payout_destinations"
FOR EACH ROW
EXECUTE FUNCTION escrow_payout_destinations_refuse_mutation();

CREATE TRIGGER escrow_payout_destinations_truncate_guard
BEFORE TRUNCATE ON "escrow_payout_destinations"
FOR EACH STATEMENT
EXECUTE FUNCTION escrow_payout_destinations_refuse_mutation();

ALTER TABLE "disputes" ADD COLUMN "authorityDecisionVersion" INTEGER;

RESET lock_timeout;

-- Gen-2 Taproot escrow: the records of the escrow's one spend (cooperative, also during a dispute, or after a ruling).
--   gen2_spend_plans       the unsigned transaction, recorded once per (escrow, path, kind) before the first signature;
--                          every signature is checked against it, and a later configuration change never rebuilds it.
--   gen2_spend_signatures  the Schnorr signatures each role sent, each checked against its plan before it is recorded.
--   gen2_spend_broadcasts  the one fully signed transaction per escrow (its funding outpoint), recorded before it is
--                          sent: the first complete spend closes every other path; a retry re-sends or reconciles it.
-- The node finalizes and broadcasts only a complete leaf; it never holds a spend key.
-- Additive: three new append-only tables. Reuses gen2_records_refuse_mutation() (20261212120000).
--
-- Reversal (manual, refused while a record exists, by design):
--   DROP TABLE "gen2_spend_broadcasts"; DROP TABLE "gen2_spend_signatures"; DROP TABLE "gen2_spend_plans";

SET lock_timeout = '5s';

CREATE TABLE "gen2_spend_plans" (
  "id" TEXT NOT NULL,
  "escrowId" TEXT NOT NULL,
  "kind" TEXT NOT NULL,
  "path" TEXT NOT NULL,
  "payee" TEXT NOT NULL,
  "address" TEXT NOT NULL,
  "valueSats" BIGINT NOT NULL,
  "feeSats" BIGINT NOT NULL,
  "maxFeeRateSatPerVb" DOUBLE PRECISION NOT NULL,
  "txid" TEXT NOT NULL,
  "psbt" TEXT NOT NULL,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "gen2_spend_plans_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "gen2_spend_plans_kind_check" CHECK ("kind" IN ('RELEASE', 'REFUND')),
  CONSTRAINT "gen2_spend_plans_path_check" CHECK ("path" IN ('BILATERAL', 'BUYER_WITH_QUORUM', 'SELLER_WITH_QUORUM')),
  CONSTRAINT "gen2_spend_plans_payee_check" CHECK (("kind" = 'RELEASE' AND "payee" = 'BUYER') OR ("kind" = 'REFUND' AND "payee" = 'SELLER')),
  CONSTRAINT "gen2_spend_plans_amounts_check" CHECK ("valueSats" > 0 AND "feeSats" > 0 AND "maxFeeRateSatPerVb" > 0),
  CONSTRAINT "gen2_spend_plans_txid_check" CHECK ("txid" ~ '^[0-9a-f]{64}$')
);

CREATE UNIQUE INDEX "gen2_spend_plans_escrowId_path_kind_key" ON "gen2_spend_plans"("escrowId", "path", "kind");

ALTER TABLE "gen2_spend_plans"
  ADD CONSTRAINT "gen2_spend_plans_escrowId_fkey"
  FOREIGN KEY ("escrowId") REFERENCES "escrows"("id") ON DELETE RESTRICT ON UPDATE RESTRICT;

CREATE TRIGGER gen2_spend_plans_immutability_guard
BEFORE UPDATE OR DELETE ON "gen2_spend_plans"
FOR EACH ROW
EXECUTE FUNCTION gen2_records_refuse_mutation();

CREATE TRIGGER gen2_spend_plans_truncate_guard
BEFORE TRUNCATE ON "gen2_spend_plans"
FOR EACH STATEMENT
EXECUTE FUNCTION gen2_records_refuse_mutation();

CREATE TABLE "gen2_spend_signatures" (
  "id" TEXT NOT NULL,
  "escrowId" TEXT NOT NULL,
  "txid" TEXT NOT NULL,
  "path" TEXT NOT NULL,
  "role" TEXT NOT NULL,
  "pubkey" TEXT NOT NULL,
  "signature" TEXT NOT NULL,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "gen2_spend_signatures_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "gen2_spend_signatures_txid_check" CHECK ("txid" ~ '^[0-9a-f]{64}$'),
  CONSTRAINT "gen2_spend_signatures_path_check" CHECK ("path" IN ('BILATERAL', 'BUYER_WITH_QUORUM', 'SELLER_WITH_QUORUM')),
  CONSTRAINT "gen2_spend_signatures_role_check" CHECK ("role" IN ('BUYER', 'SELLER', 'ARBITER_1', 'ARBITER_2', 'ARBITER_3')),
  CONSTRAINT "gen2_spend_signatures_pubkey_check" CHECK ("pubkey" ~ '^[0-9a-f]{64}$'),
  CONSTRAINT "gen2_spend_signatures_signature_check" CHECK ("signature" ~ '^[0-9a-f]{128}$')
);

CREATE UNIQUE INDEX "gen2_spend_signatures_escrowId_txid_role_key" ON "gen2_spend_signatures"("escrowId", "txid", "role");

ALTER TABLE "gen2_spend_signatures"
  ADD CONSTRAINT "gen2_spend_signatures_escrowId_fkey"
  FOREIGN KEY ("escrowId") REFERENCES "escrows"("id") ON DELETE RESTRICT ON UPDATE RESTRICT;

CREATE TRIGGER gen2_spend_signatures_immutability_guard
BEFORE UPDATE OR DELETE ON "gen2_spend_signatures"
FOR EACH ROW
EXECUTE FUNCTION gen2_records_refuse_mutation();

CREATE TRIGGER gen2_spend_signatures_truncate_guard
BEFORE TRUNCATE ON "gen2_spend_signatures"
FOR EACH STATEMENT
EXECUTE FUNCTION gen2_records_refuse_mutation();

CREATE TABLE "gen2_spend_broadcasts" (
  "id" TEXT NOT NULL,
  "escrowId" TEXT NOT NULL,
  "planId" TEXT NOT NULL,
  "txid" TEXT NOT NULL,
  "rawHex" TEXT NOT NULL,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "gen2_spend_broadcasts_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "gen2_spend_broadcasts_txid_check" CHECK ("txid" ~ '^[0-9a-f]{64}$'),
  CONSTRAINT "gen2_spend_broadcasts_raw_check" CHECK ("rawHex" ~ '^([0-9a-f]{2})+$')
);

CREATE UNIQUE INDEX "gen2_spend_broadcasts_escrowId_key" ON "gen2_spend_broadcasts"("escrowId");

ALTER TABLE "gen2_spend_broadcasts"
  ADD CONSTRAINT "gen2_spend_broadcasts_escrowId_fkey"
  FOREIGN KEY ("escrowId") REFERENCES "escrows"("id") ON DELETE RESTRICT ON UPDATE RESTRICT;

ALTER TABLE "gen2_spend_broadcasts"
  ADD CONSTRAINT "gen2_spend_broadcasts_planId_fkey"
  FOREIGN KEY ("planId") REFERENCES "gen2_spend_plans"("id") ON DELETE RESTRICT ON UPDATE RESTRICT;

CREATE TRIGGER gen2_spend_broadcasts_immutability_guard
BEFORE UPDATE OR DELETE ON "gen2_spend_broadcasts"
FOR EACH ROW
EXECUTE FUNCTION gen2_records_refuse_mutation();

CREATE TRIGGER gen2_spend_broadcasts_truncate_guard
BEFORE TRUNCATE ON "gen2_spend_broadcasts"
FOR EACH STATEMENT
EXECUTE FUNCTION gen2_records_refuse_mutation();

RESET lock_timeout;

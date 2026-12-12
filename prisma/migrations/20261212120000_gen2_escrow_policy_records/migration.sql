-- Gen-2 Taproot escrow records (MULTISIG_TAPROOT, regtest candidate). Four append-only tables: the per-escrow account
-- keys (one per role; the same key material never serves twice), the policy the node built from them, each party's
-- verified key possession and descriptor confirmation. Expand only: nothing here uses the MULTISIG_TAPROOT enum value.
--
-- Reversal (manual, not applied automatically):
--   DROP TABLE "gen2_descriptor_confirmations", "gen2_key_possessions", "gen2_escrow_policies", "gen2_escrow_keys";
--   DROP FUNCTION gen2_records_refuse_mutation();

SET lock_timeout = '5s';

CREATE OR REPLACE FUNCTION gen2_records_refuse_mutation()
RETURNS TRIGGER AS $$
BEGIN
  RAISE EXCEPTION '%: Gen-2 escrow records are append-only (%)', TG_TABLE_NAME, TG_OP
    USING ERRCODE = 'integrity_constraint_violation';
END;
$$ LANGUAGE plpgsql;

CREATE TABLE "gen2_escrow_keys" (
  "id" TEXT NOT NULL,
  "escrowId" TEXT NOT NULL,
  "role" TEXT NOT NULL,
  "participantId" TEXT NOT NULL,
  "accountXpub" TEXT NOT NULL,
  "keyId" TEXT NOT NULL,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "gen2_escrow_keys_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "gen2_escrow_keys_role_check" CHECK ("role" IN ('BUYER', 'SELLER', 'ARBITER_1', 'ARBITER_2', 'ARBITER_3')),
  CONSTRAINT "gen2_escrow_keys_keyId_check" CHECK ("keyId" ~ '^[0-9a-f]{130}$')
);

CREATE UNIQUE INDEX "gen2_escrow_keys_escrowId_role_key" ON "gen2_escrow_keys"("escrowId", "role");

CREATE UNIQUE INDEX "gen2_escrow_keys_keyId_key" ON "gen2_escrow_keys"("keyId");

ALTER TABLE "gen2_escrow_keys"
  ADD CONSTRAINT "gen2_escrow_keys_escrowId_fkey"
  FOREIGN KEY ("escrowId") REFERENCES "escrows"("id") ON DELETE RESTRICT ON UPDATE RESTRICT;

CREATE TRIGGER gen2_escrow_keys_immutability_guard
BEFORE UPDATE OR DELETE ON "gen2_escrow_keys"
FOR EACH ROW
EXECUTE FUNCTION gen2_records_refuse_mutation();

CREATE TRIGGER gen2_escrow_keys_truncate_guard
BEFORE TRUNCATE ON "gen2_escrow_keys"
FOR EACH STATEMENT
EXECUTE FUNCTION gen2_records_refuse_mutation();

CREATE TABLE "gen2_escrow_policies" (
  "escrowId" TEXT NOT NULL,
  "network" TEXT NOT NULL,
  "template" TEXT NOT NULL,
  "keys" TEXT[] NOT NULL,
  "descriptorChecksum" TEXT NOT NULL,
  "address" TEXT NOT NULL,
  "outputScript" TEXT NOT NULL,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "gen2_escrow_policies_pkey" PRIMARY KEY ("escrowId"),
  CONSTRAINT "gen2_escrow_policies_network_check" CHECK ("network" IN ('mainnet', 'testnet', 'regtest')),
  CONSTRAINT "gen2_escrow_policies_keys_check" CHECK (cardinality("keys") = 6),
  CONSTRAINT "gen2_escrow_policies_checksum_check" CHECK ("descriptorChecksum" ~ '^[qpzry9x8gf2tvdw0s3jn54khce6mua7l]{8}$')
);

CREATE UNIQUE INDEX "gen2_escrow_policies_address_key" ON "gen2_escrow_policies"("address");

CREATE UNIQUE INDEX "gen2_escrow_policies_outputScript_key" ON "gen2_escrow_policies"("outputScript");

ALTER TABLE "gen2_escrow_policies"
  ADD CONSTRAINT "gen2_escrow_policies_escrowId_fkey"
  FOREIGN KEY ("escrowId") REFERENCES "escrows"("id") ON DELETE RESTRICT ON UPDATE RESTRICT;

CREATE TRIGGER gen2_escrow_policies_immutability_guard
BEFORE UPDATE OR DELETE ON "gen2_escrow_policies"
FOR EACH ROW
EXECUTE FUNCTION gen2_records_refuse_mutation();

CREATE TRIGGER gen2_escrow_policies_truncate_guard
BEFORE TRUNCATE ON "gen2_escrow_policies"
FOR EACH STATEMENT
EXECUTE FUNCTION gen2_records_refuse_mutation();

CREATE TABLE "gen2_key_possessions" (
  "id" TEXT NOT NULL,
  "escrowId" TEXT NOT NULL,
  "role" TEXT NOT NULL,
  "challenge" TEXT NOT NULL,
  "signature" TEXT NOT NULL,
  "verifiedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "gen2_key_possessions_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "gen2_key_possessions_role_check" CHECK ("role" IN ('BUYER', 'SELLER', 'ARBITER_1', 'ARBITER_2', 'ARBITER_3'))
);

CREATE UNIQUE INDEX "gen2_key_possessions_escrowId_role_key" ON "gen2_key_possessions"("escrowId", "role");

CREATE UNIQUE INDEX "gen2_key_possessions_challenge_key" ON "gen2_key_possessions"("challenge");

ALTER TABLE "gen2_key_possessions"
  ADD CONSTRAINT "gen2_key_possessions_escrowId_fkey"
  FOREIGN KEY ("escrowId") REFERENCES "escrows"("id") ON DELETE RESTRICT ON UPDATE RESTRICT;

CREATE TRIGGER gen2_key_possessions_immutability_guard
BEFORE UPDATE OR DELETE ON "gen2_key_possessions"
FOR EACH ROW
EXECUTE FUNCTION gen2_records_refuse_mutation();

CREATE TRIGGER gen2_key_possessions_truncate_guard
BEFORE TRUNCATE ON "gen2_key_possessions"
FOR EACH STATEMENT
EXECUTE FUNCTION gen2_records_refuse_mutation();

CREATE TABLE "gen2_descriptor_confirmations" (
  "id" TEXT NOT NULL,
  "escrowId" TEXT NOT NULL,
  "role" TEXT NOT NULL,
  "descriptorChecksum" TEXT NOT NULL,
  "confirmedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "gen2_descriptor_confirmations_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "gen2_descriptor_confirmations_role_check" CHECK ("role" IN ('BUYER', 'SELLER'))
);

CREATE UNIQUE INDEX "gen2_descriptor_confirmations_escrowId_role_key" ON "gen2_descriptor_confirmations"("escrowId", "role");

ALTER TABLE "gen2_descriptor_confirmations"
  ADD CONSTRAINT "gen2_descriptor_confirmations_escrowId_fkey"
  FOREIGN KEY ("escrowId") REFERENCES "escrows"("id") ON DELETE RESTRICT ON UPDATE RESTRICT;

CREATE TRIGGER gen2_descriptor_confirmations_immutability_guard
BEFORE UPDATE OR DELETE ON "gen2_descriptor_confirmations"
FOR EACH ROW
EXECUTE FUNCTION gen2_records_refuse_mutation();

CREATE TRIGGER gen2_descriptor_confirmations_truncate_guard
BEFORE TRUNCATE ON "gen2_descriptor_confirmations"
FOR EACH STATEMENT
EXECUTE FUNCTION gen2_records_refuse_mutation();

RESET lock_timeout;

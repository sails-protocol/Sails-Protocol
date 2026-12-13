-- Gen-2 Taproot escrow, policy version 2: registration without an account xpub. Additive: two new append-only tables.
--   gen2_escrow_leaf_keys       one x-only leaf key per (escrow, role, slot 0 or 2), recorded only with its verified
--                               registration proof (one-key proof leaf, single-use challenge). A key never serves twice.
--   gen2_escrow_public_policies the version-2 policy the node built from the ten keys: @5, the ten keys in leaf order,
--                               the public descriptor and what it derives. An escrow has a row here or in
--                               gen2_escrow_policies (version 1), never both; existing escrows never change.
-- Reuses gen2_records_refuse_mutation() (20261212120000).
--
-- Reversal (manual, refused while a record exists, by design):
--   DROP TABLE "gen2_escrow_public_policies"; DROP TABLE "gen2_escrow_leaf_keys";

SET lock_timeout = '5s';

CREATE TABLE "gen2_escrow_leaf_keys" (
  "id" TEXT NOT NULL,
  "escrowId" TEXT NOT NULL,
  "role" TEXT NOT NULL,
  "slot" INTEGER NOT NULL,
  "participantId" TEXT NOT NULL,
  "key" TEXT NOT NULL,
  "challenge" TEXT NOT NULL,
  "signature" TEXT NOT NULL,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "gen2_escrow_leaf_keys_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "gen2_escrow_leaf_keys_role_check" CHECK ("role" IN ('BUYER', 'SELLER', 'ARBITER_1', 'ARBITER_2', 'ARBITER_3')),
  CONSTRAINT "gen2_escrow_leaf_keys_slot_check" CHECK ("slot" IN (0, 2)),
  CONSTRAINT "gen2_escrow_leaf_keys_key_check" CHECK ("key" ~ '^[0-9a-f]{64}$'),
  CONSTRAINT "gen2_escrow_leaf_keys_challenge_check" CHECK ("challenge" ~ '^[0-9a-f]{64}$'),
  CONSTRAINT "gen2_escrow_leaf_keys_signature_check" CHECK ("signature" ~ '^[0-9a-f]{128}$')
);

CREATE UNIQUE INDEX "gen2_escrow_leaf_keys_escrowId_role_slot_key" ON "gen2_escrow_leaf_keys"("escrowId", "role", "slot");

CREATE UNIQUE INDEX "gen2_escrow_leaf_keys_key_key" ON "gen2_escrow_leaf_keys"("key");

CREATE UNIQUE INDEX "gen2_escrow_leaf_keys_challenge_key" ON "gen2_escrow_leaf_keys"("challenge");

ALTER TABLE "gen2_escrow_leaf_keys"
  ADD CONSTRAINT "gen2_escrow_leaf_keys_escrowId_fkey"
  FOREIGN KEY ("escrowId") REFERENCES "escrows"("id") ON DELETE RESTRICT ON UPDATE RESTRICT;

CREATE TRIGGER gen2_escrow_leaf_keys_immutability_guard
BEFORE UPDATE OR DELETE ON "gen2_escrow_leaf_keys"
FOR EACH ROW
EXECUTE FUNCTION gen2_records_refuse_mutation();

CREATE TRIGGER gen2_escrow_leaf_keys_truncate_guard
BEFORE TRUNCATE ON "gen2_escrow_leaf_keys"
FOR EACH STATEMENT
EXECUTE FUNCTION gen2_records_refuse_mutation();

CREATE TABLE "gen2_escrow_public_policies" (
  "escrowId" TEXT NOT NULL,
  "network" TEXT NOT NULL,
  "internalXpub" TEXT NOT NULL,
  "leafKeys" TEXT[] NOT NULL,
  "descriptor" TEXT NOT NULL,
  "policyVersion" TEXT NOT NULL,
  "address" TEXT NOT NULL,
  "outputScript" TEXT NOT NULL,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "gen2_escrow_public_policies_pkey" PRIMARY KEY ("escrowId"),
  CONSTRAINT "gen2_escrow_public_policies_network_check" CHECK ("network" IN ('mainnet', 'testnet', 'regtest')),
  CONSTRAINT "gen2_escrow_public_policies_keys_check" CHECK (cardinality("leafKeys") = 10),
  CONSTRAINT "gen2_escrow_public_policies_version_check" CHECK ("policyVersion" ~ '^pk2-[qpzry9x8gf2tvdw0s3jn54khce6mua7l]{8}$')
);

CREATE UNIQUE INDEX "gen2_escrow_public_policies_address_key" ON "gen2_escrow_public_policies"("address");

CREATE UNIQUE INDEX "gen2_escrow_public_policies_outputScript_key" ON "gen2_escrow_public_policies"("outputScript");

ALTER TABLE "gen2_escrow_public_policies"
  ADD CONSTRAINT "gen2_escrow_public_policies_escrowId_fkey"
  FOREIGN KEY ("escrowId") REFERENCES "escrows"("id") ON DELETE RESTRICT ON UPDATE RESTRICT;

CREATE TRIGGER gen2_escrow_public_policies_immutability_guard
BEFORE UPDATE OR DELETE ON "gen2_escrow_public_policies"
FOR EACH ROW
EXECUTE FUNCTION gen2_records_refuse_mutation();

CREATE TRIGGER gen2_escrow_public_policies_truncate_guard
BEFORE TRUNCATE ON "gen2_escrow_public_policies"
FOR EACH STATEMENT
EXECUTE FUNCTION gen2_records_refuse_mutation();

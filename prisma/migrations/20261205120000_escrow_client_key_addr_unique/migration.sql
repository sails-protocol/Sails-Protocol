-- One committed deposit address per escrow for every client-key escrow type (MULTISIG, LIGHTNING_HODL, SAFE_GUARD_EVM:
-- the types of NON_CUSTODIAL_PROVIDERS in escrow-providers.ts). Two escrows whose participants submitted the same keys
-- derive the same address, and then no funding there can be attributed to either of them. escrow.service.ts
-- submitParticipantKey() maps a violation to 409 MULTISIG_ADDRESS_ALREADY_COMMITTED; this index, not that code path, is
-- what settles two concurrent commits.
--
-- Partial: client-key types only (other escrow types may store a non-unique placeholder in this column), NULL excluded.
-- Not representable in schema.prisma (partial index), same as fee_policy_versions_single_published_per_rail_key.
-- No new table. The funding outpoint is already unique: @@unique([txLockId, txLockVout]) (escrows_txLockId_txLockVout_key).
--
-- Fails with the duplicated addresses listed, instead of a bare unique violation, when a database already holds two
-- such escrows on one address (possible in development/test databases). Nothing is altered or removed here: such
-- rows need a decision, not a silent fix.
--
-- Reversal (not applied automatically):
--   DROP INDEX "escrows_client_key_addr_key";
DO $$
DECLARE dup text;
BEGIN
  SELECT string_agg("multisigAddr" || ' x' || n, ', ') INTO dup FROM (
    SELECT "multisigAddr", count(*) AS n FROM "escrows"
    WHERE "type" IN ('MULTISIG', 'LIGHTNING_HODL', 'SAFE_GUARD_EVM') AND "multisigAddr" IS NOT NULL
    GROUP BY "multisigAddr" HAVING count(*) > 1
  ) d;
  IF dup IS NOT NULL THEN
    RAISE EXCEPTION 'escrows_client_key_addr_key: client-key escrows already share an address: %', dup;
  END IF;
END $$;

CREATE UNIQUE INDEX "escrows_client_key_addr_key" ON "escrows"("multisigAddr")
WHERE "type" IN ('MULTISIG', 'LIGHTNING_HODL', 'SAFE_GUARD_EVM') AND "multisigAddr" IS NOT NULL;

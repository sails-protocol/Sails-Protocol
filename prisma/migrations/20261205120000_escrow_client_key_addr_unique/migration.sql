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

-- Precondition (no schema change): no MULTISIG escrow may hold funds, and none may have a pending round, when this
-- ships. Before it, fundedAmount was left NULL (no fee policy) or written in sats into this BTC column (fee policy), and
-- every round now requires the exact recorded value in BTC, so such an escrow could not move its funds without a manual
-- path. Each one is listed and the migration refuses; nothing is inferred or rewritten here. Deposits not yet recorded
-- are invisible to SQL: scripts/db/predeploy-multisig-funds-check.js checks them against the explorer first
-- (docs/DEPLOYMENT.md 6.1.1.1).
-- BEGIN funded-multisig-precondition
DO $$
DECLARE funded text;
DECLARE pending text;
BEGIN
  SELECT string_agg("id" || ' ' || "status" || ' fundedAmount=' || coalesce("fundedAmount"::text, 'NULL'), ', ' ORDER BY "id") INTO funded
  FROM "escrows"
  WHERE "type" = 'MULTISIG' AND "status" IN ('FUNDS_LOCKED', 'PAYMENT_PENDING', 'DISPUTED', 'EXPIRED');
  SELECT string_agg(p."escrowId" || ' ' || p."kind", ', ' ORDER BY p."escrowId") INTO pending
  FROM "escrow_pending_transactions" p JOIN "escrows" e ON e."id" = p."escrowId"
  WHERE e."type" = 'MULTISIG';
  IF funded IS NOT NULL OR pending IS NOT NULL THEN
    RAISE EXCEPTION 'escrow_client_key_addr_unique: MULTISIG escrows hold funds recorded before exact fundedAmount: % / pending rounds: %',
      coalesce(funded, 'none'), coalesce(pending, 'none');
  END IF;
END $$;
-- END funded-multisig-precondition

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

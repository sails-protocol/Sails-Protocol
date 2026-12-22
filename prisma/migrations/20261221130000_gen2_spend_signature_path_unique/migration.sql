-- migration-class: contract: widens the unique key of gen2_spend_signatures to include the path; every existing row is unique on (escrowId, txid, role), so it is unique on the wider key too. A previous release keeps working: it reads by (escrowId, txid, role) and inserts with ON CONFLICT DO NOTHING, which any unique key serves.
-- Two plans of different paths can give the same transaction id (the txid has no witness): a role that signed one of them
-- must still be able to sign the other. The new key is created before the old one is dropped.
CREATE UNIQUE INDEX "gen2_spend_signatures_escrowId_txid_path_role_key" ON "gen2_spend_signatures"("escrowId", "txid", "path", "role");
DROP INDEX "gen2_spend_signatures_escrowId_txid_role_key";

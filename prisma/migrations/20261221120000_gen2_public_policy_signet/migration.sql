-- migration-class: contract: widens the network check only (adds 'signet'); every value the old check accepted is still accepted, so no existing row can fail it and no release has to stop writing an old value first. The 20261213090000 migration is unchanged.
-- The signet rehearsal network (GEN2_REHEARSAL_NETWORK=signet) records its public policies too: gen2Network() returns
-- "signet" there. Replaces the check from 20261213090000, which listed mainnet, testnet and regtest only.
ALTER TABLE "gen2_escrow_public_policies" DROP CONSTRAINT "gen2_escrow_public_policies_network_check";
ALTER TABLE "gen2_escrow_public_policies" ADD CONSTRAINT "gen2_escrow_public_policies_network_check" CHECK ("network" IN ('mainnet', 'testnet', 'regtest', 'signet'));

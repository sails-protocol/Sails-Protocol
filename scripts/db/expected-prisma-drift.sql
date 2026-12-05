-- TIER 3 FILE. Any change here needs Gatekeeper GK-1 review (docs/DEPLOYMENT.md 6.0.1).
-- The exact statements `prisma migrate diff --script` prints from a database created by the committed migrations to prisma/schema.prisma:
-- objects that exist on purpose only as SQL (M-1b, CTO 28; GK B7: offer_capacity_blocks has no foreign key to offer_capacity, to avoid a lock-order
-- deadlock) and names Prisma would choose differently. A statement more or less than this list is a STOP, never an accepted "exit 2".
ALTER TABLE "offer_capacity_reservations" DROP CONSTRAINT "offer_capacity_reservations_pair_fkey";
ALTER TABLE "offer_capacity_unblock_requests" DROP CONSTRAINT "offer_capacity_unblock_requests_block_fkey";
DROP TABLE "offer_capacity_blocks";
DROP TABLE "offer_capacity_unblock_requests";
ALTER TABLE "offer_capacity_reservations" RENAME CONSTRAINT "offer_capacity_reservations_capacity_fkey" TO "offer_capacity_reservations_ownerPublicKey_logicalOfferId_fkey";
ALTER INDEX "offer_capacity_reservations_pair_key" RENAME TO "offer_capacity_reservations_commitmentPairId_key";
ALTER INDEX "offer_capacity_reservations_trade_key" RENAME TO "offer_capacity_reservations_tradeIntentId_key";

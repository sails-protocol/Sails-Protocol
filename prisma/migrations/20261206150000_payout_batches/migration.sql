-- Issue #887(c) S1: payout batch planning tables (no signing, no keys).

CREATE TYPE "PayoutBatchStatus" AS ENUM ('PLANNED', 'WAITING_NETWORK_COST', 'VOID', 'SIGNING', 'BROADCAST', 'CONFIRMED', 'MANUAL_REVIEW');

CREATE TABLE "payout_batches" (
    "id" TEXT NOT NULL,
    "asset" "AssetType" NOT NULL,
    "status" "PayoutBatchStatus" NOT NULL,
    "estimatedFeeSats" BIGINT NOT NULL,
    "feeRateSatPerVb" DECIMAL(12,4) NOT NULL,
    "voidReason" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "payout_batches_pkey" PRIMARY KEY ("id")
);

CREATE TABLE "payout_batch_items" (
    "id" TEXT NOT NULL,
    "batchId" TEXT NOT NULL,
    "recipientId" TEXT NOT NULL,
    "destinationAddress" TEXT NOT NULL,
    "amountSats" BIGINT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "payout_batch_items_pkey" PRIMARY KEY ("id")
);

CREATE TABLE "payout_batch_entries" (
    "id" TEXT NOT NULL,
    "batchId" TEXT NOT NULL,
    "itemId" TEXT NOT NULL,
    "entryId" TEXT NOT NULL,
    "active" BOOLEAN NOT NULL DEFAULT true,

    CONSTRAINT "payout_batch_entries_pkey" PRIMARY KEY ("id")
);

CREATE TABLE "payout_carries" (
    "id" TEXT NOT NULL,
    "recipientId" TEXT NOT NULL,
    "amount" DECIMAL(48,8) NOT NULL,
    "createdByBatchId" TEXT NOT NULL,
    "consumedByBatchId" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "payout_carries_pkey" PRIMARY KEY ("id")
);

CREATE INDEX "payout_batches_status_idx" ON "payout_batches"("status");
CREATE UNIQUE INDEX "payout_batch_items_batchId_recipientId_key" ON "payout_batch_items"("batchId", "recipientId");
CREATE INDEX "payout_batch_entries_batchId_idx" ON "payout_batch_entries"("batchId");
CREATE INDEX "payout_batch_entries_entryId_idx" ON "payout_batch_entries"("entryId");
CREATE INDEX "payout_carries_recipientId_consumedByBatchId_idx" ON "payout_carries"("recipientId", "consumedByBatchId");

-- Double-payment guard: an ALLOCATION entry sits in at most one ACTIVE batch entry.
CREATE UNIQUE INDEX "payout_batch_entries_entryId_active_key" ON "payout_batch_entries"("entryId") WHERE "active";

ALTER TABLE "payout_batch_items" ADD CONSTRAINT "payout_batch_items_batchId_fkey" FOREIGN KEY ("batchId") REFERENCES "payout_batches"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "payout_batch_items" ADD CONSTRAINT "payout_batch_items_recipientId_fkey" FOREIGN KEY ("recipientId") REFERENCES "distribution_recipients"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "payout_batch_entries" ADD CONSTRAINT "payout_batch_entries_batchId_fkey" FOREIGN KEY ("batchId") REFERENCES "payout_batches"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "payout_batch_entries" ADD CONSTRAINT "payout_batch_entries_itemId_fkey" FOREIGN KEY ("itemId") REFERENCES "payout_batch_items"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "payout_batch_entries" ADD CONSTRAINT "payout_batch_entries_entryId_fkey" FOREIGN KEY ("entryId") REFERENCES "entitlement_ledger_entries"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "payout_carries" ADD CONSTRAINT "payout_carries_recipientId_fkey" FOREIGN KEY ("recipientId") REFERENCES "distribution_recipients"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "payout_carries" ADD CONSTRAINT "payout_carries_createdByBatchId_fkey" FOREIGN KEY ("createdByBatchId") REFERENCES "payout_batches"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "payout_carries" ADD CONSTRAINT "payout_carries_consumedByBatchId_fkey" FOREIGN KEY ("consumedByBatchId") REFERENCES "payout_batches"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

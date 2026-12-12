-- Sails Console wallet link (#885, J1): the receiving address a console grant proved it controls. Additive only.
-- Partial unique indexes are not representable in schema.prisma (same as escrows_client_key_addr_key).
--
-- Reversal (not applied automatically):
--   DROP TABLE "console_wallet_bindings"; DROP TYPE "ConsoleBindingStatus";

CREATE TYPE "ConsoleBindingStatus" AS ENUM ('ACTIVE', 'REPLACED');

CREATE TABLE "console_wallet_bindings" (
    "id" TEXT NOT NULL,
    "grantId" TEXT NOT NULL,
    "scopeId" TEXT NOT NULL,
    "asset" TEXT NOT NULL,
    "network" TEXT NOT NULL,
    "address" TEXT NOT NULL,
    "status" "ConsoleBindingStatus" NOT NULL DEFAULT 'ACTIVE',
    "message" TEXT NOT NULL,
    "signature" TEXT NOT NULL,
    "provedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "replacedAt" TIMESTAMP(3),
    CONSTRAINT "console_wallet_bindings_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "console_wallet_bindings_replaced_check" CHECK (("status" = 'REPLACED') = ("replacedAt" IS NOT NULL))
);

CREATE INDEX "console_wallet_bindings_scopeId_asset_network_idx" ON "console_wallet_bindings"("scopeId", "asset", "network");

-- One live link per scope (the owner of the data), asset and network; one live owner per address on this node.
CREATE UNIQUE INDEX "console_wallet_bindings_active_scope_key" ON "console_wallet_bindings"("scopeId", "asset", "network") WHERE "status" = 'ACTIVE';
CREATE UNIQUE INDEX "console_wallet_bindings_active_address_key" ON "console_wallet_bindings"("asset", "network", "address") WHERE "status" = 'ACTIVE';

ALTER TABLE "console_wallet_bindings" ADD CONSTRAINT "console_wallet_bindings_grantId_fkey" FOREIGN KEY ("grantId") REFERENCES "console_grants"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

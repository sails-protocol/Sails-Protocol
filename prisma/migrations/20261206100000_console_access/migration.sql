-- Sails Console access (#885, #889): accounts, role grants, single-use invitations and an append-only audit trail.
-- Additive only; no existing table is touched.
--
-- Reversal (not applied automatically):
--   DROP TABLE "console_audit_events", "console_invites", "console_grants", "console_accounts";
--   DROP TYPE "ConsoleAccountStatus"; DROP TYPE "ConsoleRole";

CREATE TYPE "ConsoleRole" AS ENUM ('WALLET_INTEGRATOR', 'ARBITER', 'NODE_OPERATOR', 'TREASURY_VIEW', 'ADMIN');
CREATE TYPE "ConsoleAccountStatus" AS ENUM ('ACTIVE', 'SUSPENDED');

CREATE TABLE "console_accounts" (
    "id" TEXT NOT NULL,
    "displayName" TEXT NOT NULL,
    "status" "ConsoleAccountStatus" NOT NULL DEFAULT 'ACTIVE',
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,
    CONSTRAINT "console_accounts_pkey" PRIMARY KEY ("id")
);

CREATE TABLE "console_grants" (
    "id" TEXT NOT NULL,
    "accountId" TEXT NOT NULL,
    "role" "ConsoleRole" NOT NULL,
    "scopeId" TEXT NOT NULL,
    "grantedBy" TEXT NOT NULL,
    "revokedAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "console_grants_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "console_grants_scope_check" CHECK (("role" IN ('ADMIN', 'TREASURY_VIEW')) = ("scopeId" = ''))
);

CREATE TABLE "console_invites" (
    "id" TEXT NOT NULL,
    "tokenHash" TEXT NOT NULL,
    "role" "ConsoleRole" NOT NULL,
    "scopeId" TEXT NOT NULL,
    "createdBy" TEXT NOT NULL,
    "expiresAt" TIMESTAMP(3) NOT NULL,
    "usedAt" TIMESTAMP(3),
    "usedBy" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "console_invites_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "console_invites_scope_check" CHECK (("role" IN ('ADMIN', 'TREASURY_VIEW')) = ("scopeId" = ''))
);

CREATE TABLE "console_audit_events" (
    "id" TEXT NOT NULL,
    "actorId" TEXT NOT NULL,
    "action" TEXT NOT NULL,
    "targetId" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "console_audit_events_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "console_grants_accountId_role_scopeId_key" ON "console_grants"("accountId", "role", "scopeId");
CREATE UNIQUE INDEX "console_invites_tokenHash_key" ON "console_invites"("tokenHash");

ALTER TABLE "console_grants" ADD CONSTRAINT "console_grants_accountId_fkey" FOREIGN KEY ("accountId") REFERENCES "console_accounts"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

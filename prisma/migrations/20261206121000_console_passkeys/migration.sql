-- Sails Console passkeys (#885): WebAuthn credentials of console accounts. Additive only.
--
-- Reversal (not applied automatically):
--   DROP TABLE "console_passkeys";

CREATE TABLE "console_passkeys" (
    "id" TEXT NOT NULL,
    "accountId" TEXT NOT NULL,
    "credentialId" TEXT NOT NULL,
    "publicKey" BYTEA NOT NULL,
    "counter" INTEGER NOT NULL DEFAULT 0,
    "transports" TEXT[],
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "lastUsedAt" TIMESTAMP(3),
    CONSTRAINT "console_passkeys_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "console_passkeys_credentialId_key" ON "console_passkeys"("credentialId");
CREATE INDEX "console_passkeys_accountId_idx" ON "console_passkeys"("accountId");

ALTER TABLE "console_passkeys" ADD CONSTRAINT "console_passkeys_accountId_fkey" FOREIGN KEY ("accountId") REFERENCES "console_accounts"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- How a RESOLVED dispute was closed: RULING (a ruling of its decision path) or AGREEMENT (both parties' cooperative
-- spend, confirmed on chain). Lets a client tell an agreement from a ruling without inferring it from a null ruling.
-- Additive: one enum and one nullable column, no backfill. null = unknown (earlier rows), never read as an agreement.
--
-- Reversal (manual): ALTER TABLE "disputes" DROP COLUMN "resolution"; DROP TYPE "DisputeResolution";

SET lock_timeout = '5s';

CREATE TYPE "DisputeResolution" AS ENUM ('RULING', 'AGREEMENT');

ALTER TABLE "disputes" ADD COLUMN "resolution" "DisputeResolution";

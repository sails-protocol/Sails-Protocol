-- Evidence signature V2: new evidence is signed over a domain-separated digest bound to the proof id and the file hash.
-- Existing rows keep version 1 (signed over the bare media digest) and are never relabelled. Additive: no row is
-- rewritten; a constant default needs no table rewrite on PostgreSQL 11+.
--
-- Reversal (manual): ALTER TABLE "evidence_references" DROP COLUMN "signatureVersion";

SET lock_timeout = '5s';

ALTER TABLE "evidence_references" ADD COLUMN "signatureVersion" INTEGER NOT NULL DEFAULT 1;

ALTER TABLE "evidence_references" ADD CONSTRAINT "evidence_references_signature_version_check" CHECK ("signatureVersion" IN (1, 2));

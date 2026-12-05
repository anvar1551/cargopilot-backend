-- Expand normalization versions only; preserve existing rows and authority.
BEGIN;
SET LOCAL lock_timeout = '2s';
SET LOCAL statement_timeout = '30s';
ALTER TABLE "OrderCreationIntent" ADD CONSTRAINT "OrderCreationIntent_shape_v2_check" CHECK (
  "normalizationVersion" IN (1,2) AND "fingerprint" ~ '^[a-f0-9]{64}$' AND
  (("kind"='order' AND "rowCount"=1) OR ("kind"='import' AND "rowCount" BETWEEN 1 AND 100))
) NOT VALID;
ALTER TABLE "OrderCreationIntent" VALIDATE CONSTRAINT "OrderCreationIntent_shape_v2_check";
ALTER TABLE "OrderCreationIntent" DROP CONSTRAINT "OrderCreationIntent_shape_check";
ALTER TABLE "OrderCreationIntent" RENAME CONSTRAINT "OrderCreationIntent_shape_v2_check" TO "OrderCreationIntent_shape_check";
COMMIT;

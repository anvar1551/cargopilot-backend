-- New requests opt into coverage semantics; versions 1 and 2 are unchanged.
BEGIN;
SET LOCAL lock_timeout='2s';
SET LOCAL statement_timeout='30s';
ALTER TABLE "OrderCreationIntent" ADD CONSTRAINT "OrderCreationIntent_shape_v3_check" CHECK (
 "normalizationVersion" IN (1,2,3) AND fingerprint ~ '^[a-f0-9]{64}$' AND
 ((kind='order' AND "rowCount"=1) OR (kind='import' AND "rowCount" BETWEEN 1 AND 100 AND "normalizationVersion" IN (1,2)))
) NOT VALID;
ALTER TABLE "OrderCreationIntent" VALIDATE CONSTRAINT "OrderCreationIntent_shape_v3_check";
ALTER TABLE "OrderCreationIntent" DROP CONSTRAINT "OrderCreationIntent_shape_check";
ALTER TABLE "OrderCreationIntent" RENAME CONSTRAINT "OrderCreationIntent_shape_v3_check" TO "OrderCreationIntent_shape_check";
COMMIT;

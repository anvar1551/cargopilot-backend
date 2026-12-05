-- Additive workflow domains only. No business rows are rewritten or deleted.
ALTER TYPE "CashCollectionEventType" ADD VALUE IF NOT EXISTS 'offer_cancelled';
DO $$ DECLARE c record; BEGIN
 FOR c IN SELECT conname FROM pg_constraint WHERE conrelid='"OrderCustodyAction"'::regclass AND contype='c'
   AND pg_get_constraintdef(oid) ~ '\m(action|phase)\M'
 LOOP EXECUTE format('ALTER TABLE "OrderCustodyAction" DROP CONSTRAINT %I',c.conname); END LOOP;
END $$;
ALTER TABLE "OrderCustodyAction"
 ADD CONSTRAINT "Custody_recovery_action" CHECK(action IN ('pickup-offer','intake','dispatch','transport-accept','receive','last-mile-offer','last-mile-accept','deliver','cancel-offer')),
 ADD CONSTRAINT "Custody_recovery_phase" CHECK(phase IN ('pickup-offered','pickup-held','warehouse','transport-offered','transport','last-mile-offered','last-mile','delivered')),
 ADD CONSTRAINT "Custody_recovery_transition" CHECK((action,phase) IN (('pickup-offer','pickup-offered'),('intake','warehouse'),('receive','warehouse'),('dispatch','transport-offered'),('transport-accept','transport'),('last-mile-offer','last-mile-offered'),('last-mile-accept','last-mile'),('deliver','delivered'),('cancel-offer','pickup-held'),('cancel-offer','warehouse'))),
 ADD CONSTRAINT "Custody_recovery_holder" CHECK((phase='warehouse')=("driverUserId" IS NULL)),
 ADD CONSTRAINT "Custody_recovery_pickup" CHECK((phase IN ('pickup-offered','pickup-held'))=("warehouseId" IS NULL)),
 ADD CONSTRAINT "Custody_recovery_destination" CHECK((phase IN ('pickup-offered','transport-offered','transport'))=("destinationWarehouseId" IS NOT NULL));
ALTER TABLE "CashCustodyOperation" DROP CONSTRAINT "CashCustodyOperation_valid_receipt";
ALTER TABLE "CashCustodyOperation" ADD CONSTRAINT "CashCustodyOperation_valid_receipt" CHECK (
 amount>0 AND currency ~ '^[A-Z]{3}$' AND action IN ('collect','handoff','settle','cancel')
 AND "operationKey" ~ '^[A-Za-z0-9:_-]{8,100}$' AND fingerprint ~ '^[a-f0-9]{64}$');
ALTER TABLE "RestrictedCashReceipt" DROP CONSTRAINT "RestrictedCashReceipt_action_check";
ALTER TABLE "RestrictedCashReceipt" ADD CONSTRAINT "RestrictedCashReceipt_action_check" CHECK(action IN ('collect','offer','accept','settle','cancel'));
-- A pending offer can resolve once. Immutable originals and existing uniqueness remain.
CREATE UNIQUE INDEX "RestrictedCashReceipt_one_resolution" ON "RestrictedCashReceipt"("transferOfferId") WHERE action IN ('accept','cancel');

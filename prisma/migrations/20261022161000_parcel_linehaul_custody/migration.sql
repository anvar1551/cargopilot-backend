-- Expand only. Existing request identities, offers and custody records are unchanged.
ALTER TABLE "OrderLeg" ADD COLUMN "planningSource" text;
ALTER TABLE "OrderLeg" ADD CONSTRAINT "OrderLeg_internal_provider_isolation" CHECK("planningSource" IS DISTINCT FROM 'internal_trip' OR ("carrierProviderId" IS NULL AND "carrierBookingStatus"='not_requested'));
ALTER TABLE "WarehouseReceiptSession" ADD COLUMN linehaul boolean NOT NULL DEFAULT false;
ALTER TABLE "WarehouseParcelState" ADD COLUMN "currentLegId" uuid, ADD COLUMN "currentManifestParcelId" uuid;
ALTER TABLE "WarehouseReceiptOffer" ADD COLUMN kind text NOT NULL DEFAULT 'warehouse', ADD COLUMN "driverMembershipId" uuid, ADD COLUMN "linehaulTripId" uuid, ADD COLUMN "linehaulStopId" uuid, ADD COLUMN "linehaulLegId" uuid;
ALTER TABLE "WarehouseReceiptOfferParcel" ADD COLUMN "manifestParcelId" uuid;
ALTER TABLE "WarehouseReceiptOfferParcel" ADD CONSTRAINT "WarehouseReceiptOfferParcel_manifestParcelId_parcelId_fkey" FOREIGN KEY ("manifestParcelId", "parcelId") REFERENCES "LinehaulManifestParcel"("id", "parcelId") ON DELETE NO ACTION ON UPDATE NO ACTION;
ALTER TABLE "WarehouseParcelState" ADD CONSTRAINT "WarehouseParcelState_currentLegId_orderId_fkey" FOREIGN KEY ("currentLegId", "orderId") REFERENCES "OrderLeg"("id", "orderId") ON DELETE NO ACTION ON UPDATE NO ACTION;
ALTER TABLE "WarehouseParcelState" ADD CONSTRAINT "WarehouseParcelState_currentManifestParcelId_parcelId_orde_fkey" FOREIGN KEY ("currentManifestParcelId", "parcelId", "orderId") REFERENCES "LinehaulManifestParcel"("id", "parcelId", "orderId") ON DELETE NO ACTION ON UPDATE NO ACTION;
ALTER TABLE "WarehouseReceiptOffer" ADD CONSTRAINT "WarehouseReceiptOffer_linehaulTripId_tenantId_companyId_fkey" FOREIGN KEY ("linehaulTripId", "tenantId", "companyId") REFERENCES "LinehaulTrip"("id", "tenantId", "companyId") ON DELETE NO ACTION ON UPDATE NO ACTION;
ALTER TABLE "WarehouseReceiptOffer" ADD CONSTRAINT "WarehouseReceiptOffer_linehaulStopId_linehaulTripId_tenant_fkey" FOREIGN KEY ("linehaulStopId", "linehaulTripId", "tenantId", "companyId") REFERENCES "LinehaulTripStop"("id", "tripId", "tenantId", "companyId") ON DELETE NO ACTION ON UPDATE NO ACTION;
ALTER TABLE "WarehouseReceiptOffer" ADD CONSTRAINT "WarehouseReceiptOffer_linehaulLegId_orderId_fkey" FOREIGN KEY ("linehaulLegId", "orderId") REFERENCES "OrderLeg"("id", "orderId") ON DELETE NO ACTION ON UPDATE NO ACTION;
ALTER TABLE "WarehouseReceiptOffer" ADD CONSTRAINT "WarehouseReceiptOffer_recipient_kind" CHECK(kind IN ('warehouse','driver') AND ((kind='driver')=("driverMembershipId" IS NOT NULL)) AND (("linehaulTripId" IS NULL AND "linehaulStopId" IS NULL AND "linehaulLegId" IS NULL) OR ("linehaulTripId" IS NOT NULL AND "linehaulStopId" IS NOT NULL AND "linehaulLegId" IS NOT NULL)));
CREATE INDEX "WarehouseParcelState_linehaul_manifest" ON "WarehouseParcelState"("currentManifestParcelId");
CREATE FUNCTION cp_linehaul_leg_source_guard() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN
 IF OLD."planningSource"='internal_trip' AND (NEW."planningSource" IS DISTINCT FROM OLD."planningSource" OR NEW."carrierProviderId" IS NOT NULL OR NEW."carrierBookingStatus"<>'not_requested' OR (NEW."fromWarehouseId",NEW."toWarehouseId",NEW."orderId",NEW.sequence) IS DISTINCT FROM (OLD."fromWarehouseId",OLD."toWarehouseId",OLD."orderId",OLD.sequence)) THEN RAISE EXCEPTION 'Internal trip leg identity/provider isolation is immutable'; END IF;
 RETURN NEW; END $$;
CREATE TRIGGER "OrderLeg_internal_source" BEFORE UPDATE ON "OrderLeg" FOR EACH ROW EXECUTE FUNCTION cp_linehaul_leg_source_guard();

-- Replace the former incoming-only check with a typed pending-recipient invariant.
-- The mutually exclusive physical-holder check is retained unchanged.
ALTER TABLE "WarehouseParcelState" DROP CONSTRAINT "WarehouseParcelState_check1";
ALTER TABLE "WarehouseReceiptOffer" ADD CONSTRAINT "WarehouseReceiptOffer_driver_context" FOREIGN KEY ("driverMembershipId","tenantId","companyId") REFERENCES "CompanyMembership"(id,"tenantId","companyId");
CREATE FUNCTION cp_linehaul_pending_holder() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE o "WarehouseReceiptOffer"; enabled boolean;
BEGIN
 IF NEW."pendingOfferId" IS NULL THEN RETURN NEW; END IF;
 SELECT * INTO STRICT o FROM "WarehouseReceiptOffer" WHERE id=NEW."pendingOfferId" AND "sessionId"=NEW."sessionId";
 IF o.kind='driver' THEN
  SELECT linehaul INTO STRICT enabled FROM "WarehouseReceiptSession" WHERE id=NEW."sessionId";
  IF NOT enabled OR o."linehaulTripId" IS NULL OR NEW."holderMembershipId" IS NOT NULL OR NEW."warehouseId" IS DISTINCT FROM o."warehouseId" THEN RAISE EXCEPTION 'Exact warehouse-held internal driver offer required'; END IF;
 ELSE
  IF NEW."holderMembershipId" IS NULL THEN RAISE EXCEPTION 'Incoming warehouse offer must remain driver-held'; END IF;
 END IF;
 RETURN NEW;
END $$;
CREATE TRIGGER "WarehouseParcelState_typed_pending" BEFORE INSERT OR UPDATE ON "WarehouseParcelState" FOR EACH ROW EXECUTE FUNCTION cp_linehaul_pending_holder();
ALTER TABLE "WarehouseReceiptOffer" ADD CONSTRAINT "WarehouseReceiptOffer_driver_trip" CHECK(kind<>'driver' OR "linehaulTripId" IS NOT NULL);
ALTER TABLE "WarehouseParcelState" ADD CONSTRAINT "WarehouseParcelState_leg_pair" CHECK(("currentLegId" IS NULL)=("currentManifestParcelId" IS NULL));
CREATE FUNCTION cp_linehaul_manifest_receipt() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN
 IF NEW."loadedOperationId" IS NOT NULL AND NOT EXISTS(SELECT 1 FROM "WarehouseOperation" o JOIN "LinehaulTrip" t ON t.id=NEW."tripId" WHERE o."operationId"=NEW."loadedOperationId" AND o."tenantId"=NEW."tenantId" AND o."companyId"=NEW."companyId" AND o."orderId"=NEW."orderId" AND o.kind='accept-load' AND o.result->>'tripId'=NEW."tripId"::text AND o."actorMembershipId"=t."driverMembershipId") THEN RAISE EXCEPTION 'Exact confirmed driver acceptance receipt required'; END IF;
 IF NEW."unloadedOperationId" IS NOT NULL AND NOT EXISTS(SELECT 1 FROM "WarehouseOperation" o WHERE o."operationId"=NEW."unloadedOperationId" AND o."tenantId"=NEW."tenantId" AND o."companyId"=NEW."companyId" AND o."orderId"=NEW."orderId" AND o.kind='receive' AND o.result->'acceptedParcelIds' ? NEW."parcelId"::text) THEN RAISE EXCEPTION 'Exact confirmed warehouse receipt required'; END IF;
 RETURN NEW; END $$;
CREATE CONSTRAINT TRIGGER "LinehaulManifestParcel_receipts" AFTER INSERT OR UPDATE ON "LinehaulManifestParcel" DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION cp_linehaul_manifest_receipt();

-- Additive trip tables; no operational backfill. Custom triggers/indexes are SQL-owned.
CREATE TABLE "LinehaulVehicle" (
    "id" UUID NOT NULL,
    "tenantId" UUID NOT NULL,
    "companyId" UUID NOT NULL,
    "createdAt" TIMESTAMPTZ(6) NOT NULL DEFAULT clock_timestamp(),
    "registrationRef" TEXT NOT NULL,
    "label" TEXT NOT NULL,
    "active" BOOLEAN NOT NULL DEFAULT true,
    "version" INTEGER NOT NULL DEFAULT 0,

    CONSTRAINT "LinehaulVehicle_pkey" PRIMARY KEY ("id")
);

CREATE TABLE "LinehaulTrip" (
    "id" UUID NOT NULL,
    "tenantId" UUID NOT NULL,
    "companyId" UUID NOT NULL,
    "createdAt" TIMESTAMPTZ(6) NOT NULL DEFAULT clock_timestamp(),
    "reference" TEXT NOT NULL,
    "status" TEXT NOT NULL DEFAULT 'draft',
    "version" INTEGER NOT NULL DEFAULT 0,
    "routeMode" TEXT NOT NULL,
    "driverMembershipId" UUID,
    "vehicleId" UUID,
    "plannedDepartureAt" TIMESTAMPTZ(6),
    "departureTimezone" TEXT NOT NULL,
    "limits" JSONB NOT NULL,
    "publishedAt" TIMESTAMPTZ(6),

    CONSTRAINT "LinehaulTrip_pkey" PRIMARY KEY ("id")
);

CREATE TABLE "LinehaulTripStop" (
    "id" UUID NOT NULL,
    "tenantId" UUID NOT NULL,
    "companyId" UUID NOT NULL,
    "createdAt" TIMESTAMPTZ(6) NOT NULL DEFAULT clock_timestamp(),
    "tripId" UUID NOT NULL,
    "sequence" INTEGER NOT NULL,
    "warehouseId" UUID NOT NULL,
    "removedAt" TIMESTAMPTZ(6),

    CONSTRAINT "LinehaulTripStop_pkey" PRIMARY KEY ("id")
);

CREATE TABLE "OrderLegParcel" (
    "id" UUID NOT NULL,
    "tenantId" UUID NOT NULL,
    "companyId" UUID NOT NULL,
    "createdAt" TIMESTAMPTZ(6) NOT NULL DEFAULT clock_timestamp(),
    "orderId" UUID NOT NULL,
    "parcelId" UUID NOT NULL,
    "legId" UUID NOT NULL,
    "ordinal" INTEGER NOT NULL,
    "predecessorId" UUID,

    CONSTRAINT "OrderLegParcel_pkey" PRIMARY KEY ("id")
);

CREATE TABLE "LinehaulManifestParcel" (
    "loadedOperationId" UUID,
    "unloadedOperationId" UUID,
    "id" UUID NOT NULL,
    "tenantId" UUID NOT NULL,
    "companyId" UUID NOT NULL,
    "createdAt" TIMESTAMPTZ(6) NOT NULL DEFAULT clock_timestamp(),
    "tripId" UUID NOT NULL,
    "orderId" UUID NOT NULL,
    "parcelId" UUID NOT NULL,
    "loadStopId" UUID NOT NULL,
    "unloadStopId" UUID NOT NULL,
    "journeyEdgeId" UUID,
    "predecessorEdgeId" UUID,
    "orderLegId" UUID,
    "publishedAt" TIMESTAMPTZ(6),
    "allocationClosedAt" TIMESTAMPTZ(6),
    "removedAt" TIMESTAMPTZ(6),

    CONSTRAINT "LinehaulManifestParcel_pkey" PRIMARY KEY ("id")
);

CREATE TABLE "LinehaulTripOperation" (
    "id" UUID NOT NULL,
    "tenantId" UUID NOT NULL,
    "companyId" UUID NOT NULL,
    "createdAt" TIMESTAMPTZ(6) NOT NULL DEFAULT clock_timestamp(),
    "tripId" UUID,
    "actorMembershipId" UUID NOT NULL,
    "kind" TEXT NOT NULL,
    "intentHash" CHAR(64) NOT NULL,
    "result" JSONB NOT NULL,

    CONSTRAINT "LinehaulTripOperation_pkey" PRIMARY KEY ("id")
);

CREATE TABLE "LinehaulTripEvent" (
    "id" UUID NOT NULL,
    "tenantId" UUID NOT NULL,
    "companyId" UUID NOT NULL,
    "createdAt" TIMESTAMPTZ(6) NOT NULL DEFAULT clock_timestamp(),
    "tripId" UUID NOT NULL,
    "operationId" UUID NOT NULL,
    "actorMembershipId" UUID NOT NULL,
    "kind" TEXT NOT NULL,
    "content" JSONB NOT NULL,

    CONSTRAINT "LinehaulTripEvent_pkey" PRIMARY KEY ("id")
);

CREATE TABLE "LinehaulStopProgress" (
    "id" UUID NOT NULL,
    "tenantId" UUID NOT NULL,
    "companyId" UUID NOT NULL,
    "createdAt" TIMESTAMPTZ(6) NOT NULL DEFAULT clock_timestamp(),
    "tripId" UUID NOT NULL,
    "stopId" UUID NOT NULL,
    "arrivedAt" TIMESTAMPTZ(6),
    "departedAt" TIMESTAMPTZ(6),
    "version" INTEGER NOT NULL DEFAULT 0,

    CONSTRAINT "LinehaulStopProgress_pkey" PRIMARY KEY ("id")
);

CREATE TABLE "LinehaulNumberCounter" (
    "id" UUID NOT NULL,
    "tenantId" UUID NOT NULL,
    "companyId" UUID NOT NULL,
    "createdAt" TIMESTAMPTZ(6) NOT NULL DEFAULT clock_timestamp(),
    "nextValue" INTEGER NOT NULL DEFAULT 1,

    CONSTRAINT "LinehaulNumberCounter_pkey" PRIMARY KEY ("id")
);

CREATE TABLE "LinehaulDelegationCeiling" (
    "intent" JSONB NOT NULL,
    "operatorId" TEXT NOT NULL,
    "keyFingerprint" CHAR(64) NOT NULL,
    "delegationRole" TEXT NOT NULL CHECK("delegationRole" IN ('maker','checker')),
    "baseAuthorizationVersion" INTEGER NOT NULL,
    "enabled" BOOLEAN NOT NULL DEFAULT true,
    "id" UUID NOT NULL,
    "tenantId" UUID NOT NULL,
    "companyId" UUID NOT NULL,
    "createdAt" TIMESTAMPTZ(6) NOT NULL DEFAULT clock_timestamp(),
    "membershipId" UUID NOT NULL,
    "revision" INTEGER NOT NULL,
    "profiles" TEXT[],
    "warehouseIds" UUID[],
    "permitFingerprint" CHAR(64) NOT NULL,
    "acceptedAt" TIMESTAMPTZ(6),

    CONSTRAINT "LinehaulDelegationCeiling_pkey" PRIMARY KEY ("id")
);

CREATE INDEX "LinehaulVehicle_tenantId_companyId_id_idx" ON "LinehaulVehicle"("tenantId", "companyId", "id");

CREATE UNIQUE INDEX "LinehaulVehicle_tenantId_companyId_registrationRef_key" ON "LinehaulVehicle"("tenantId", "companyId", "registrationRef");

CREATE UNIQUE INDEX "LinehaulVehicle_id_tenantId_companyId_key" ON "LinehaulVehicle"("id", "tenantId", "companyId");

CREATE INDEX "LinehaulTrip_tenantId_companyId_id_idx" ON "LinehaulTrip"("tenantId", "companyId", "id");

CREATE UNIQUE INDEX "LinehaulTrip_tenantId_companyId_reference_key" ON "LinehaulTrip"("tenantId", "companyId", "reference");

CREATE UNIQUE INDEX "LinehaulTrip_id_tenantId_companyId_key" ON "LinehaulTrip"("id", "tenantId", "companyId");

CREATE INDEX "LinehaulTripStop_tenantId_companyId_id_idx" ON "LinehaulTripStop"("tenantId", "companyId", "id");

CREATE UNIQUE INDEX "LinehaulTripStop_id_tripId_tenantId_companyId_key" ON "LinehaulTripStop"("id", "tripId", "tenantId", "companyId");

CREATE UNIQUE INDEX "LinehaulTripStop_id_tenantId_companyId_key" ON "LinehaulTripStop"("id", "tenantId", "companyId");

CREATE INDEX "OrderLegParcel_tenantId_companyId_id_idx" ON "OrderLegParcel"("tenantId", "companyId", "id");

CREATE UNIQUE INDEX "OrderLegParcel_id_tenantId_companyId_orderId_parcelId_key" ON "OrderLegParcel"("id", "tenantId", "companyId", "orderId", "parcelId");

CREATE UNIQUE INDEX "OrderLegParcel_tenantId_companyId_parcelId_ordinal_key" ON "OrderLegParcel"("tenantId", "companyId", "parcelId", "ordinal");

CREATE UNIQUE INDEX "OrderLegParcel_legId_parcelId_key" ON "OrderLegParcel"("legId", "parcelId");

CREATE UNIQUE INDEX "OrderLegParcel_id_tenantId_companyId_key" ON "OrderLegParcel"("id", "tenantId", "companyId");

CREATE INDEX "LinehaulManifestParcel_tenantId_companyId_id_idx" ON "LinehaulManifestParcel"("tenantId", "companyId", "id");

CREATE UNIQUE INDEX "LinehaulManifestParcel_id_parcelId_orderId_key" ON "LinehaulManifestParcel"("id", "parcelId", "orderId");

CREATE UNIQUE INDEX "LinehaulManifestParcel_id_parcelId_key" ON "LinehaulManifestParcel"("id", "parcelId");

CREATE UNIQUE INDEX "LinehaulManifestParcel_id_tripId_tenantId_companyId_key" ON "LinehaulManifestParcel"("id", "tripId", "tenantId", "companyId");

CREATE UNIQUE INDEX "LinehaulManifestParcel_id_tenantId_companyId_key" ON "LinehaulManifestParcel"("id", "tenantId", "companyId");

CREATE INDEX "LinehaulTripOperation_tenantId_companyId_id_idx" ON "LinehaulTripOperation"("tenantId", "companyId", "id");

CREATE UNIQUE INDEX "LinehaulTripOperation_id_tenantId_companyId_key" ON "LinehaulTripOperation"("id", "tenantId", "companyId");

CREATE INDEX "LinehaulTripEvent_tenantId_companyId_tripId_createdAt_idx" ON "LinehaulTripEvent"("tenantId", "companyId", "tripId", "createdAt");

CREATE INDEX "LinehaulTripEvent_tenantId_companyId_id_idx" ON "LinehaulTripEvent"("tenantId", "companyId", "id");

CREATE UNIQUE INDEX "LinehaulTripEvent_id_tenantId_companyId_key" ON "LinehaulTripEvent"("id", "tenantId", "companyId");

CREATE UNIQUE INDEX "LinehaulStopProgress_stopId_key" ON "LinehaulStopProgress"("stopId");

CREATE INDEX "LinehaulStopProgress_tenantId_companyId_id_idx" ON "LinehaulStopProgress"("tenantId", "companyId", "id");

CREATE UNIQUE INDEX "LinehaulStopProgress_id_tenantId_companyId_key" ON "LinehaulStopProgress"("id", "tenantId", "companyId");

CREATE INDEX "LinehaulNumberCounter_tenantId_companyId_id_idx" ON "LinehaulNumberCounter"("tenantId", "companyId", "id");

CREATE UNIQUE INDEX "LinehaulNumberCounter_tenantId_companyId_key" ON "LinehaulNumberCounter"("tenantId", "companyId");

CREATE UNIQUE INDEX "LinehaulNumberCounter_id_tenantId_companyId_key" ON "LinehaulNumberCounter"("id", "tenantId", "companyId");

CREATE INDEX "LinehaulDelegationCeiling_tenantId_companyId_id_idx" ON "LinehaulDelegationCeiling"("tenantId", "companyId", "id");

CREATE UNIQUE INDEX "LinehaulDelegationCeiling_tenantId_companyId_membershipId_r_key" ON "LinehaulDelegationCeiling"("tenantId", "companyId", "membershipId", "revision");

CREATE UNIQUE INDEX "LinehaulDelegationCeiling_id_tenantId_companyId_key" ON "LinehaulDelegationCeiling"("id", "tenantId", "companyId");

ALTER TABLE "LinehaulVehicle" ADD CONSTRAINT "LinehaulVehicle_tenantId_companyId_fkey" FOREIGN KEY ("tenantId", "companyId") REFERENCES "Organization"("tenantId", "id") ON DELETE NO ACTION ON UPDATE NO ACTION;

ALTER TABLE "LinehaulTrip" ADD CONSTRAINT "LinehaulTrip_tenantId_companyId_fkey" FOREIGN KEY ("tenantId", "companyId") REFERENCES "Organization"("tenantId", "id") ON DELETE NO ACTION ON UPDATE NO ACTION;

ALTER TABLE "LinehaulTrip" ADD CONSTRAINT "LinehaulTrip_driverMembershipId_tenantId_companyId_fkey" FOREIGN KEY ("driverMembershipId", "tenantId", "companyId") REFERENCES "CompanyMembership"("id", "tenantId", "companyId") ON DELETE NO ACTION ON UPDATE NO ACTION;

ALTER TABLE "LinehaulTrip" ADD CONSTRAINT "LinehaulTrip_vehicleId_tenantId_companyId_fkey" FOREIGN KEY ("vehicleId", "tenantId", "companyId") REFERENCES "LinehaulVehicle"("id", "tenantId", "companyId") ON DELETE NO ACTION ON UPDATE NO ACTION;

ALTER TABLE "LinehaulTripStop" ADD CONSTRAINT "LinehaulTripStop_tenantId_companyId_fkey" FOREIGN KEY ("tenantId", "companyId") REFERENCES "Organization"("tenantId", "id") ON DELETE NO ACTION ON UPDATE NO ACTION;

ALTER TABLE "LinehaulTripStop" ADD CONSTRAINT "LinehaulTripStop_tripId_tenantId_companyId_fkey" FOREIGN KEY ("tripId", "tenantId", "companyId") REFERENCES "LinehaulTrip"("id", "tenantId", "companyId") ON DELETE NO ACTION ON UPDATE NO ACTION;

ALTER TABLE "LinehaulTripStop" ADD CONSTRAINT "LinehaulTripStop_tenantId_warehouseId_fkey" FOREIGN KEY ("tenantId", "warehouseId") REFERENCES "Warehouse"("tenantId", "id") ON DELETE NO ACTION ON UPDATE NO ACTION;

ALTER TABLE "OrderLegParcel" ADD CONSTRAINT "OrderLegParcel_tenantId_companyId_fkey" FOREIGN KEY ("tenantId", "companyId") REFERENCES "Organization"("tenantId", "id") ON DELETE NO ACTION ON UPDATE NO ACTION;

ALTER TABLE "OrderLegParcel" ADD CONSTRAINT "OrderLegParcel_tenantId_orderId_companyId_fkey" FOREIGN KEY ("tenantId", "orderId", "companyId") REFERENCES "Order"("tenantId", "id", "ownerOrgId") ON DELETE NO ACTION ON UPDATE NO ACTION;

ALTER TABLE "OrderLegParcel" ADD CONSTRAINT "OrderLegParcel_parcelId_orderId_fkey" FOREIGN KEY ("parcelId", "orderId") REFERENCES "Parcel"("id", "orderId") ON DELETE NO ACTION ON UPDATE NO ACTION;

ALTER TABLE "OrderLegParcel" ADD CONSTRAINT "OrderLegParcel_legId_orderId_fkey" FOREIGN KEY ("legId", "orderId") REFERENCES "OrderLeg"("id", "orderId") ON DELETE NO ACTION ON UPDATE NO ACTION;

ALTER TABLE "OrderLegParcel" ADD CONSTRAINT "OrderLegParcel_predecessorId_tenantId_companyId_orderId_pa_fkey" FOREIGN KEY ("predecessorId", "tenantId", "companyId", "orderId", "parcelId") REFERENCES "OrderLegParcel"("id", "tenantId", "companyId", "orderId", "parcelId") ON DELETE NO ACTION ON UPDATE NO ACTION;

ALTER TABLE "LinehaulManifestParcel" ADD CONSTRAINT "LinehaulManifestParcel_loadedOperationId_fkey" FOREIGN KEY ("loadedOperationId") REFERENCES "WarehouseOperation"("operationId") ON DELETE NO ACTION ON UPDATE NO ACTION;

ALTER TABLE "LinehaulManifestParcel" ADD CONSTRAINT "LinehaulManifestParcel_unloadedOperationId_fkey" FOREIGN KEY ("unloadedOperationId") REFERENCES "WarehouseOperation"("operationId") ON DELETE NO ACTION ON UPDATE NO ACTION;

ALTER TABLE "LinehaulManifestParcel" ADD CONSTRAINT "LinehaulManifestParcel_tenantId_companyId_fkey" FOREIGN KEY ("tenantId", "companyId") REFERENCES "Organization"("tenantId", "id") ON DELETE NO ACTION ON UPDATE NO ACTION;

ALTER TABLE "LinehaulManifestParcel" ADD CONSTRAINT "LinehaulManifestParcel_tripId_tenantId_companyId_fkey" FOREIGN KEY ("tripId", "tenantId", "companyId") REFERENCES "LinehaulTrip"("id", "tenantId", "companyId") ON DELETE NO ACTION ON UPDATE NO ACTION;

ALTER TABLE "LinehaulManifestParcel" ADD CONSTRAINT "LinehaulManifestParcel_tenantId_orderId_companyId_fkey" FOREIGN KEY ("tenantId", "orderId", "companyId") REFERENCES "Order"("tenantId", "id", "ownerOrgId") ON DELETE NO ACTION ON UPDATE NO ACTION;

ALTER TABLE "LinehaulManifestParcel" ADD CONSTRAINT "LinehaulManifestParcel_parcelId_orderId_fkey" FOREIGN KEY ("parcelId", "orderId") REFERENCES "Parcel"("id", "orderId") ON DELETE NO ACTION ON UPDATE NO ACTION;

ALTER TABLE "LinehaulManifestParcel" ADD CONSTRAINT "LinehaulManifestParcel_loadStopId_tripId_tenantId_companyI_fkey" FOREIGN KEY ("loadStopId", "tripId", "tenantId", "companyId") REFERENCES "LinehaulTripStop"("id", "tripId", "tenantId", "companyId") ON DELETE NO ACTION ON UPDATE NO ACTION;

ALTER TABLE "LinehaulManifestParcel" ADD CONSTRAINT "LinehaulManifestParcel_unloadStopId_tripId_tenantId_compan_fkey" FOREIGN KEY ("unloadStopId", "tripId", "tenantId", "companyId") REFERENCES "LinehaulTripStop"("id", "tripId", "tenantId", "companyId") ON DELETE NO ACTION ON UPDATE NO ACTION;

ALTER TABLE "LinehaulManifestParcel" ADD CONSTRAINT "LinehaulManifestParcel_journeyEdgeId_tenantId_companyId_or_fkey" FOREIGN KEY ("journeyEdgeId", "tenantId", "companyId", "orderId", "parcelId") REFERENCES "OrderLegParcel"("id", "tenantId", "companyId", "orderId", "parcelId") ON DELETE NO ACTION ON UPDATE NO ACTION;

ALTER TABLE "LinehaulManifestParcel" ADD CONSTRAINT "LinehaulManifestParcel_predecessorEdgeId_tenantId_companyI_fkey" FOREIGN KEY ("predecessorEdgeId", "tenantId", "companyId", "orderId", "parcelId") REFERENCES "OrderLegParcel"("id", "tenantId", "companyId", "orderId", "parcelId") ON DELETE NO ACTION ON UPDATE NO ACTION;

ALTER TABLE "LinehaulManifestParcel" ADD CONSTRAINT "LinehaulManifestParcel_orderLegId_orderId_fkey" FOREIGN KEY ("orderLegId", "orderId") REFERENCES "OrderLeg"("id", "orderId") ON DELETE NO ACTION ON UPDATE NO ACTION;

ALTER TABLE "LinehaulTripOperation" ADD CONSTRAINT "LinehaulTripOperation_tenantId_companyId_fkey" FOREIGN KEY ("tenantId", "companyId") REFERENCES "Organization"("tenantId", "id") ON DELETE NO ACTION ON UPDATE NO ACTION;

ALTER TABLE "LinehaulTripOperation" ADD CONSTRAINT "LinehaulTripOperation_tripId_tenantId_companyId_fkey" FOREIGN KEY ("tripId", "tenantId", "companyId") REFERENCES "LinehaulTrip"("id", "tenantId", "companyId") ON DELETE NO ACTION ON UPDATE NO ACTION;

ALTER TABLE "LinehaulTripOperation" ADD CONSTRAINT "LinehaulTripOperation_actorMembershipId_tenantId_companyId_fkey" FOREIGN KEY ("actorMembershipId", "tenantId", "companyId") REFERENCES "CompanyMembership"("id", "tenantId", "companyId") ON DELETE NO ACTION ON UPDATE NO ACTION;

ALTER TABLE "LinehaulTripEvent" ADD CONSTRAINT "LinehaulTripEvent_tenantId_companyId_fkey" FOREIGN KEY ("tenantId", "companyId") REFERENCES "Organization"("tenantId", "id") ON DELETE NO ACTION ON UPDATE NO ACTION;

ALTER TABLE "LinehaulTripEvent" ADD CONSTRAINT "LinehaulTripEvent_tripId_tenantId_companyId_fkey" FOREIGN KEY ("tripId", "tenantId", "companyId") REFERENCES "LinehaulTrip"("id", "tenantId", "companyId") ON DELETE NO ACTION ON UPDATE NO ACTION;

ALTER TABLE "LinehaulTripEvent" ADD CONSTRAINT "LinehaulTripEvent_actorMembershipId_tenantId_companyId_fkey" FOREIGN KEY ("actorMembershipId", "tenantId", "companyId") REFERENCES "CompanyMembership"("id", "tenantId", "companyId") ON DELETE NO ACTION ON UPDATE NO ACTION;

ALTER TABLE "LinehaulStopProgress" ADD CONSTRAINT "LinehaulStopProgress_tenantId_companyId_fkey" FOREIGN KEY ("tenantId", "companyId") REFERENCES "Organization"("tenantId", "id") ON DELETE NO ACTION ON UPDATE NO ACTION;

ALTER TABLE "LinehaulStopProgress" ADD CONSTRAINT "LinehaulStopProgress_tripId_tenantId_companyId_fkey" FOREIGN KEY ("tripId", "tenantId", "companyId") REFERENCES "LinehaulTrip"("id", "tenantId", "companyId") ON DELETE NO ACTION ON UPDATE NO ACTION;

ALTER TABLE "LinehaulStopProgress" ADD CONSTRAINT "LinehaulStopProgress_stopId_tripId_tenantId_companyId_fkey" FOREIGN KEY ("stopId", "tripId", "tenantId", "companyId") REFERENCES "LinehaulTripStop"("id", "tripId", "tenantId", "companyId") ON DELETE NO ACTION ON UPDATE NO ACTION;

ALTER TABLE "LinehaulNumberCounter" ADD CONSTRAINT "LinehaulNumberCounter_tenantId_companyId_fkey" FOREIGN KEY ("tenantId", "companyId") REFERENCES "Organization"("tenantId", "id") ON DELETE NO ACTION ON UPDATE NO ACTION;

ALTER TABLE "LinehaulDelegationCeiling" ADD CONSTRAINT "LinehaulDelegationCeiling_tenantId_companyId_fkey" FOREIGN KEY ("tenantId", "companyId") REFERENCES "Organization"("tenantId", "id") ON DELETE NO ACTION ON UPDATE NO ACTION;

ALTER TABLE "LinehaulDelegationCeiling" ADD CONSTRAINT "LinehaulDelegationCeiling_membershipId_tenantId_companyId_fkey" FOREIGN KEY ("membershipId", "tenantId", "companyId") REFERENCES "CompanyMembership"("id", "tenantId", "companyId") ON DELETE NO ACTION ON UPDATE NO ACTION;

ALTER TABLE "LinehaulTrip" ADD CONSTRAINT "LinehaulTrip_status_check" CHECK(status IN ('draft','published','accepted','in_progress','completed','withdrawn')),
 ADD CONSTRAINT "LinehaulTrip_mode_check" CHECK("routeMode" IN ('direct','multiple')),
 ADD CONSTRAINT "LinehaulTrip_publish_required" CHECK(status='draft' OR ("driverMembershipId" IS NOT NULL AND "vehicleId" IS NOT NULL AND "plannedDepartureAt" IS NOT NULL AND "publishedAt" IS NOT NULL));
ALTER TABLE "LinehaulTripStop" ADD CONSTRAINT "LinehaulTripStop_sequence_check" CHECK(sequence BETWEEN 1 AND 20);
CREATE UNIQUE INDEX "LinehaulTripStop_live_sequence" ON "LinehaulTripStop"("tripId",sequence) WHERE "removedAt" IS NULL;
CREATE UNIQUE INDEX "LinehaulTrip_active_driver" ON "LinehaulTrip"("tenantId","companyId","driverMembershipId") WHERE status IN ('accepted','in_progress');
CREATE UNIQUE INDEX "LinehaulTrip_active_vehicle" ON "LinehaulTrip"("tenantId","companyId","vehicleId") WHERE status IN ('accepted','in_progress');
CREATE UNIQUE INDEX "LinehaulManifest_live_parcel" ON "LinehaulManifestParcel"("tripId","parcelId") WHERE "removedAt" IS NULL;
CREATE UNIQUE INDEX "LinehaulManifest_active_edge" ON "LinehaulManifestParcel"("journeyEdgeId") WHERE "publishedAt" IS NOT NULL AND "allocationClosedAt" IS NULL AND "removedAt" IS NULL;
ALTER TABLE "OrderLegParcel" ADD CONSTRAINT "OrderLegParcel_ordinal_positive" CHECK(ordinal>0);
ALTER TABLE "LinehaulStopProgress" ADD CONSTRAINT "LinehaulStopProgress_depart_after_arrive" CHECK("departedAt" IS NULL OR ("arrivedAt" IS NOT NULL AND "departedAt">="arrivedAt"));
ALTER TABLE "LinehaulNumberCounter" ADD CONSTRAINT "LinehaulNumberCounter_positive" CHECK("nextValue">0);
CREATE FUNCTION cp_linehaul_append_only() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'Linehaul history is append only' USING ERRCODE='23514'; END $$;
CREATE TRIGGER "LinehaulTripOperation_history" BEFORE UPDATE OR DELETE ON "LinehaulTripOperation" FOR EACH ROW EXECUTE FUNCTION cp_linehaul_append_only();
CREATE TRIGGER "LinehaulTripEvent_history" BEFORE UPDATE OR DELETE ON "LinehaulTripEvent" FOR EACH ROW EXECUTE FUNCTION cp_linehaul_append_only();
CREATE TRIGGER "OrderLegParcel_history" BEFORE UPDATE OR DELETE ON "OrderLegParcel" FOR EACH ROW EXECUTE FUNCTION cp_linehaul_append_only();
CREATE TRIGGER "LinehaulDelegationCeiling_history" BEFORE UPDATE OR DELETE ON "LinehaulDelegationCeiling" FOR EACH ROW EXECUTE FUNCTION cp_linehaul_append_only();
CREATE FUNCTION cp_linehaul_trip_guard() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
 IF TG_OP='DELETE' THEN RAISE EXCEPTION 'Trip history cannot be deleted'; END IF;
 IF NEW.id<>OLD.id OR NEW."tenantId"<>OLD."tenantId" OR NEW."companyId"<>OLD."companyId" OR NEW.reference<>OLD.reference OR NEW."createdAt"<>OLD."createdAt" OR NEW.version<>OLD.version+1 THEN RAISE EXCEPTION 'Immutable trip identity and exact next version required'; END IF;
 IF OLD.status<>'draft' AND (NEW."driverMembershipId",NEW."vehicleId",NEW."plannedDepartureAt",NEW."departureTimezone",NEW."routeMode",NEW.limits,NEW."publishedAt") IS DISTINCT FROM (OLD."driverMembershipId",OLD."vehicleId",OLD."plannedDepartureAt",OLD."departureTimezone",OLD."routeMode",OLD.limits,OLD."publishedAt") THEN RAISE EXCEPTION 'Published plan is immutable'; END IF;
 IF NEW.status<>OLD.status AND NOT ((OLD.status='draft' AND NEW.status='published') OR (OLD.status='published' AND NEW.status IN ('accepted','withdrawn')) OR (OLD.status='accepted' AND NEW.status='in_progress') OR (OLD.status='in_progress' AND NEW.status='completed')) THEN RAISE EXCEPTION 'Invalid trip transition'; END IF;
 RETURN NEW;
END $$;
CREATE TRIGGER "LinehaulTrip_history" BEFORE UPDATE OR DELETE ON "LinehaulTrip" FOR EACH ROW EXECUTE FUNCTION cp_linehaul_trip_guard();
CREATE FUNCTION cp_linehaul_plan_guard() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE s text; l integer; u integer;
BEGIN
 IF TG_OP='DELETE' THEN RAISE EXCEPTION 'Plan entries are retained, not deleted'; END IF;
 SELECT status INTO s FROM "LinehaulTrip" WHERE id=NEW."tripId" AND "tenantId"=NEW."tenantId" AND "companyId"=NEW."companyId" FOR SHARE;
 IF s IS NULL THEN RAISE EXCEPTION 'Owned trip required'; END IF;
 IF TG_OP='UPDATE' THEN
  IF (NEW.id,NEW."tripId",NEW."tenantId",NEW."companyId",NEW."createdAt") IS DISTINCT FROM (OLD.id,OLD."tripId",OLD."tenantId",OLD."companyId",OLD."createdAt") THEN RAISE EXCEPTION 'Immutable plan identity'; END IF;
  IF s<>'draft' THEN
   IF TG_TABLE_NAME='LinehaulTripStop' THEN RAISE EXCEPTION 'Published stops are frozen'; END IF;
   IF (to_jsonb(NEW)-ARRAY['allocationClosedAt','loadedOperationId','unloadedOperationId']) IS DISTINCT FROM (to_jsonb(OLD)-ARRAY['allocationClosedAt','loadedOperationId','unloadedOperationId']) THEN RAISE EXCEPTION 'Published manifest is frozen'; END IF;
   IF NEW."allocationClosedAt" IS DISTINCT FROM OLD."allocationClosedAt" AND (s NOT IN ('withdrawn','completed') OR OLD."allocationClosedAt" IS NOT NULL) THEN RAISE EXCEPTION 'Reservation cannot be released'; END IF;
   IF OLD."loadedOperationId" IS NOT NULL AND NEW."loadedOperationId" IS DISTINCT FROM OLD."loadedOperationId" OR OLD."unloadedOperationId" IS NOT NULL AND NEW."unloadedOperationId" IS DISTINCT FROM OLD."unloadedOperationId" THEN RAISE EXCEPTION 'Confirmed cargo receipts cannot be replaced'; END IF;
   IF (NEW."loadedOperationId",NEW."unloadedOperationId") IS DISTINCT FROM (OLD."loadedOperationId",OLD."unloadedOperationId") AND s NOT IN ('accepted','in_progress') THEN RAISE EXCEPTION 'Active accepted trip required'; END IF;
  END IF;
 ELSIF s<>'draft' THEN RAISE EXCEPTION 'Published manifest is frozen'; END IF;
 IF TG_TABLE_NAME='LinehaulManifestParcel' THEN
  SELECT sequence INTO l FROM "LinehaulTripStop" WHERE id=NEW."loadStopId" AND "tripId"=NEW."tripId" AND "removedAt" IS NULL;
  SELECT sequence INTO u FROM "LinehaulTripStop" WHERE id=NEW."unloadStopId" AND "tripId"=NEW."tripId" AND "removedAt" IS NULL;
  IF l IS NULL OR u IS NULL OR l>=u THEN RAISE EXCEPTION 'Loading must precede unloading at exact live stops'; END IF;
 END IF;
 RETURN NEW;
END $$;
CREATE TRIGGER "LinehaulTripStop_history" BEFORE INSERT OR UPDATE OR DELETE ON "LinehaulTripStop" FOR EACH ROW EXECUTE FUNCTION cp_linehaul_plan_guard();
CREATE TRIGGER "LinehaulManifestParcel_history" BEFORE INSERT OR UPDATE OR DELETE ON "LinehaulManifestParcel" FOR EACH ROW EXECUTE FUNCTION cp_linehaul_plan_guard();
ALTER TABLE "LinehaulTrip" ADD CONSTRAINT "LinehaulTrip_limits_check" CHECK ((limits->>'stops')::int BETWEEN 2 AND 20 AND (limits->>'orders')::int BETWEEN 1 AND 25 AND (limits->>'parcels')::int BETWEEN 1 AND 250 AND limits ?& ARRAY['stops','orders','parcels']);
ALTER TABLE "LinehaulManifestParcel" ADD CONSTRAINT "LinehaulManifest_publish_binding" CHECK("publishedAt" IS NULL OR ("orderLegId" IS NOT NULL AND "journeyEdgeId" IS NOT NULL)), ADD CONSTRAINT "LinehaulManifest_unload_after_load" CHECK("unloadedOperationId" IS NULL OR "loadedOperationId" IS NOT NULL);
ALTER TABLE "LinehaulManifestParcel" ALTER CONSTRAINT "LinehaulManifestParcel_loadedOperationId_fkey" DEFERRABLE INITIALLY DEFERRED;
ALTER TABLE "LinehaulManifestParcel" ALTER CONSTRAINT "LinehaulManifestParcel_unloadedOperationId_fkey" DEFERRABLE INITIALLY DEFERRED;
CREATE FUNCTION cp_linehaul_journey_guard() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE prior "OrderLegParcel"; source_wh uuid; target_wh uuid;
BEGIN
 SELECT "fromWarehouseId","toWarehouseId" INTO source_wh,target_wh FROM "OrderLeg" WHERE id=NEW."legId" AND "orderId"=NEW."orderId" AND "carrierProviderId" IS NULL AND "carrierBookingStatus"='not_requested';
 IF source_wh IS NULL OR target_wh IS NULL OR source_wh=target_wh THEN RAISE EXCEPTION 'Valid internal shipment leg required'; END IF;
 IF NEW."predecessorId" IS NULL THEN
  IF NEW.ordinal<>1 THEN RAISE EXCEPTION 'First parcel journey ordinal required'; END IF;
 ELSE
  SELECT * INTO prior FROM "OrderLegParcel" WHERE id=NEW."predecessorId" AND "tenantId"=NEW."tenantId" AND "companyId"=NEW."companyId" AND "parcelId"=NEW."parcelId" AND "orderId"=NEW."orderId";
  IF prior.id IS NULL OR NEW.ordinal<>prior.ordinal+1 OR NOT EXISTS(SELECT 1 FROM "OrderLeg" WHERE id=prior."legId" AND "toWarehouseId"=source_wh) THEN RAISE EXCEPTION 'Exact contiguous parcel journey required'; END IF;
 END IF;
 RETURN NEW;
END $$;
CREATE TRIGGER "OrderLegParcel_continuity" BEFORE INSERT ON "OrderLegParcel" FOR EACH ROW EXECUTE FUNCTION cp_linehaul_journey_guard();
CREATE FUNCTION cp_linehaul_progress_guard() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN
 IF TG_OP='DELETE' THEN RAISE EXCEPTION 'Physical trip progress is retained'; END IF;
 IF (NEW.id,NEW."tenantId",NEW."companyId",NEW."tripId",NEW."stopId",NEW."arrivedAt",NEW."createdAt") IS DISTINCT FROM (OLD.id,OLD."tenantId",OLD."companyId",OLD."tripId",OLD."stopId",OLD."arrivedAt",OLD."createdAt") OR OLD."departedAt" IS NOT NULL OR NEW."departedAt" IS NULL OR NEW.version<>OLD.version+1 THEN RAISE EXCEPTION 'Only one confirmed physical departure may follow immutable arrival'; END IF;
 RETURN NEW; END $$;
CREATE TRIGGER "LinehaulStopProgress_history" BEFORE UPDATE OR DELETE ON "LinehaulStopProgress" FOR EACH ROW EXECUTE FUNCTION cp_linehaul_progress_guard();
CREATE FUNCTION cp_linehaul_event_receipt() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN
 IF NOT EXISTS(SELECT 1 FROM "LinehaulTripOperation" o WHERE o.id=NEW."operationId" AND o."tenantId"=NEW."tenantId" AND o."companyId"=NEW."companyId" AND o."tripId"=NEW."tripId" AND o."actorMembershipId"=NEW."actorMembershipId")
 AND NOT EXISTS(SELECT 1 FROM "WarehouseOperation" o WHERE o."operationId"=NEW."operationId" AND o."tenantId"=NEW."tenantId" AND o."companyId"=NEW."companyId" AND o.result->>'tripId'=NEW."tripId"::text AND o."actorMembershipId"=NEW."actorMembershipId") THEN RAISE EXCEPTION 'Exact durable trip operation receipt required'; END IF;
 RETURN NEW; END $$;
CREATE CONSTRAINT TRIGGER "LinehaulTripEvent_receipt" AFTER INSERT ON "LinehaulTripEvent" DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION cp_linehaul_event_receipt();

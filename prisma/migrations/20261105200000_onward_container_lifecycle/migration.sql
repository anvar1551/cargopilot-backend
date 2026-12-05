-- Additive onward transport. No data backfill, authority grants or legacy custody repair.
CREATE TABLE "PackedLoadMovementReview" (
 id uuid PRIMARY KEY,"tenantId" uuid NOT NULL,"companyId" uuid NOT NULL,
 "loadId" uuid NOT NULL,"revisionId" uuid NOT NULL,"warehouseId" uuid NOT NULL,
 "nextUnloadWarehouseId" uuid NOT NULL,"actorMembershipId" uuid NOT NULL,
 "basisHash" char(64) NOT NULL,basis jsonb NOT NULL,"operationId" uuid NOT NULL,
 "createdAt" timestamptz NOT NULL DEFAULT clock_timestamp(),
 UNIQUE(id,"tenantId","companyId"),CHECK("warehouseId"<>"nextUnloadWarehouseId"),
 FOREIGN KEY("revisionId","loadId","tenantId","companyId") REFERENCES "PackedLoadRevision"(id,"loadId","tenantId","companyId"),
 FOREIGN KEY("tenantId","warehouseId") REFERENCES "Warehouse"("tenantId",id),
 FOREIGN KEY("tenantId","nextUnloadWarehouseId") REFERENCES "Warehouse"("tenantId",id),
 FOREIGN KEY("actorMembershipId","tenantId","companyId") REFERENCES "CompanyMembership"(id,"tenantId","companyId"),
 FOREIGN KEY("operationId","tenantId","companyId") REFERENCES "HandlingOperation"(id,"tenantId","companyId") DEFERRABLE INITIALLY DEFERRED
);
CREATE TABLE "PackedLoadMovement" (
 id uuid PRIMARY KEY,"tenantId" uuid NOT NULL,"companyId" uuid NOT NULL,
 "loadId" uuid NOT NULL,"revisionId" uuid NOT NULL,"reviewId" uuid NOT NULL,
 "originWarehouseId" uuid NOT NULL,"nextUnloadWarehouseId" uuid NOT NULL,
 status text NOT NULL DEFAULT 'prepared' CHECK(status IN ('prepared','draft','published','received','cancelled')),
 version integer NOT NULL DEFAULT 0 CHECK(version>=0),"tripId" uuid,
 "createdAt" timestamptz NOT NULL DEFAULT clock_timestamp(),
 UNIQUE(id,"tenantId","companyId"),UNIQUE(id,"loadId","revisionId","tenantId","companyId"),
 CHECK("originWarehouseId"<>"nextUnloadWarehouseId"),CHECK(status<>'prepared' OR "tripId" IS NULL),
 CHECK(status NOT IN ('draft','published','received') OR "tripId" IS NOT NULL),
 FOREIGN KEY("revisionId","loadId","tenantId","companyId") REFERENCES "PackedLoadRevision"(id,"loadId","tenantId","companyId"),
 FOREIGN KEY("reviewId","tenantId","companyId") REFERENCES "PackedLoadMovementReview"(id,"tenantId","companyId"),
 FOREIGN KEY("tripId","tenantId","companyId") REFERENCES "LinehaulTrip"(id,"tenantId","companyId"),
 FOREIGN KEY("tenantId","originWarehouseId") REFERENCES "Warehouse"("tenantId",id),
 FOREIGN KEY("tenantId","nextUnloadWarehouseId") REFERENCES "Warehouse"("tenantId",id)
);
CREATE UNIQUE INDEX "PackedLoadMovement_one_live" ON "PackedLoadMovement"("tenantId","companyId","loadId") WHERE status IN ('prepared','draft','published');
CREATE INDEX "PackedLoadMovement_queue" ON "PackedLoadMovement"("tenantId","companyId","originWarehouseId",status,id);
CREATE TABLE "PackedLoadOpening" (
 id uuid PRIMARY KEY,"tenantId" uuid NOT NULL,"companyId" uuid NOT NULL,
 "loadId" uuid NOT NULL,"revisionId" uuid NOT NULL,"warehouseId" uuid NOT NULL,
 "actorMembershipId" uuid NOT NULL,"operationId" uuid NOT NULL,
 version integer NOT NULL DEFAULT 0 CHECK(version>=0),status text NOT NULL DEFAULT 'open' CHECK(status IN ('open','completed')),
 reason text NOT NULL CHECK(length(reason) BETWEEN 10 AND 500),
 "createdAt" timestamptz NOT NULL DEFAULT clock_timestamp(),
 UNIQUE(id,"tenantId","companyId"),UNIQUE(id,"revisionId","tenantId","companyId"),UNIQUE("tenantId","companyId","loadId"),
 FOREIGN KEY("revisionId","loadId","tenantId","companyId") REFERENCES "PackedLoadRevision"(id,"loadId","tenantId","companyId"),
 FOREIGN KEY("tenantId","warehouseId") REFERENCES "Warehouse"("tenantId",id),
 FOREIGN KEY("actorMembershipId","tenantId","companyId") REFERENCES "CompanyMembership"(id,"tenantId","companyId"),
 FOREIGN KEY("operationId","tenantId","companyId") REFERENCES "HandlingOperation"(id,"tenantId","companyId") DEFERRABLE INITIALLY DEFERRED
);
CREATE TABLE "PackedLoadOpeningObservation" (
 id uuid PRIMARY KEY,"tenantId" uuid NOT NULL,"companyId" uuid NOT NULL,"openingId" uuid NOT NULL,
 "orderId" uuid NOT NULL,"parcelId" uuid NOT NULL,version integer NOT NULL CHECK(version>0),
 found boolean NOT NULL,damaged boolean NOT NULL,placement text NOT NULL CHECK(placement IN ('inside-load','removed-at-receiving-area','not-found')),
 notes text NOT NULL CHECK(length(notes)<=500),"evidenceIds" uuid[] NOT NULL DEFAULT '{}',"caseSetup" jsonb,
 "actorMembershipId" uuid NOT NULL,"operationId" uuid NOT NULL,"createdAt" timestamptz NOT NULL DEFAULT clock_timestamp(),"creationTransaction" xid8 NOT NULL DEFAULT pg_current_xact_id(),
 UNIQUE("openingId",version,"parcelId"),UNIQUE(id,"tenantId","companyId"),UNIQUE(id,"openingId","tenantId","companyId","orderId","parcelId"),
 CHECK((found AND placement<>'not-found') OR (NOT found AND NOT damaged AND placement='not-found')),
 FOREIGN KEY("openingId","tenantId","companyId") REFERENCES "PackedLoadOpening"(id,"tenantId","companyId"),
 FOREIGN KEY("tenantId","orderId","companyId") REFERENCES "Order"("tenantId",id,"ownerOrgId"),
 FOREIGN KEY("parcelId","orderId") REFERENCES "Parcel"(id,"orderId"),
 FOREIGN KEY("actorMembershipId","tenantId","companyId") REFERENCES "CompanyMembership"(id,"tenantId","companyId"),
 FOREIGN KEY("operationId","tenantId","companyId") REFERENCES "HandlingOperation"(id,"tenantId","companyId") DEFERRABLE INITIALLY DEFERRED
);
CREATE INDEX "OpeningObservation_latest" ON "PackedLoadOpeningObservation"("tenantId","companyId","openingId","parcelId",version DESC);
CREATE TABLE "PackedLoadParcelLineage" (
 "memberId" uuid PRIMARY KEY,"tenantId" uuid NOT NULL,"companyId" uuid NOT NULL,
 "sourceOpeningId" uuid NOT NULL,"sourceRevisionId" uuid NOT NULL,"sourceObservationId" uuid NOT NULL,
 "targetLoadId" uuid NOT NULL,"orderId" uuid NOT NULL,"parcelId" uuid NOT NULL,
 "operationId" uuid NOT NULL,"createdAt" timestamptz NOT NULL DEFAULT clock_timestamp(),
 FOREIGN KEY("memberId","tenantId","companyId","targetLoadId","orderId","parcelId") REFERENCES "PackedLoadMember"(id,"tenantId","companyId","loadId","orderId","parcelId"),
 FOREIGN KEY("sourceOpeningId","sourceRevisionId","tenantId","companyId") REFERENCES "PackedLoadOpening"(id,"revisionId","tenantId","companyId"),
 FOREIGN KEY("sourceObservationId","sourceOpeningId","tenantId","companyId","orderId","parcelId") REFERENCES "PackedLoadOpeningObservation"(id,"openingId","tenantId","companyId","orderId","parcelId"),
 FOREIGN KEY("operationId","tenantId","companyId") REFERENCES "HandlingOperation"(id,"tenantId","companyId") DEFERRABLE INITIALLY DEFERRED
);
ALTER TABLE "LinehaulPackedLoadSelection" ADD COLUMN "movementId" uuid, ADD COLUMN "movementVersion" integer,
 ADD CONSTRAINT "PackedSelection_movement_version" CHECK(("movementId" IS NULL)=("movementVersion" IS NULL)),
 ADD CONSTRAINT "PackedSelection_movement" FOREIGN KEY("movementId","loadId","revisionId","tenantId","companyId") REFERENCES "PackedLoadMovement"(id,"loadId","revisionId","tenantId","companyId");
ALTER TABLE "HandlingPreparationScan" ADD COLUMN "movementId" uuid,
 ADD CONSTRAINT "PreparationScan_movement" FOREIGN KEY("movementId","tenantId","companyId") REFERENCES "PackedLoadMovement"(id,"tenantId","companyId");
ALTER TABLE "HandlingPreparation" ADD COLUMN "movementAware" boolean NOT NULL DEFAULT false;
ALTER TABLE "BulkPlanningSelectionParcel" ADD COLUMN "movementId" uuid,ADD COLUMN "movementVersion" integer,
 ADD CONSTRAINT "BulkParcel_movement_version" CHECK(("movementId" IS NULL)=("movementVersion" IS NULL)),
 ADD CONSTRAINT "BulkParcel_movement" FOREIGN KEY("movementId","tenantId","companyId") REFERENCES "PackedLoadMovement"(id,"tenantId","companyId");
CREATE FUNCTION cp_onward_movement_guard() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN
 IF TG_OP='DELETE' OR (to_jsonb(NEW)-ARRAY['status','version','tripId']) IS DISTINCT FROM (to_jsonb(OLD)-ARRAY['status','version','tripId']) OR NEW.version<>OLD.version+1
 OR (OLD."tripId" IS NOT NULL AND NEW."tripId" IS DISTINCT FROM OLD."tripId")
 OR NOT((OLD.status='prepared' AND NEW.status IN ('draft','cancelled')) OR (OLD.status='draft' AND NEW.status IN ('published','cancelled')) OR (OLD.status='published' AND NEW.status IN ('received','cancelled'))) THEN
 RAISE EXCEPTION 'Invalid onward movement transition' USING ERRCODE='23514'; END IF;RETURN NEW;END $$;
CREATE TRIGGER "PackedLoadMovement_guard" BEFORE UPDATE OR DELETE ON "PackedLoadMovement" FOR EACH ROW EXECUTE FUNCTION cp_onward_movement_guard();
CREATE FUNCTION cp_onward_opening_guard() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN
 IF TG_OP='DELETE' OR (to_jsonb(NEW)-ARRAY['status','version']) IS DISTINCT FROM (to_jsonb(OLD)-ARRAY['status','version']) OR NEW.version<>OLD.version+1 OR OLD.status<>'open' THEN
 RAISE EXCEPTION 'Invalid opening transition' USING ERRCODE='23514'; END IF;RETURN NEW;END $$;
CREATE TRIGGER "PackedLoadOpening_guard" BEFORE UPDATE OR DELETE ON "PackedLoadOpening" FOR EACH ROW EXECUTE FUNCTION cp_onward_opening_guard();
DO $$ DECLARE t text;BEGIN FOREACH t IN ARRAY ARRAY['PackedLoadMovementReview','PackedLoadOpeningObservation','PackedLoadParcelLineage'] LOOP
 EXECUTE format('CREATE TRIGGER %I BEFORE UPDATE OR DELETE ON %I FOR EACH ROW EXECUTE FUNCTION cp_linehaul_append_only()',t||'_history',t);
 EXECUTE format('CREATE TRIGGER %I BEFORE TRUNCATE ON %I FOR EACH STATEMENT EXECUTE FUNCTION cp_linehaul_append_only()',t||'_truncate',t);
END LOOP;END $$;

-- Exact cross-record basis, in addition to tenant/company references.
ALTER TABLE "PackedLoadMovementReview" ADD CONSTRAINT "MovementReview_exact_identity" UNIQUE(id,"loadId","revisionId","tenantId","companyId","warehouseId","nextUnloadWarehouseId");
ALTER TABLE "PackedLoadMovement" ADD CONSTRAINT "Movement_exact_review" FOREIGN KEY("reviewId","loadId","revisionId","tenantId","companyId","originWarehouseId","nextUnloadWarehouseId") REFERENCES "PackedLoadMovementReview"(id,"loadId","revisionId","tenantId","companyId","warehouseId","nextUnloadWarehouseId"),
 ADD CONSTRAINT "Movement_exact_revision_identity" UNIQUE(id,"revisionId","tenantId","companyId");
ALTER TABLE "HandlingPreparationScan" ADD CONSTRAINT "PreparationScan_exact_movement_revision" FOREIGN KEY("movementId","loadRevisionId","tenantId","companyId") REFERENCES "PackedLoadMovement"(id,"revisionId","tenantId","companyId"),
 ADD CONSTRAINT "PreparationScan_movement_requires_manifest" CHECK("movementId" IS NULL OR "loadRevisionId" IS NOT NULL);
ALTER TABLE "BulkPlanningSelectionParcel" ADD CONSTRAINT "BulkParcel_exact_movement_revision" FOREIGN KEY("movementId","packedRevisionId","tenantId","companyId") REFERENCES "PackedLoadMovement"(id,"revisionId","tenantId","companyId"),
 ADD CONSTRAINT "BulkParcel_movement_requires_manifest" CHECK("movementId" IS NULL OR "packedRevisionId" IS NOT NULL);
CREATE TRIGGER "PackedLoadMovement_truncate" BEFORE TRUNCATE ON "PackedLoadMovement" FOR EACH STATEMENT EXECUTE FUNCTION cp_linehaul_append_only();
CREATE TRIGGER "PackedLoadOpening_truncate" BEFORE TRUNCATE ON "PackedLoadOpening" FOR EACH STATEMENT EXECUTE FUNCTION cp_linehaul_append_only();

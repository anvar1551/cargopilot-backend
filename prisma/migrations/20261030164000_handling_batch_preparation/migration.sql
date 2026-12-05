CREATE TABLE "HandlingPreparation" (
 id uuid PRIMARY KEY, "tenantId" uuid NOT NULL, "companyId" uuid NOT NULL,
 "actorMembershipId" uuid NOT NULL, "tripId" uuid NOT NULL, "stopId" uuid NOT NULL,
 kind text NOT NULL CHECK(kind IN ('offer-load','accept-load','offer-unload','receive')),
 version integer NOT NULL DEFAULT 0 CHECK(version>=0), status text NOT NULL DEFAULT 'open' CHECK(status IN ('open','reviewed','completed','cancelled')),
 "createdAt" timestamptz NOT NULL DEFAULT clock_timestamp(),
 UNIQUE(id,"tenantId","companyId"),
 FOREIGN KEY("actorMembershipId","tenantId","companyId") REFERENCES "CompanyMembership"(id,"tenantId","companyId"),
 FOREIGN KEY("stopId","tripId","tenantId","companyId") REFERENCES "LinehaulTripStop"(id,"tripId","tenantId","companyId")
);
CREATE TABLE "HandlingPreparationScan" (
 id uuid PRIMARY KEY, "tenantId" uuid NOT NULL, "companyId" uuid NOT NULL,
 "preparationId" uuid NOT NULL, "loadRevisionId" uuid, "looseParcelId" uuid, "looseOrderId" uuid,
 "addedOperationId" uuid NOT NULL, "removedOperationId" uuid, "removedAt" timestamptz,
 "creationTransaction" xid8 NOT NULL DEFAULT pg_current_xact_id(),
 "createdAt" timestamptz NOT NULL DEFAULT clock_timestamp(),
 CHECK(("loadRevisionId" IS NOT NULL AND "looseParcelId" IS NULL AND "looseOrderId" IS NULL) OR ("loadRevisionId" IS NULL AND "looseParcelId" IS NOT NULL AND "looseOrderId" IS NOT NULL)),
 CHECK(("removedAt" IS NULL)=("removedOperationId" IS NULL)),
 UNIQUE(id,"preparationId","tenantId","companyId"),
 FOREIGN KEY("preparationId","tenantId","companyId") REFERENCES "HandlingPreparation"(id,"tenantId","companyId"),
 FOREIGN KEY("loadRevisionId","tenantId","companyId") REFERENCES "PackedLoadRevision"(id,"tenantId","companyId"),
 FOREIGN KEY("looseParcelId","looseOrderId") REFERENCES "Parcel"(id,"orderId"),
 FOREIGN KEY("tenantId","looseOrderId","companyId") REFERENCES "Order"("tenantId",id,"ownerOrgId"),
 FOREIGN KEY("addedOperationId","tenantId","companyId") REFERENCES "HandlingOperation"(id,"tenantId","companyId") DEFERRABLE INITIALLY DEFERRED,
 FOREIGN KEY("removedOperationId","tenantId","companyId") REFERENCES "HandlingOperation"(id,"tenantId","companyId") DEFERRABLE INITIALLY DEFERRED
);
CREATE TABLE "HandlingPreparationParcel" (
 "preparationId" uuid NOT NULL, "scanId" uuid NOT NULL, "tenantId" uuid NOT NULL,
 "companyId" uuid NOT NULL, "orderId" uuid NOT NULL, "parcelId" uuid NOT NULL,
 "addedOperationId" uuid NOT NULL, "removedOperationId" uuid, "removedAt" timestamptz,
 PRIMARY KEY("scanId","parcelId"),
 CHECK(("removedAt" IS NULL)=("removedOperationId" IS NULL)),
 FOREIGN KEY("scanId","preparationId","tenantId","companyId") REFERENCES "HandlingPreparationScan"(id,"preparationId","tenantId","companyId"),
 FOREIGN KEY("parcelId","orderId") REFERENCES "Parcel"(id,"orderId"),
 FOREIGN KEY("tenantId","orderId","companyId") REFERENCES "Order"("tenantId",id,"ownerOrgId"),
 FOREIGN KEY("addedOperationId","tenantId","companyId") REFERENCES "HandlingOperation"(id,"tenantId","companyId") DEFERRABLE INITIALLY DEFERRED,
 FOREIGN KEY("removedOperationId","tenantId","companyId") REFERENCES "HandlingOperation"(id,"tenantId","companyId") DEFERRABLE INITIALLY DEFERRED
);
CREATE UNIQUE INDEX "HandlingPreparationParcel_once" ON "HandlingPreparationParcel"("preparationId","parcelId") WHERE "removedAt" IS NULL;
CREATE TABLE "HandlingBatchReview" (
 id uuid PRIMARY KEY, "tenantId" uuid NOT NULL, "companyId" uuid NOT NULL,
 "preparationId" uuid NOT NULL, "preparationVersion" integer NOT NULL,
 "actorMembershipId" uuid NOT NULL, "basisHash" char(64) NOT NULL,
 basis jsonb NOT NULL, "operationId" uuid NOT NULL,
 "createdAt" timestamptz NOT NULL DEFAULT clock_timestamp(),
 UNIQUE(id,"tenantId","companyId"),
 FOREIGN KEY("preparationId","tenantId","companyId") REFERENCES "HandlingPreparation"(id,"tenantId","companyId"),
 FOREIGN KEY("actorMembershipId","tenantId","companyId") REFERENCES "CompanyMembership"(id,"tenantId","companyId"),
 FOREIGN KEY("operationId","tenantId","companyId") REFERENCES "HandlingOperation"(id,"tenantId","companyId") DEFERRABLE INITIALLY DEFERRED
);
CREATE TABLE "HandlingSealObservation" (
 id uuid PRIMARY KEY, "tenantId" uuid NOT NULL, "companyId" uuid NOT NULL,
 "preparationId" uuid NOT NULL, "scanId" uuid NOT NULL, "preparationVersion" integer NOT NULL,
 "observedSeal" text CHECK(length("observedSeal")<=100),
 condition text NOT NULL CHECK(condition IN ('intact','broken','mismatched','unsealed')),
 "actorMembershipId" uuid NOT NULL, "operationId" uuid NOT NULL,
 "createdAt" timestamptz NOT NULL DEFAULT clock_timestamp(),
 UNIQUE("preparationId","preparationVersion","scanId"),
 FOREIGN KEY("scanId","preparationId","tenantId","companyId") REFERENCES "HandlingPreparationScan"(id,"preparationId","tenantId","companyId"),
 FOREIGN KEY("actorMembershipId","tenantId","companyId") REFERENCES "CompanyMembership"(id,"tenantId","companyId"),
 FOREIGN KEY("operationId","tenantId","companyId") REFERENCES "HandlingOperation"(id,"tenantId","companyId") DEFERRABLE INITIALLY DEFERRED
);
CREATE TABLE "HandlingExecutionUnit" (
 id uuid PRIMARY KEY, "tenantId" uuid NOT NULL, "companyId" uuid NOT NULL,
 "reviewId" uuid NOT NULL, ordinal integer NOT NULL CHECK(ordinal>=0),
 "actorMembershipId" uuid NOT NULL, "confirmationOperationId" uuid NOT NULL,
 "intentHash" char(64) NOT NULL, intent jsonb NOT NULL, result jsonb NOT NULL,
 "createdAt" timestamptz NOT NULL DEFAULT clock_timestamp(),
 UNIQUE(id,"tenantId","companyId"), UNIQUE("reviewId",ordinal),
 FOREIGN KEY("reviewId","tenantId","companyId") REFERENCES "HandlingBatchReview"(id,"tenantId","companyId"),
 FOREIGN KEY("actorMembershipId","tenantId","companyId") REFERENCES "CompanyMembership"(id,"tenantId","companyId")
);
CREATE TABLE "HandlingReceiptEvidence" (
 id uuid PRIMARY KEY, "tenantId" uuid NOT NULL, "companyId" uuid NOT NULL,
 "unitId" uuid NOT NULL, "orderId" uuid NOT NULL, "warehouseId" uuid NOT NULL,
 "actorMembershipId" uuid NOT NULL, "sessionVersion" integer NOT NULL,
 "parcelModes" jsonb NOT NULL, declaration text NOT NULL,
 "consumedBy" uuid UNIQUE,
 "createdAt" timestamptz NOT NULL DEFAULT clock_timestamp(),
 FOREIGN KEY("unitId","tenantId","companyId") REFERENCES "HandlingExecutionUnit"(id,"tenantId","companyId") DEFERRABLE INITIALLY DEFERRED,
 FOREIGN KEY("tenantId","orderId","companyId") REFERENCES "Order"("tenantId",id,"ownerOrgId"),
 FOREIGN KEY("actorMembershipId","tenantId","companyId") REFERENCES "CompanyMembership"(id,"tenantId","companyId"),
 FOREIGN KEY("tenantId","warehouseId") REFERENCES "Warehouse"("tenantId",id),
 FOREIGN KEY("consumedBy") REFERENCES "WarehouseOperation"("operationId") DEFERRABLE INITIALLY DEFERRED
);
CREATE INDEX "HandlingPreparation_actor" ON "HandlingPreparation"("tenantId","companyId","actorMembershipId",status,id);
CREATE INDEX "HandlingPreparationScan_units" ON "HandlingPreparationScan"("tenantId","companyId","preparationId",id) WHERE "removedAt" IS NULL;
CREATE TRIGGER "HandlingBatchReview_history" BEFORE UPDATE OR DELETE ON "HandlingBatchReview" FOR EACH ROW EXECUTE FUNCTION cp_linehaul_append_only();
CREATE TRIGGER "HandlingSealObservation_history" BEFORE UPDATE OR DELETE ON "HandlingSealObservation" FOR EACH ROW EXECUTE FUNCTION cp_linehaul_append_only();
CREATE TRIGGER "HandlingExecutionUnit_history" BEFORE UPDATE OR DELETE ON "HandlingExecutionUnit" FOR EACH ROW EXECUTE FUNCTION cp_linehaul_append_only();
CREATE FUNCTION cp_handling_preparation_guard() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN
 IF TG_OP='DELETE' OR (to_jsonb(NEW)-ARRAY['version','status']) IS DISTINCT FROM (to_jsonb(OLD)-ARRAY['version','status']) OR NEW.version<>OLD.version+1 OR OLD.status IN ('completed','cancelled') THEN RAISE EXCEPTION 'Preparation requires a valid versioned transition' USING ERRCODE='23514'; END IF;
 RETURN NEW;
END $$;
CREATE TRIGGER "HandlingPreparation_history" BEFORE UPDATE OR DELETE ON "HandlingPreparation" FOR EACH ROW EXECUTE FUNCTION cp_handling_preparation_guard();
CREATE FUNCTION cp_handling_preparation_member_guard() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN
 IF TG_OP='DELETE' OR (to_jsonb(NEW)-ARRAY['removedAt','removedOperationId']) IS DISTINCT FROM (to_jsonb(OLD)-ARRAY['removedAt','removedOperationId']) OR OLD."removedAt" IS NOT NULL OR NEW."removedAt" IS NULL THEN RAISE EXCEPTION 'Scan history permits only explicit removal' USING ERRCODE='23514'; END IF;
 RETURN NEW;
END $$;
CREATE TRIGGER "HandlingPreparationScan_history" BEFORE UPDATE OR DELETE ON "HandlingPreparationScan" FOR EACH ROW EXECUTE FUNCTION cp_handling_preparation_member_guard();
CREATE TRIGGER "HandlingPreparationParcel_history" BEFORE UPDATE OR DELETE ON "HandlingPreparationParcel" FOR EACH ROW EXECUTE FUNCTION cp_handling_preparation_member_guard();
CREATE TRIGGER "HandlingReceiptEvidence_history" BEFORE UPDATE OR DELETE ON "HandlingReceiptEvidence" FOR EACH ROW EXECUTE FUNCTION cp_warehouse_check_immutable();
CREATE FUNCTION cp_handling_unit_complete() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE c jsonb; stored jsonb; payload jsonb;
BEGIN
 IF jsonb_typeof(NEW.intent->'children') IS DISTINCT FROM 'array' OR jsonb_array_length(NEW.intent->'children') NOT BETWEEN 1 AND 100 THEN
  RAISE EXCEPTION 'Bounded canonical child operations required' USING ERRCODE='23514';
 END IF;
 IF EXISTS(SELECT 1 FROM jsonb_array_elements(NEW.intent->'children') x GROUP BY x->>'operationId' HAVING count(*)<>1) OR
    (SELECT count(*) FROM jsonb_array_elements(NEW.intent->'children') AS children(value) CROSS JOIN LATERAL jsonb_array_elements(children.value->'parcelIds') AS parcels(value)) NOT BETWEEN 1 AND 250 OR
    EXISTS(SELECT 1 FROM jsonb_array_elements(NEW.intent->'children') AS children(value) CROSS JOIN LATERAL jsonb_array_elements(children.value->'parcelIds') AS parcels(value) GROUP BY parcels.value HAVING count(*)<>1) THEN
  RAISE EXCEPTION 'Execution unit requires unique exact child operations and parcels' USING ERRCODE='23514';
 END IF;
 FOR c IN SELECT value FROM jsonb_array_elements(NEW.intent->'children') LOOP
  SELECT o.intent INTO stored FROM "WarehouseOperation" o WHERE o."operationId"=(c->>'operationId')::uuid AND o."tenantId"=NEW."tenantId" AND o."companyId"=NEW."companyId" AND o."actorMembershipId"=NEW."actorMembershipId" AND o."orderId"=(c->>'orderId')::uuid AND o.kind=c->>'kind';
  IF NOT FOUND THEN RAISE EXCEPTION 'Handling unit cannot commit without every canonical child receipt' USING ERRCODE='23514'; END IF;
  payload:=CASE WHEN c->>'kind'='receive' THEN stored ELSE stored->'v' END;
  IF jsonb_typeof(c->'parcelIds') IS DISTINCT FROM 'array' OR jsonb_typeof(payload->'parcelIds') IS DISTINCT FROM 'array' OR jsonb_array_length(c->'parcelIds') NOT BETWEEN 1 AND 100 OR
    EXISTS(SELECT value FROM jsonb_array_elements(c->'parcelIds') EXCEPT SELECT value FROM jsonb_array_elements(payload->'parcelIds')) OR
    EXISTS(SELECT value FROM jsonb_array_elements(payload->'parcelIds') EXCEPT SELECT value FROM jsonb_array_elements(c->'parcelIds')) OR
    payload->'expectedVersion' IS DISTINCT FROM c->'expectedVersion' THEN
   RAISE EXCEPTION 'Canonical child receipt does not match the exact reviewed parcels and version' USING ERRCODE='23514';
  END IF;
  IF c->>'kind'='receive' THEN
   IF NOT EXISTS(SELECT 1 FROM "HandlingReceiptEvidence" e WHERE e.id=(payload->>'handlingEvidenceId')::uuid AND e."unitId"=NEW.id AND e."tenantId"=NEW."tenantId" AND e."companyId"=NEW."companyId" AND e."consumedBy"=(c->>'operationId')::uuid) THEN
    RAISE EXCEPTION 'Canonical receipt must consume its exact handling evidence' USING ERRCODE='23514';
   END IF;
  ELSIF stored->>'tripId' IS DISTINCT FROM NEW.intent->>'tripId' OR stored->>'stopId' IS DISTINCT FROM NEW.intent->>'stopId' THEN
   RAISE EXCEPTION 'Canonical handover must match the exact reviewed trip and stop' USING ERRCODE='23514';
  END IF;
 END LOOP;
 RETURN NEW;
END $$;
CREATE CONSTRAINT TRIGGER "HandlingExecutionUnit_complete" AFTER INSERT ON "HandlingExecutionUnit" DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION cp_handling_unit_complete();
CREATE FUNCTION cp_handling_scan_complete() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE expected integer; actual integer;
BEGIN
 SELECT count(*) INTO actual FROM "HandlingPreparationParcel" WHERE "scanId"=NEW.id;
 IF NEW."loadRevisionId" IS NULL THEN
  IF actual<>1 OR NOT EXISTS(SELECT 1 FROM "HandlingPreparationParcel" WHERE "scanId"=NEW.id AND "parcelId"=NEW."looseParcelId" AND "orderId"=NEW."looseOrderId") THEN RAISE EXCEPTION 'Exact loose scan membership required' USING ERRCODE='23514'; END IF;
 ELSE
  SELECT "parcelCount" INTO expected FROM "PackedLoadRevision" WHERE id=NEW."loadRevisionId";
  IF actual IS DISTINCT FROM expected OR EXISTS(SELECT p."parcelId",p."orderId" FROM "HandlingPreparationParcel" p WHERE p."scanId"=NEW.id EXCEPT SELECT r."parcelId",r."orderId" FROM "PackedLoadRevisionParcel" r WHERE r."revisionId"=NEW."loadRevisionId") THEN RAISE EXCEPTION 'Exact whole container scan membership required' USING ERRCODE='23514'; END IF;
 END IF;
 IF EXISTS(SELECT 1 FROM "HandlingPreparationParcel" WHERE "scanId"=NEW.id AND ("removedAt" IS NULL)<>(NEW."removedAt" IS NULL)) THEN RAISE EXCEPTION 'Scan units must be removed as an exact whole' USING ERRCODE='23514'; END IF;
 RETURN NEW;
END $$;
CREATE CONSTRAINT TRIGGER "HandlingPreparationScan_complete" AFTER INSERT OR UPDATE ON "HandlingPreparationScan" DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION cp_handling_scan_complete();
CREATE FUNCTION cp_handling_scan_member_insert() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN
 IF NOT EXISTS(SELECT 1 FROM "HandlingPreparationScan" WHERE id=NEW."scanId" AND "creationTransaction"=pg_current_xact_id() AND "removedAt" IS NULL) THEN RAISE EXCEPTION 'Frozen scan unit membership cannot be expanded' USING ERRCODE='23514'; END IF;
 RETURN NEW;
END $$;
CREATE TRIGGER "HandlingPreparationParcel_insert" BEFORE INSERT ON "HandlingPreparationParcel" FOR EACH ROW EXECUTE FUNCTION cp_handling_scan_member_insert();

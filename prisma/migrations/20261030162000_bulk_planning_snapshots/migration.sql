CREATE TABLE "BulkPlanningSelection" (
 id uuid PRIMARY KEY, "tenantId" uuid NOT NULL, "companyId" uuid NOT NULL,
 "actorMembershipId" uuid NOT NULL, "originWarehouseId" uuid NOT NULL,
 "previousId" uuid, filters jsonb NOT NULL, "basisHash" char(64) NOT NULL,
 "parcelCount" integer NOT NULL CHECK("parcelCount" BETWEEN 0 AND 10000),
 "creationTransaction" xid8 NOT NULL DEFAULT pg_current_xact_id(),
 "createdAt" timestamptz NOT NULL DEFAULT clock_timestamp(),
 UNIQUE(id,"tenantId","companyId"),
 FOREIGN KEY("actorMembershipId","tenantId","companyId") REFERENCES "CompanyMembership"(id,"tenantId","companyId"),
 FOREIGN KEY("tenantId","originWarehouseId") REFERENCES "Warehouse"("tenantId",id),
 FOREIGN KEY("previousId","tenantId","companyId") REFERENCES "BulkPlanningSelection"(id,"tenantId","companyId")
);
CREATE TABLE "BulkPlanningSelectionRoute" (
 "selectionId" uuid NOT NULL, "tenantId" uuid NOT NULL, "companyId" uuid NOT NULL,
 "orderId" uuid NOT NULL, "routeBasis" jsonb NOT NULL, "pathWarehouseIds" uuid[] NOT NULL CHECK(cardinality("pathWarehouseIds") BETWEEN 2 AND 20),
 PRIMARY KEY("selectionId","orderId"), UNIQUE("selectionId","orderId","tenantId","companyId"),
 FOREIGN KEY("selectionId","tenantId","companyId") REFERENCES "BulkPlanningSelection"(id,"tenantId","companyId"),
 FOREIGN KEY("tenantId","orderId","companyId") REFERENCES "Order"("tenantId",id,"ownerOrgId")
);
CREATE TABLE "BulkPlanningSelectionParcel" (
 "selectionId" uuid NOT NULL, "tenantId" uuid NOT NULL, "companyId" uuid NOT NULL,
 "orderId" uuid NOT NULL, "parcelId" uuid NOT NULL, "nextUnloadWarehouseId" uuid NOT NULL,
 "finalWarehouseId" uuid NOT NULL, included boolean NOT NULL,
 "packedRevisionId" uuid,
 PRIMARY KEY("selectionId","parcelId"),
 FOREIGN KEY("selectionId","tenantId","companyId") REFERENCES "BulkPlanningSelection"(id,"tenantId","companyId"),
 FOREIGN KEY("selectionId","orderId","tenantId","companyId") REFERENCES "BulkPlanningSelectionRoute"("selectionId","orderId","tenantId","companyId"),
 FOREIGN KEY("tenantId","orderId","companyId") REFERENCES "Order"("tenantId",id,"ownerOrgId"),
 FOREIGN KEY("parcelId","orderId") REFERENCES "Parcel"(id,"orderId"),
 FOREIGN KEY("tenantId","nextUnloadWarehouseId") REFERENCES "Warehouse"("tenantId",id),
 FOREIGN KEY("tenantId","finalWarehouseId") REFERENCES "Warehouse"("tenantId",id),
 FOREIGN KEY("packedRevisionId","tenantId","companyId") REFERENCES "PackedLoadRevision"(id,"tenantId","companyId")
);
CREATE INDEX "BulkSelection_actor" ON "BulkPlanningSelection"("tenantId","companyId","actorMembershipId",id);
CREATE INDEX "BulkSelection_contents" ON "BulkPlanningSelectionParcel"("tenantId","companyId","selectionId",included,"nextUnloadWarehouseId","parcelId");
CREATE TRIGGER "BulkPlanningSelection_history" BEFORE UPDATE OR DELETE ON "BulkPlanningSelection" FOR EACH ROW EXECUTE FUNCTION cp_linehaul_append_only();
CREATE TRIGGER "BulkPlanningSelectionParcel_history" BEFORE UPDATE OR DELETE ON "BulkPlanningSelectionParcel" FOR EACH ROW EXECUTE FUNCTION cp_linehaul_append_only();
CREATE TRIGGER "BulkPlanningSelectionRoute_history" BEFORE UPDATE OR DELETE ON "BulkPlanningSelectionRoute" FOR EACH ROW EXECUTE FUNCTION cp_linehaul_append_only();
CREATE FUNCTION cp_bulk_selection_complete() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE snapshot "BulkPlanningSelection"; actual integer;
BEGIN
 IF TG_TABLE_NAME='BulkPlanningSelection' THEN snapshot:=NEW;
 ELSE SELECT * INTO snapshot FROM "BulkPlanningSelection" WHERE id=NEW."selectionId"; END IF;
 SELECT count(*) INTO actual FROM "BulkPlanningSelectionParcel" WHERE "selectionId"=snapshot.id;
 IF actual<>snapshot."parcelCount" THEN RAISE EXCEPTION 'Frozen bulk selection membership is incomplete' USING ERRCODE='23514'; END IF;
 RETURN NEW;
END $$;
CREATE CONSTRAINT TRIGGER "BulkSelection_complete" AFTER INSERT ON "BulkPlanningSelection" DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION cp_bulk_selection_complete();
CREATE FUNCTION cp_bulk_selection_insert() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN
 IF NOT EXISTS(SELECT 1 FROM "BulkPlanningSelection" WHERE id=NEW."selectionId" AND "creationTransaction"=pg_current_xact_id()) THEN
  RAISE EXCEPTION 'Frozen selection cannot gain members after creation' USING ERRCODE='23514';
 END IF;
 RETURN NEW;
END $$;
CREATE TRIGGER "BulkSelectionParcel_insert" BEFORE INSERT ON "BulkPlanningSelectionParcel" FOR EACH ROW EXECUTE FUNCTION cp_bulk_selection_insert();
CREATE TRIGGER "BulkSelectionRoute_insert" BEFORE INSERT ON "BulkPlanningSelectionRoute" FOR EACH ROW EXECUTE FUNCTION cp_bulk_selection_insert();

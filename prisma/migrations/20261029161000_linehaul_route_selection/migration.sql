BEGIN;
SET LOCAL lock_timeout='3s'; SET LOCAL statement_timeout='30s';
ALTER TABLE "OrderDeliveryCoverageDecision" ADD CONSTRAINT "CoverageDecision_selection_identity" UNIQUE(id,"tenantId","companyId","orderId");
ALTER TABLE "LinehaulManifestParcel" ADD CONSTRAINT "Manifest_selection_identity" UNIQUE(id,"tripId","tenantId","companyId","orderId","parcelId");
CREATE TABLE "LinehaulRouteSelection" (
 id uuid PRIMARY KEY,"tenantId" uuid NOT NULL,"companyId" uuid NOT NULL,"tripId" uuid NOT NULL,"tripVersion" integer NOT NULL CHECK("tripVersion">=0),"orderId" uuid NOT NULL,"coverageDecisionId" uuid NOT NULL,
 "originWarehouseId" uuid NOT NULL,"finalWarehouseId" uuid NOT NULL,"nextUnloadWarehouseId" uuid NOT NULL,"policyVersion" integer NOT NULL CHECK("policyVersion"=1),"networkBasisHash" text NOT NULL CHECK("networkBasisHash"~'^[a-f0-9]{64}$'),"basisHash" text NOT NULL CHECK("basisHash"~'^[a-f0-9]{64}$'),basis jsonb NOT NULL,"operationId" uuid NOT NULL,"createdAt" timestamptz NOT NULL DEFAULT clock_timestamp(),
 UNIQUE(id,"tenantId","companyId"),UNIQUE(id,"tripId","tenantId","companyId","orderId"),
 FOREIGN KEY("tripId","tenantId","companyId") REFERENCES "LinehaulTrip"(id,"tenantId","companyId"),FOREIGN KEY("tenantId","orderId","companyId") REFERENCES "Order"("tenantId",id,"ownerOrgId"),
 FOREIGN KEY("coverageDecisionId","tenantId","companyId","orderId") REFERENCES "OrderDeliveryCoverageDecision"(id,"tenantId","companyId","orderId"),
 FOREIGN KEY("tenantId","originWarehouseId") REFERENCES "Warehouse"("tenantId",id),FOREIGN KEY("tenantId","finalWarehouseId") REFERENCES "Warehouse"("tenantId",id),FOREIGN KEY("tenantId","nextUnloadWarehouseId") REFERENCES "Warehouse"("tenantId",id),
 FOREIGN KEY("operationId","tenantId","companyId") REFERENCES "LinehaulTripOperation"(id,"tenantId","companyId") DEFERRABLE INITIALLY DEFERRED);
CREATE INDEX "LinehaulRouteSelection_context" ON "LinehaulRouteSelection"("tenantId","companyId","tripId","tripVersion");
CREATE TABLE "LinehaulRouteSelectionEdge" (
 "selectionId" uuid NOT NULL,"tenantId" uuid NOT NULL,"companyId" uuid NOT NULL,sequence integer NOT NULL CHECK(sequence BETWEEN 1 AND 19),"revisionId" uuid NOT NULL,
 PRIMARY KEY("selectionId",sequence),UNIQUE("selectionId","revisionId"),FOREIGN KEY("selectionId","tenantId","companyId") REFERENCES "LinehaulRouteSelection"(id,"tenantId","companyId"),FOREIGN KEY("tenantId","companyId","revisionId") REFERENCES "WarehouseConnectionRevision"("tenantId","companyId",id));
CREATE INDEX "LinehaulRouteSelectionEdge_revision" ON "LinehaulRouteSelectionEdge"("tenantId","companyId","revisionId");
CREATE TABLE "LinehaulRouteSelectionParcel" (
 "selectionId" uuid NOT NULL,"tripId" uuid NOT NULL,"tenantId" uuid NOT NULL,"companyId" uuid NOT NULL,"orderId" uuid NOT NULL,"parcelId" uuid NOT NULL,"manifestParcelId" uuid NOT NULL,
 PRIMARY KEY("selectionId","parcelId"),UNIQUE("manifestParcelId"),
 FOREIGN KEY("selectionId","tripId","tenantId","companyId","orderId") REFERENCES "LinehaulRouteSelection"(id,"tripId","tenantId","companyId","orderId"),FOREIGN KEY("manifestParcelId","tripId","tenantId","companyId","orderId","parcelId") REFERENCES "LinehaulManifestParcel"(id,"tripId","tenantId","companyId","orderId","parcelId"));
DO $$ DECLARE t text; BEGIN FOREACH t IN ARRAY ARRAY['LinehaulRouteSelection','LinehaulRouteSelectionEdge','LinehaulRouteSelectionParcel'] LOOP
 EXECUTE format('CREATE TRIGGER route_selection_history BEFORE UPDATE OR DELETE ON %I FOR EACH ROW EXECUTE FUNCTION cp_connection_append_only()',t);
 EXECUTE format('CREATE TRIGGER route_selection_no_truncate BEFORE TRUNCATE ON %I FOR EACH STATEMENT EXECUTE FUNCTION cp_connection_append_only()',t);
 END LOOP; END $$;
CREATE FUNCTION cp_route_selection_draft() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
 IF NOT EXISTS(SELECT 1 FROM "LinehaulTrip" WHERE id=NEW."tripId" AND "tenantId"=NEW."tenantId" AND "companyId"=NEW."companyId" AND status='draft' AND version=NEW."tripVersion") THEN RAISE EXCEPTION 'Route selections belong to the exact current draft'; END IF;
 RETURN NEW;
END $$;
CREATE TRIGGER route_selection_draft BEFORE INSERT ON "LinehaulRouteSelection" FOR EACH ROW EXECUTE FUNCTION cp_route_selection_draft();
CREATE FUNCTION cp_route_selection_commit() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE first_edge "WarehouseConnectionRevision"; last_edge "WarehouseConnectionRevision";
BEGIN
 SELECT r.* INTO first_edge FROM "LinehaulRouteSelectionEdge" e JOIN "WarehouseConnectionRevision" r ON r.id=e."revisionId" WHERE e."selectionId"=NEW.id ORDER BY e.sequence LIMIT 1;
 SELECT r.* INTO last_edge FROM "LinehaulRouteSelectionEdge" e JOIN "WarehouseConnectionRevision" r ON r.id=e."revisionId" WHERE e."selectionId"=NEW.id ORDER BY e.sequence DESC LIMIT 1;
 IF first_edge.id IS NULL OR first_edge."fromWarehouseId"<>NEW."originWarehouseId" OR last_edge."toWarehouseId"<>NEW."finalWarehouseId" OR NOT EXISTS(SELECT 1 FROM "LinehaulRouteSelectionParcel" WHERE "selectionId"=NEW.id)
 OR NOT EXISTS(SELECT 1 FROM "LinehaulRouteSelectionEdge" e JOIN "WarehouseConnectionRevision" r ON r.id=e."revisionId" WHERE e."selectionId"=NEW.id AND r."toWarehouseId"=NEW."nextUnloadWarehouseId")
 OR EXISTS(SELECT 1 FROM "LinehaulRouteSelectionEdge" e JOIN "WarehouseConnectionRevision" r ON r.id=e."revisionId" LEFT JOIN "LinehaulRouteSelectionEdge" p ON p."selectionId"=e."selectionId" AND p.sequence=e.sequence-1 LEFT JOIN "WarehouseConnectionRevision" pr ON pr.id=p."revisionId" WHERE e."selectionId"=NEW.id AND (r.action<>'publish' OR (e.sequence>1 AND (p.sequence IS NULL OR pr."toWarehouseId"<>r."fromWarehouseId"))))
 OR EXISTS(SELECT 1 FROM "LinehaulRouteSelectionParcel" p JOIN "LinehaulManifestParcel" m ON m.id=p."manifestParcelId" JOIN "LinehaulTripStop" l ON l.id=m."loadStopId" JOIN "LinehaulTripStop" u ON u.id=m."unloadStopId" WHERE p."selectionId"=NEW.id AND (m."removedAt" IS NOT NULL OR l."warehouseId"<>NEW."originWarehouseId" OR u."warehouseId"<>NEW."nextUnloadWarehouseId"))
 THEN RAISE EXCEPTION 'Complete connected path and exact matching manifest membership required'; END IF;
 RETURN NEW;
END $$;
CREATE CONSTRAINT TRIGGER route_selection_commit AFTER INSERT ON "LinehaulRouteSelection" DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION cp_route_selection_commit();
COMMIT;

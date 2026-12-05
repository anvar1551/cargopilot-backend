-- Forward hardening after initial disposable schema validation. Earlier applied
-- disposable migration bytes remain unchanged; no history is rewritten.
BEGIN;
SET LOCAL lock_timeout='3s'; SET LOCAL statement_timeout='30s';
ALTER TABLE "CompanyInvitation" DROP CONSTRAINT "CompanyInvitation_profileRevision_check";
ALTER TABLE "CompanyInvitation" ADD CONSTRAINT "CompanyInvitation_profileRevision_check" CHECK("profileRevision" IN('operational-clerk.v1','operational-dispatcher.v1','operational-warehouse.v1','warehouse-receipt-reporter.v1','warehouse-case-owner.v1','warehouse-damage-reviewer.v1','linehaul-member.v1','linehaul-warehouse-member.v1','delivery-zone-editor.v1','delivery-zone-viewer.v1','delivery-zone-publisher.v1','warehouse-connection-viewer.v1','warehouse-connection-editor.v1','warehouse-connection-publisher.v1'));
ALTER TABLE "CompanyOperationalGrant" DROP CONSTRAINT "CompanyOperationalGrant_profileRevision_check";
ALTER TABLE "CompanyOperationalGrant" ADD CONSTRAINT "CompanyOperationalGrant_profileRevision_check" CHECK("profileRevision" IN('operational-clerk.v1','operational-dispatcher.v1','operational-warehouse.v1','warehouse-receipt-reporter.v1','warehouse-case-owner.v1','warehouse-damage-reviewer.v1','linehaul-member.v1','linehaul-warehouse-member.v1','delivery-zone-editor.v1','delivery-zone-viewer.v1','delivery-zone-publisher.v1','warehouse-connection-viewer.v1','warehouse-connection-editor.v1','warehouse-connection-publisher.v1'));
ALTER TABLE "CompanyInvitation" ADD CONSTRAINT "CompanyInvitation_connection_scope" CHECK("profileRevision" NOT LIKE 'warehouse-connection-%' OR cardinality("warehouseIds") BETWEEN 1 AND 20);
ALTER TABLE "CompanyOperationalGrant" ADD CONSTRAINT "CompanyOperationalGrant_connection_scope" CHECK("profileRevision" NOT LIKE 'warehouse-connection-%' OR cardinality("warehouseIds") BETWEEN 1 AND 20);
ALTER TABLE "WarehouseConnectionDelegationCeiling" ADD CONSTRAINT "ConnectionCeiling_authority_context" FOREIGN KEY("membershipId","tenantId","companyId") REFERENCES "CompanyDelegationAuthority"("membershipId","tenantId","companyId");
ALTER TABLE "WarehouseConnectionDelegationCeiling" ADD CONSTRAINT "ConnectionCeiling_receipt_context" FOREIGN KEY("acceptedOperationId","membershipId","tenantId","companyId") REFERENCES "CompanyDelegationAction"("operationId","targetMembershipId","tenantId","companyId");
CREATE FUNCTION cp_connection_ceiling_receipt() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
 IF NOT EXISTS(SELECT 1 FROM "CompanyDelegationAction" a WHERE a."operationId"=NEW."acceptedOperationId" AND a."targetMembershipId"=NEW."membershipId" AND a."tenantId"=NEW."tenantId" AND a."companyId"=NEW."companyId" AND a."operatorId"='cargopilot-bootstrap-owner' AND a.action=CASE WHEN NEW.enabled THEN 'operator-authorize' ELSE 'operator-revoke' END AND a.result->>'contract'='warehouse-connection-delegation.v1' AND (a.result->>'baseAuthorizationVersion')::integer=NEW."baseAuthorizationVersion" AND a.result->'profileRevisions'=to_jsonb(NEW."profileRevisions") AND a.result->'warehouseIds'=to_jsonb(NEW."warehouseIds")) THEN RAISE EXCEPTION 'Exact accepted connection delegation receipt required'; END IF;
 RETURN NEW;
END $$;
CREATE TRIGGER connection_ceiling_receipt BEFORE INSERT OR UPDATE ON "WarehouseConnectionDelegationCeiling" FOR EACH ROW EXECUTE FUNCTION cp_connection_ceiling_receipt();
CREATE TRIGGER connection_ceiling_no_delete BEFORE DELETE ON "WarehouseConnectionDelegationCeiling" FOR EACH ROW EXECUTE FUNCTION cp_connection_append_only();
CREATE OR REPLACE FUNCTION cp_connection_effective_guard() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE r "WarehouseConnectionRevision"; g integer;
BEGIN
 SELECT generation INTO g FROM "WarehouseConnectionCatalog" WHERE "tenantId"=NEW."tenantId" AND "companyId"=NEW."companyId" FOR UPDATE;
 IF NEW."activeRevisionId" IS NULL THEN RAISE EXCEPTION 'Published connection history cannot be cleared'; END IF;
 SELECT * INTO r FROM "WarehouseConnectionRevision" WHERE id=NEW."activeRevisionId" AND "connectionId"=NEW.id AND "tenantId"=NEW."tenantId" AND "companyId"=NEW."companyId";
 IF r.id IS NULL OR r.generation<>g+1 OR NOT EXISTS(SELECT 1 FROM "WarehouseConnectionReview" v WHERE v.id=r."reviewId" AND v."baseRevisionId" IS NOT DISTINCT FROM OLD."activeRevisionId") THEN RAISE EXCEPTION 'Only the next reviewed connection can become effective'; END IF;
 IF r.action='publish' AND EXISTS(SELECT 1 FROM "WarehouseConnection" c JOIN "WarehouseConnectionRevision" x ON x.id=c."activeRevisionId" AND x."tenantId"=c."tenantId" AND x."companyId"=c."companyId" AND x."connectionId"=c.id WHERE c."tenantId"=NEW."tenantId" AND c."companyId"=NEW."companyId" AND c.id<>NEW.id AND x.action='publish' AND x."fromWarehouseId"=r."fromWarehouseId" AND x."toWarehouseId"=r."toWarehouseId" AND x."transportMode"=r."transportMode" AND x."serviceTypes"&&r."serviceTypes") THEN RAISE EXCEPTION 'Conflicting effective directed connection' USING ERRCODE='23514'; END IF;
 RETURN NEW;
END $$;
CREATE FUNCTION cp_connection_catalog_commit() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
 IF NOT EXISTS(SELECT 1 FROM "WarehouseConnection" c JOIN "WarehouseConnectionRevision" r ON r.id=c."activeRevisionId" AND r."tenantId"=c."tenantId" AND r."companyId"=c."companyId" AND r."connectionId"=c.id WHERE c."tenantId"=NEW."tenantId" AND c."companyId"=NEW."companyId" AND r.generation=NEW.generation) THEN RAISE EXCEPTION 'Network generation requires a reviewed effective revision'; END IF;
 RETURN NEW;
END $$;
CREATE TRIGGER connection_catalog_commit BEFORE UPDATE ON "WarehouseConnectionCatalog" FOR EACH ROW EXECUTE FUNCTION cp_connection_catalog_commit();
CREATE FUNCTION cp_route_selection_child() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE s "LinehaulRouteSelection";
BEGIN
 SELECT x.* INTO s FROM "LinehaulRouteSelection" x JOIN "LinehaulTrip" t ON t.id=x."tripId" AND t."tenantId"=x."tenantId" AND t."companyId"=x."companyId" WHERE x.id=NEW."selectionId" AND x."tenantId"=NEW."tenantId" AND x."companyId"=NEW."companyId" AND t.status='draft' AND t.version=x."tripVersion";
 IF s.id IS NULL THEN RAISE EXCEPTION 'Published or historical route selections cannot acquire new members'; END IF;
 IF TG_TABLE_NAME='LinehaulRouteSelectionEdge' THEN
  IF (s.basis->'selectedRevisionIds'->>(NEW.sequence-1))::uuid IS DISTINCT FROM NEW."revisionId" THEN RAISE EXCEPTION 'Exact selected revision order required'; END IF;
 ELSE
  IF NOT (s.basis->'parcelIds' @> to_jsonb(ARRAY[NEW."parcelId"::text])) THEN RAISE EXCEPTION 'Exact selected parcel required'; END IF;
 END IF;
 RETURN NEW;
END $$;
CREATE TRIGGER route_selection_edge_guard BEFORE INSERT ON "LinehaulRouteSelectionEdge" FOR EACH ROW EXECUTE FUNCTION cp_route_selection_child();
CREATE TRIGGER route_selection_parcel_guard BEFORE INSERT ON "LinehaulRouteSelectionParcel" FOR EACH ROW EXECUTE FUNCTION cp_route_selection_child();
CREATE FUNCTION cp_route_selection_exact_members() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
 IF (SELECT count(*) FROM "LinehaulRouteSelectionEdge" WHERE "selectionId"=NEW.id)<>jsonb_array_length(NEW.basis->'selectedRevisionIds') OR (SELECT count(*) FROM "LinehaulRouteSelectionParcel" WHERE "selectionId"=NEW.id)<>jsonb_array_length(NEW.basis->'parcelIds') THEN RAISE EXCEPTION 'Complete exact route selection membership required'; END IF;
 RETURN NEW;
END $$;
CREATE CONSTRAINT TRIGGER route_selection_exact_members AFTER INSERT ON "LinehaulRouteSelection" DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION cp_route_selection_exact_members();
COMMIT;

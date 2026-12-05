-- Additive narrow delegation contract. No catalog registration or grants.
BEGIN;
SET LOCAL lock_timeout='2s';
SET LOCAL statement_timeout='30s';
ALTER TABLE "CompanyInvitation" DROP CONSTRAINT "CompanyInvitation_profileRevision_check";
ALTER TABLE "CompanyInvitation" ADD CONSTRAINT "CompanyInvitation_profileRevision_check" CHECK ("profileRevision" IN ('operational-clerk.v1','operational-dispatcher.v1','operational-warehouse.v1','warehouse-receipt-reporter.v1','warehouse-case-owner.v1','warehouse-damage-reviewer.v1','linehaul-member.v1','linehaul-warehouse-member.v1','delivery-zone-editor.v1','delivery-zone-viewer.v1','delivery-zone-publisher.v1'));
ALTER TABLE "CompanyInvitation" ADD CONSTRAINT "CompanyInvitation_coverage_scope" CHECK ("profileRevision" NOT LIKE 'delivery-zone-%' OR cardinality("warehouseIds") BETWEEN 1 AND 20);
ALTER TABLE "CompanyOperationalGrant" DROP CONSTRAINT "CompanyOperationalGrant_profileRevision_check";
ALTER TABLE "CompanyOperationalGrant" ADD CONSTRAINT "CompanyOperationalGrant_profileRevision_check" CHECK ("profileRevision" IN ('operational-clerk.v1','operational-dispatcher.v1','operational-warehouse.v1','warehouse-receipt-reporter.v1','warehouse-case-owner.v1','warehouse-damage-reviewer.v1','linehaul-member.v1','linehaul-warehouse-member.v1','delivery-zone-editor.v1','delivery-zone-viewer.v1','delivery-zone-publisher.v1'));
ALTER TABLE "CompanyOperationalGrant" ADD CONSTRAINT "CompanyOperationalGrant_coverage_scope" CHECK ("profileRevision" NOT LIKE 'delivery-zone-%' OR cardinality("warehouseIds") BETWEEN 1 AND 20);
CREATE TABLE "DeliveryZoneDelegationCeiling" (
 "membershipId" uuid PRIMARY KEY, "tenantId" uuid NOT NULL, "companyId" uuid NOT NULL,
 "profileRevisions" text[] NOT NULL, "warehouseIds" uuid[] NOT NULL,
 "acceptedOperationId" uuid NOT NULL,"baseAuthorizationVersion" integer NOT NULL CHECK("baseAuthorizationVersion">0), enabled boolean NOT NULL DEFAULT true,
 CONSTRAINT "DeliveryZoneDelegationCeiling_context_key" UNIQUE("membershipId","tenantId","companyId"),
 CHECK(cardinality("profileRevisions") BETWEEN 1 AND 3 AND "profileRevisions" <@ ARRAY['delivery-zone-editor.v1','delivery-zone-viewer.v1','delivery-zone-publisher.v1']::text[]),
 CHECK(cardinality("warehouseIds") BETWEEN 1 AND 20),
 FOREIGN KEY("membershipId","tenantId","companyId") REFERENCES "CompanyDelegationAuthority"("membershipId","tenantId","companyId") ON UPDATE RESTRICT ON DELETE RESTRICT,
 FOREIGN KEY("acceptedOperationId","membershipId","tenantId","companyId") REFERENCES "CompanyDelegationAction"("operationId","targetMembershipId","tenantId","companyId") ON UPDATE RESTRICT ON DELETE RESTRICT
);
CREATE FUNCTION cp_delivery_zone_ceiling_receipt() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
 IF NOT EXISTS(SELECT 1 FROM "CompanyDelegationAction" a WHERE a."operationId"=NEW."acceptedOperationId" AND a."targetMembershipId"=NEW."membershipId" AND a."tenantId"=NEW."tenantId" AND a."companyId"=NEW."companyId" AND a."operatorId"='cargopilot-bootstrap-owner' AND a.action=CASE WHEN NEW.enabled THEN 'operator-authorize' ELSE 'operator-revoke' END AND a.result->>'contract'='delivery-zone-delegation.v1' AND (a.result->>'baseAuthorizationVersion')::integer=NEW."baseAuthorizationVersion" AND a.result->'profileRevisions'=to_jsonb(NEW."profileRevisions") AND a.result->'warehouseIds'=to_jsonb(NEW."warehouseIds")) THEN RAISE EXCEPTION 'Accepted exact delivery coverage ceiling receipt required'; END IF;
 RETURN NEW;
END $$;
CREATE TRIGGER "DeliveryZoneDelegationCeiling_receipt" BEFORE INSERT OR UPDATE ON "DeliveryZoneDelegationCeiling" FOR EACH ROW EXECUTE FUNCTION cp_delivery_zone_ceiling_receipt();

CREATE TRIGGER "DeliveryZoneDelegationCeiling_no_delete" BEFORE DELETE ON "DeliveryZoneDelegationCeiling" FOR EACH ROW EXECUTE FUNCTION cp_custody_append_only();
CREATE TRIGGER "DeliveryZoneDelegationCeiling_no_truncate" BEFORE TRUNCATE ON "DeliveryZoneDelegationCeiling" FOR EACH STATEMENT EXECUTE FUNCTION cp_custody_append_only();

COMMIT;

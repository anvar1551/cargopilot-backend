-- Additive contract only. No existing authority, catalog, role or scope is granted.
ALTER TABLE "CompanyInvitation" DROP CONSTRAINT "CompanyInvitation_profileRevision_check";
ALTER TABLE "CompanyInvitation" ADD CONSTRAINT "CompanyInvitation_profileRevision_check" CHECK ("profileRevision" IN ('operational-clerk.v1','operational-dispatcher.v1','operational-warehouse.v1','warehouse-receipt-reporter.v1','warehouse-case-owner.v1','warehouse-damage-reviewer.v1'));
ALTER TABLE "CompanyOperationalGrant" DROP CONSTRAINT "CompanyOperationalGrant_profileRevision_check";
ALTER TABLE "CompanyOperationalGrant" ADD CONSTRAINT "CompanyOperationalGrant_profileRevision_check" CHECK ("profileRevision" IN ('operational-clerk.v1','operational-dispatcher.v1','operational-warehouse.v1','warehouse-receipt-reporter.v1','warehouse-case-owner.v1','warehouse-damage-reviewer.v1'));
ALTER TABLE "CompanyInvitation" ADD CONSTRAINT "CompanyInvitation_incident_scope" CHECK ("profileRevision" NOT LIKE 'warehouse-%' OR cardinality("warehouseIds") BETWEEN 1 AND 20);
ALTER TABLE "CompanyOperationalGrant" ADD CONSTRAINT "CompanyOperationalGrant_incident_scope" CHECK ("profileRevision" NOT LIKE 'warehouse-%' OR cardinality("warehouseIds") BETWEEN 1 AND 20);
ALTER TABLE "CompanyDelegationAction" ADD CONSTRAINT "CompanyDelegationAction_incident_receipt_key" UNIQUE("operationId","targetMembershipId","tenantId","companyId");
CREATE TABLE "WarehouseIncidentDelegationCeiling" (
 "membershipId" uuid PRIMARY KEY, "tenantId" uuid NOT NULL, "companyId" uuid NOT NULL,
 "profileRevisions" text[] NOT NULL, "warehouseIds" uuid[] NOT NULL,
 "acceptedOperationId" uuid NOT NULL,"baseAuthorizationVersion" integer NOT NULL CHECK("baseAuthorizationVersion">0), enabled boolean NOT NULL DEFAULT true,
 CONSTRAINT "WarehouseIncidentDelegationCeiling_context_key" UNIQUE("membershipId","tenantId","companyId"),
 CHECK(cardinality("profileRevisions") BETWEEN 1 AND 3 AND "profileRevisions" <@ ARRAY['warehouse-receipt-reporter.v1','warehouse-case-owner.v1','warehouse-damage-reviewer.v1']::text[]),
 CHECK(cardinality("warehouseIds") BETWEEN 1 AND 20),
 FOREIGN KEY("membershipId","tenantId","companyId") REFERENCES "CompanyDelegationAuthority"("membershipId","tenantId","companyId") ON UPDATE RESTRICT ON DELETE RESTRICT,
 FOREIGN KEY("acceptedOperationId","membershipId","tenantId","companyId") REFERENCES "CompanyDelegationAction"("operationId","targetMembershipId","tenantId","companyId") ON UPDATE RESTRICT ON DELETE RESTRICT
);
CREATE FUNCTION cp_incident_ceiling_receipt() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
 IF NOT EXISTS(SELECT 1 FROM "CompanyDelegationAction" a WHERE a."operationId"=NEW."acceptedOperationId" AND a."targetMembershipId"=NEW."membershipId" AND a."tenantId"=NEW."tenantId" AND a."companyId"=NEW."companyId" AND a."operatorId"='cargopilot-bootstrap-owner' AND a.action=CASE WHEN NEW.enabled THEN 'operator-authorize' ELSE 'operator-revoke' END AND a.result->>'contract'='warehouse-incident-delegation.v1' AND (a.result->>'baseAuthorizationVersion')::integer=NEW."baseAuthorizationVersion" AND a.result->'profileRevisions'=to_jsonb(NEW."profileRevisions") AND a.result->'warehouseIds'=to_jsonb(NEW."warehouseIds")) THEN RAISE EXCEPTION 'Accepted exact incident ceiling receipt required'; END IF;
 RETURN NEW;
END $$;
CREATE TRIGGER "WarehouseIncidentDelegationCeiling_receipt" BEFORE INSERT OR UPDATE ON "WarehouseIncidentDelegationCeiling" FOR EACH ROW EXECUTE FUNCTION cp_incident_ceiling_receipt();

CREATE TRIGGER "WarehouseIncidentDelegationCeiling_no_delete" BEFORE DELETE ON "WarehouseIncidentDelegationCeiling" FOR EACH ROW EXECUTE FUNCTION cp_custody_append_only();
CREATE TRIGGER "WarehouseIncidentDelegationCeiling_no_truncate" BEFORE TRUNCATE ON "WarehouseIncidentDelegationCeiling" FOR EACH STATEMENT EXECUTE FUNCTION cp_custody_append_only();

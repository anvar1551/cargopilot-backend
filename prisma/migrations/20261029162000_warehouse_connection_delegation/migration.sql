BEGIN;
CREATE TABLE "WarehouseConnectionDelegationCeiling" (
 "membershipId" uuid PRIMARY KEY,"tenantId" uuid NOT NULL,"companyId" uuid NOT NULL,"profileRevisions" text[] NOT NULL,"warehouseIds" uuid[] NOT NULL,"acceptedOperationId" uuid NOT NULL,"baseAuthorizationVersion" integer NOT NULL CHECK("baseAuthorizationVersion">0),enabled boolean NOT NULL,
 CHECK(cardinality("warehouseIds") BETWEEN 1 AND 20 AND array_position("warehouseIds",NULL) IS NULL),
 CHECK(cardinality("profileRevisions") BETWEEN 1 AND 3 AND "profileRevisions"<@ARRAY['warehouse-connection-viewer.v1','warehouse-connection-editor.v1','warehouse-connection-publisher.v1']::text[] AND array_position("profileRevisions",NULL) IS NULL),
 FOREIGN KEY("membershipId","tenantId","companyId") REFERENCES "CompanyMembership"(id,"tenantId","companyId"),FOREIGN KEY("acceptedOperationId") REFERENCES "CompanyDelegationAction"("operationId"));
CREATE TRIGGER connection_ceiling_no_truncate BEFORE TRUNCATE ON "WarehouseConnectionDelegationCeiling" FOR EACH STATEMENT EXECUTE FUNCTION cp_connection_append_only();
-- Runtime receives SELECT only. Controlled owner contract writes this projection
-- and the existing immutable CompanyDelegationAction receipt in one transaction.
COMMIT;

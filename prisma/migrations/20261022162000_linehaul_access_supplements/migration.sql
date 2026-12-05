-- Narrow, explicitly accepted supplements; no existing roles or scopes are modified.
CREATE TABLE "LinehaulAccessAction" (
    "id" UUID NOT NULL,
    "tenantId" UUID NOT NULL,
    "companyId" UUID NOT NULL,
    "actorMembershipId" UUID NOT NULL,
    "targetMembershipId" UUID NOT NULL,
    "proposalId" UUID,
    "action" TEXT NOT NULL,
    "profile" TEXT NOT NULL,
    "warehouseIds" UUID[],
    "expectedVersion" INTEGER NOT NULL,
    "intentHash" CHAR(64) NOT NULL,
    "result" JSONB NOT NULL,
    "createdAt" TIMESTAMPTZ(6) NOT NULL DEFAULT clock_timestamp(),

    CONSTRAINT "LinehaulAccessAction_pkey" PRIMARY KEY ("id")
);

CREATE TABLE "LinehaulAccessGrant" (
    "id" UUID NOT NULL,
    "tenantId" UUID NOT NULL,
    "companyId" UUID NOT NULL,
    "membershipId" UUID NOT NULL,
    "acceptedActionId" UUID NOT NULL,
    "profile" TEXT NOT NULL,
    "warehouseIds" UUID[],
    "authorityVersion" INTEGER NOT NULL,
    "revokedAt" TIMESTAMPTZ(6),
    "createdAt" TIMESTAMPTZ(6) NOT NULL DEFAULT clock_timestamp(),

    CONSTRAINT "LinehaulAccessGrant_pkey" PRIMARY KEY ("id")
);

CREATE INDEX "LinehaulAccessAction_tenantId_companyId_targetMembershipId__idx" ON "LinehaulAccessAction"("tenantId", "companyId", "targetMembershipId", "createdAt");

CREATE UNIQUE INDEX "LinehaulAccessAction_id_tenantId_companyId_targetMembership_key" ON "LinehaulAccessAction"("id", "tenantId", "companyId", "targetMembershipId");

CREATE UNIQUE INDEX "LinehaulAccessGrant_acceptedActionId_key" ON "LinehaulAccessGrant"("acceptedActionId");

CREATE INDEX "LinehaulAccessGrant_tenantId_companyId_membershipId_revoked_idx" ON "LinehaulAccessGrant"("tenantId", "companyId", "membershipId", "revokedAt");

ALTER TABLE "LinehaulAccessAction" ADD CONSTRAINT "LinehaulAccessAction_tenantId_companyId_fkey" FOREIGN KEY ("tenantId", "companyId") REFERENCES "Organization"("tenantId", "id") ON DELETE NO ACTION ON UPDATE NO ACTION;

ALTER TABLE "LinehaulAccessAction" ADD CONSTRAINT "LinehaulAccessAction_actorMembershipId_tenantId_companyId_fkey" FOREIGN KEY ("actorMembershipId", "tenantId", "companyId") REFERENCES "CompanyMembership"("id", "tenantId", "companyId") ON DELETE NO ACTION ON UPDATE NO ACTION;

ALTER TABLE "LinehaulAccessAction" ADD CONSTRAINT "LinehaulAccessAction_targetMembershipId_tenantId_companyId_fkey" FOREIGN KEY ("targetMembershipId", "tenantId", "companyId") REFERENCES "CompanyMembership"("id", "tenantId", "companyId") ON DELETE NO ACTION ON UPDATE NO ACTION;

ALTER TABLE "LinehaulAccessGrant" ADD CONSTRAINT "LinehaulAccessGrant_tenantId_companyId_fkey" FOREIGN KEY ("tenantId", "companyId") REFERENCES "Organization"("tenantId", "id") ON DELETE NO ACTION ON UPDATE NO ACTION;

ALTER TABLE "LinehaulAccessGrant" ADD CONSTRAINT "LinehaulAccessGrant_membershipId_tenantId_companyId_fkey" FOREIGN KEY ("membershipId", "tenantId", "companyId") REFERENCES "CompanyMembership"("id", "tenantId", "companyId") ON DELETE NO ACTION ON UPDATE NO ACTION;

ALTER TABLE "LinehaulAccessGrant" ADD CONSTRAINT "LinehaulAccessGrant_acceptedActionId_tenantId_companyId_me_fkey" FOREIGN KEY ("acceptedActionId", "tenantId", "companyId", "membershipId") REFERENCES "LinehaulAccessAction"("id", "tenantId", "companyId", "targetMembershipId") ON DELETE NO ACTION ON UPDATE NO ACTION;
CREATE UNIQUE INDEX "LinehaulAccessGrant_active_membership" ON "LinehaulAccessGrant"("tenantId","companyId","membershipId") WHERE "revokedAt" IS NULL;
CREATE TRIGGER "LinehaulAccessAction_history" BEFORE UPDATE OR DELETE ON "LinehaulAccessAction" FOR EACH ROW EXECUTE FUNCTION cp_linehaul_append_only();
ALTER TABLE "LinehaulAccessAction" ADD CONSTRAINT "LinehaulAccessAction_kind" CHECK(action IN ('propose','approve','accept','revoke'));
CREATE FUNCTION cp_linehaul_grant_guard() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN
 IF TG_OP='DELETE' OR (to_jsonb(NEW)-'revokedAt') IS DISTINCT FROM (to_jsonb(OLD)-'revokedAt') OR OLD."revokedAt" IS NOT NULL OR NEW."revokedAt" IS NULL THEN RAISE EXCEPTION 'Accepted supplement is immutable except explicit revocation'; END IF;
 RETURN NEW; END $$;
CREATE TRIGGER "LinehaulAccessGrant_history" BEFORE UPDATE OR DELETE ON "LinehaulAccessGrant" FOR EACH ROW EXECUTE FUNCTION cp_linehaul_grant_guard();
-- New immutable narrow invitation profiles; existing profile capabilities and grants are unchanged.
ALTER TABLE "CompanyInvitation" DROP CONSTRAINT "CompanyInvitation_profileRevision_check";
ALTER TABLE "CompanyInvitation" ADD CONSTRAINT "CompanyInvitation_profileRevision_check" CHECK("profileRevision" IN ('operational-clerk.v1','operational-dispatcher.v1','operational-warehouse.v1','warehouse-receipt-reporter.v1','warehouse-case-owner.v1','warehouse-damage-reviewer.v1','linehaul-member.v1','linehaul-warehouse-member.v1'));
ALTER TABLE "CompanyOperationalGrant" DROP CONSTRAINT "CompanyOperationalGrant_profileRevision_check";
ALTER TABLE "CompanyOperationalGrant" ADD CONSTRAINT "CompanyOperationalGrant_profileRevision_check" CHECK("profileRevision" IN ('operational-clerk.v1','operational-dispatcher.v1','operational-warehouse.v1','warehouse-receipt-reporter.v1','warehouse-case-owner.v1','warehouse-damage-reviewer.v1','linehaul-member.v1','linehaul-warehouse-member.v1'));
ALTER TABLE "CompanyInvitation" ADD CONSTRAINT "CompanyInvitation_linehaul_scope" CHECK(("profileRevision"<>'linehaul-member.v1' OR cardinality("warehouseIds")=0) AND ("profileRevision"<>'linehaul-warehouse-member.v1' OR cardinality("warehouseIds") BETWEEN 1 AND 20));
ALTER TABLE "CompanyOperationalGrant" ADD CONSTRAINT "CompanyOperationalGrant_linehaul_scope" CHECK(("profileRevision"<>'linehaul-member.v1' OR cardinality("warehouseIds")=0) AND ("profileRevision"<>'linehaul-warehouse-member.v1' OR cardinality("warehouseIds") BETWEEN 1 AND 20));

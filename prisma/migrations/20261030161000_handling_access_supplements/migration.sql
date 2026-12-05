-- Separate handling supplement; no existing profile, invitation, grant or role changes.
CREATE TABLE "HandlingDelegationCeiling" (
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

    CONSTRAINT "HandlingDelegationCeiling_pkey" PRIMARY KEY ("id")
);
CREATE INDEX "HandlingDelegationCeiling_tenantId_companyId_id_idx" ON "HandlingDelegationCeiling"("tenantId", "companyId", "id");
CREATE UNIQUE INDEX "HandlingDelegationCeiling_tenantId_companyId_membershipId_r_key" ON "HandlingDelegationCeiling"("tenantId", "companyId", "membershipId", "revision");
CREATE UNIQUE INDEX "HandlingDelegationCeiling_id_tenantId_companyId_key" ON "HandlingDelegationCeiling"("id", "tenantId", "companyId");
ALTER TABLE "HandlingDelegationCeiling" ADD CONSTRAINT "HandlingDelegationCeiling_tenantId_companyId_fkey" FOREIGN KEY ("tenantId", "companyId") REFERENCES "Organization"("tenantId", "id") ON DELETE NO ACTION ON UPDATE NO ACTION;
ALTER TABLE "HandlingDelegationCeiling" ADD CONSTRAINT "HandlingDelegationCeiling_membershipId_tenantId_companyId_fkey" FOREIGN KEY ("membershipId", "tenantId", "companyId") REFERENCES "CompanyMembership"("id", "tenantId", "companyId") ON DELETE NO ACTION ON UPDATE NO ACTION;
CREATE TRIGGER "HandlingDelegationCeiling_history" BEFORE UPDATE OR DELETE ON "HandlingDelegationCeiling" FOR EACH ROW EXECUTE FUNCTION cp_linehaul_append_only();
-- Narrow, explicitly accepted supplements; no existing roles or scopes are modified.
CREATE TABLE "HandlingAccessAction" (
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

    CONSTRAINT "HandlingAccessAction_pkey" PRIMARY KEY ("id")
);

CREATE TABLE "HandlingAccessGrant" (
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

    CONSTRAINT "HandlingAccessGrant_pkey" PRIMARY KEY ("id")
);

CREATE INDEX "HandlingAccessAction_tenantId_companyId_targetMembershipId__idx" ON "HandlingAccessAction"("tenantId", "companyId", "targetMembershipId", "createdAt");

CREATE UNIQUE INDEX "HandlingAccessAction_id_tenantId_companyId_targetMembership_key" ON "HandlingAccessAction"("id", "tenantId", "companyId", "targetMembershipId");

CREATE UNIQUE INDEX "HandlingAccessGrant_acceptedActionId_key" ON "HandlingAccessGrant"("acceptedActionId");

CREATE INDEX "HandlingAccessGrant_tenantId_companyId_membershipId_revoked_idx" ON "HandlingAccessGrant"("tenantId", "companyId", "membershipId", "revokedAt");

ALTER TABLE "HandlingAccessAction" ADD CONSTRAINT "HandlingAccessAction_tenantId_companyId_fkey" FOREIGN KEY ("tenantId", "companyId") REFERENCES "Organization"("tenantId", "id") ON DELETE NO ACTION ON UPDATE NO ACTION;

ALTER TABLE "HandlingAccessAction" ADD CONSTRAINT "HandlingAccessAction_actorMembershipId_tenantId_companyId_fkey" FOREIGN KEY ("actorMembershipId", "tenantId", "companyId") REFERENCES "CompanyMembership"("id", "tenantId", "companyId") ON DELETE NO ACTION ON UPDATE NO ACTION;

ALTER TABLE "HandlingAccessAction" ADD CONSTRAINT "HandlingAccessAction_targetMembershipId_tenantId_companyId_fkey" FOREIGN KEY ("targetMembershipId", "tenantId", "companyId") REFERENCES "CompanyMembership"("id", "tenantId", "companyId") ON DELETE NO ACTION ON UPDATE NO ACTION;

ALTER TABLE "HandlingAccessGrant" ADD CONSTRAINT "HandlingAccessGrant_tenantId_companyId_fkey" FOREIGN KEY ("tenantId", "companyId") REFERENCES "Organization"("tenantId", "id") ON DELETE NO ACTION ON UPDATE NO ACTION;

ALTER TABLE "HandlingAccessGrant" ADD CONSTRAINT "HandlingAccessGrant_membershipId_tenantId_companyId_fkey" FOREIGN KEY ("membershipId", "tenantId", "companyId") REFERENCES "CompanyMembership"("id", "tenantId", "companyId") ON DELETE NO ACTION ON UPDATE NO ACTION;

ALTER TABLE "HandlingAccessGrant" ADD CONSTRAINT "HandlingAccessGrant_acceptedActionId_tenantId_companyId_me_fkey" FOREIGN KEY ("acceptedActionId", "tenantId", "companyId", "membershipId") REFERENCES "HandlingAccessAction"("id", "tenantId", "companyId", "targetMembershipId") ON DELETE NO ACTION ON UPDATE NO ACTION;
CREATE UNIQUE INDEX "HandlingAccessGrant_active_profile" ON "HandlingAccessGrant"("tenantId","companyId","membershipId",profile) WHERE "revokedAt" IS NULL;
CREATE TRIGGER "HandlingAccessAction_history" BEFORE UPDATE OR DELETE ON "HandlingAccessAction" FOR EACH ROW EXECUTE FUNCTION cp_linehaul_append_only();
ALTER TABLE "HandlingAccessAction" ADD CONSTRAINT "HandlingAccessAction_kind" CHECK(action IN ('propose','approve','accept','revoke'));
CREATE FUNCTION cp_handling_grant_guard() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN
 IF TG_OP='DELETE' OR (to_jsonb(NEW)-'revokedAt') IS DISTINCT FROM (to_jsonb(OLD)-'revokedAt') OR OLD."revokedAt" IS NOT NULL OR NEW."revokedAt" IS NULL THEN RAISE EXCEPTION 'Accepted supplement is immutable except explicit revocation'; END IF;
 RETURN NEW; END $$;
CREATE TRIGGER "HandlingAccessGrant_history" BEFORE UPDATE OR DELETE ON "HandlingAccessGrant" FOR EACH ROW EXECUTE FUNCTION cp_handling_grant_guard();

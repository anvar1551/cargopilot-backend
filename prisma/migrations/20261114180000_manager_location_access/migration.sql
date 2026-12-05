-- Separate location supplement; no existing profile, invitation, grant or role changes.
CREATE TABLE "LocationDelegationCeiling" (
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
    "profiles" TEXT[] NOT NULL,
    "driverMembershipIds" UUID[] NOT NULL,
    "permitFingerprint" CHAR(64) NOT NULL,
    "acceptedAt" TIMESTAMPTZ(6),

    CONSTRAINT "LocationDelegationCeiling_pkey" PRIMARY KEY ("id")
);
CREATE INDEX "LocationDelegationCeiling_tenantId_companyId_id_idx" ON "LocationDelegationCeiling"("tenantId", "companyId", "id");
CREATE UNIQUE INDEX "LocationDelegationCeiling_tenantId_companyId_membershipId_r_key" ON "LocationDelegationCeiling"("tenantId", "companyId", "membershipId", "revision");
CREATE UNIQUE INDEX "LocationDelegationCeiling_id_tenantId_companyId_key" ON "LocationDelegationCeiling"("id", "tenantId", "companyId");
ALTER TABLE "LocationDelegationCeiling" ADD CONSTRAINT "LocationDelegationCeiling_tenantId_companyId_fkey" FOREIGN KEY ("tenantId", "companyId") REFERENCES "Organization"("tenantId", "id") ON DELETE NO ACTION ON UPDATE NO ACTION;
ALTER TABLE "LocationDelegationCeiling" ADD CONSTRAINT "LocationDelegationCeiling_membershipId_tenantId_companyId_fkey" FOREIGN KEY ("membershipId", "tenantId", "companyId") REFERENCES "CompanyMembership"("id", "tenantId", "companyId") ON DELETE NO ACTION ON UPDATE NO ACTION;
CREATE TRIGGER "LocationDelegationCeiling_history" BEFORE UPDATE OR DELETE ON "LocationDelegationCeiling" FOR EACH ROW EXECUTE FUNCTION cp_linehaul_append_only();
-- Narrow, explicitly accepted supplements; no existing roles or scopes are modified.
CREATE TABLE "LocationAccessAction" (
    "id" UUID NOT NULL,
    "tenantId" UUID NOT NULL,
    "companyId" UUID NOT NULL,
    "actorMembershipId" UUID NOT NULL,
    "targetMembershipId" UUID NOT NULL,
    "proposalId" UUID,
    "action" TEXT NOT NULL,
    "profile" TEXT NOT NULL,
    "driverMembershipIds" UUID[] NOT NULL,
    "expectedVersion" INTEGER NOT NULL,
    "intentHash" CHAR(64) NOT NULL,
    "result" JSONB NOT NULL,
    "createdAt" TIMESTAMPTZ(6) NOT NULL DEFAULT clock_timestamp(),

    CONSTRAINT "LocationAccessAction_pkey" PRIMARY KEY ("id")
);

CREATE TABLE "LocationAccessGrant" (
    "id" UUID NOT NULL,
    "tenantId" UUID NOT NULL,
    "companyId" UUID NOT NULL,
    "membershipId" UUID NOT NULL,
    "acceptedActionId" UUID NOT NULL,
    "profile" TEXT NOT NULL,
    "driverMembershipIds" UUID[] NOT NULL,
    "authorityVersion" INTEGER NOT NULL,
    "revokedAt" TIMESTAMPTZ(6),
    "createdAt" TIMESTAMPTZ(6) NOT NULL DEFAULT clock_timestamp(),

    CONSTRAINT "LocationAccessGrant_pkey" PRIMARY KEY ("id")
);

CREATE INDEX "LocationAccessAction_tenantId_companyId_targetMembershipId__idx" ON "LocationAccessAction"("tenantId", "companyId", "targetMembershipId", "createdAt");

CREATE UNIQUE INDEX "LocationAccessAction_id_tenantId_companyId_targetMembership_key" ON "LocationAccessAction"("id", "tenantId", "companyId", "targetMembershipId");

CREATE UNIQUE INDEX "LocationAccessGrant_acceptedActionId_key" ON "LocationAccessGrant"("acceptedActionId");

CREATE INDEX "LocationAccessGrant_tenantId_companyId_membershipId_revoked_idx" ON "LocationAccessGrant"("tenantId", "companyId", "membershipId", "revokedAt");

ALTER TABLE "LocationAccessAction" ADD CONSTRAINT "LocationAccessAction_tenantId_companyId_fkey" FOREIGN KEY ("tenantId", "companyId") REFERENCES "Organization"("tenantId", "id") ON DELETE NO ACTION ON UPDATE NO ACTION;

ALTER TABLE "LocationAccessAction" ADD CONSTRAINT "LocationAccessAction_actorMembershipId_tenantId_companyId_fkey" FOREIGN KEY ("actorMembershipId", "tenantId", "companyId") REFERENCES "CompanyMembership"("id", "tenantId", "companyId") ON DELETE NO ACTION ON UPDATE NO ACTION;

ALTER TABLE "LocationAccessAction" ADD CONSTRAINT "LocationAccessAction_targetMembershipId_tenantId_companyId_fkey" FOREIGN KEY ("targetMembershipId", "tenantId", "companyId") REFERENCES "CompanyMembership"("id", "tenantId", "companyId") ON DELETE NO ACTION ON UPDATE NO ACTION;

ALTER TABLE "LocationAccessGrant" ADD CONSTRAINT "LocationAccessGrant_tenantId_companyId_fkey" FOREIGN KEY ("tenantId", "companyId") REFERENCES "Organization"("tenantId", "id") ON DELETE NO ACTION ON UPDATE NO ACTION;

ALTER TABLE "LocationAccessGrant" ADD CONSTRAINT "LocationAccessGrant_membershipId_tenantId_companyId_fkey" FOREIGN KEY ("membershipId", "tenantId", "companyId") REFERENCES "CompanyMembership"("id", "tenantId", "companyId") ON DELETE NO ACTION ON UPDATE NO ACTION;

ALTER TABLE "LocationAccessGrant" ADD CONSTRAINT "LocationAccessGrant_acceptedActionId_tenantId_companyId_me_fkey" FOREIGN KEY ("acceptedActionId", "tenantId", "companyId", "membershipId") REFERENCES "LocationAccessAction"("id", "tenantId", "companyId", "targetMembershipId") ON DELETE NO ACTION ON UPDATE NO ACTION;
CREATE UNIQUE INDEX "LocationAccessGrant_active_profile" ON "LocationAccessGrant"("tenantId","companyId","membershipId",profile) WHERE "revokedAt" IS NULL;
CREATE TRIGGER "LocationAccessAction_history" BEFORE UPDATE OR DELETE ON "LocationAccessAction" FOR EACH ROW EXECUTE FUNCTION cp_linehaul_append_only();
ALTER TABLE "LocationAccessAction" ADD CONSTRAINT "LocationAccessAction_kind" CHECK(action IN ('propose','approve','accept','revoke'));
CREATE FUNCTION cp_location_grant_guard() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN
 IF TG_OP='DELETE' OR (to_jsonb(NEW)-'revokedAt') IS DISTINCT FROM (to_jsonb(OLD)-'revokedAt') OR OLD."revokedAt" IS NOT NULL OR NEW."revokedAt" IS NULL THEN RAISE EXCEPTION 'Accepted supplement is immutable except explicit revocation'; END IF;
 RETURN NEW; END $$;
CREATE TRIGGER "LocationAccessGrant_history" BEFORE UPDATE OR DELETE ON "LocationAccessGrant" FOR EACH ROW EXECUTE FUNCTION cp_location_grant_guard();

ALTER TABLE "LocationDelegationCeiling" ADD CONSTRAINT "LocationCeiling_scope" CHECK(cardinality("driverMembershipIds") BETWEEN 1 AND 100 AND profiles=ARRAY['location-viewer.v1']::text[] AND "driverMembershipIds" IS NOT NULL);
ALTER TABLE "LocationAccessAction" ADD CONSTRAINT "LocationAction_scope" CHECK(cardinality("driverMembershipIds") BETWEEN 1 AND 100 AND profile='location-viewer.v1' AND "driverMembershipIds" IS NOT NULL);
ALTER TABLE "LocationAccessGrant" ADD CONSTRAINT "LocationGrant_scope" CHECK(cardinality("driverMembershipIds") BETWEEN 1 AND 100 AND profile='location-viewer.v1' AND "driverMembershipIds" IS NOT NULL);

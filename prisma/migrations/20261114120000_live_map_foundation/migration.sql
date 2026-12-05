-- Additive; no backfill, consent, active shift or business-record mutation.
CREATE TABLE "DriverTrackingShift" (
 id uuid PRIMARY KEY,"tenantId" uuid NOT NULL,"companyId" uuid NOT NULL,
 "membershipId" uuid NOT NULL,"tenantMembershipId" uuid NOT NULL,"userId" uuid NOT NULL,"deviceId" uuid NOT NULL,
 "startedAt" timestamptz NOT NULL DEFAULT clock_timestamp(),"endedAt" timestamptz,
 "consentVersion" text NOT NULL CHECK("consentVersion"='foreground.v1'),
 UNIQUE(id,"tenantId","companyId","membershipId"),
 FOREIGN KEY("membershipId","tenantId","companyId") REFERENCES "CompanyMembership"(id,"tenantId","companyId"),
 FOREIGN KEY("membershipId","tenantMembershipId","userId","tenantId") REFERENCES "CompanyMembership"(id,"tenantMembershipId","userId","tenantId"),
 FOREIGN KEY("userId") REFERENCES "User"(id),CHECK("endedAt" IS NULL OR "endedAt">="startedAt")
);
CREATE UNIQUE INDEX "DriverTrackingShift_one_active" ON "DriverTrackingShift"("tenantId","companyId","membershipId") WHERE "endedAt" IS NULL;
CREATE TABLE "DriverTrackingOperation" (
 id uuid NOT NULL,"tenantId" uuid NOT NULL,"companyId" uuid NOT NULL,"membershipId" uuid NOT NULL,
 "shiftId" uuid NOT NULL,kind text NOT NULL CHECK(kind IN ('start','end')),
 "bodyHash" char(64) NOT NULL,result jsonb NOT NULL,"createdAt" timestamptz NOT NULL DEFAULT clock_timestamp(),
 PRIMARY KEY("tenantId","companyId","membershipId",id),
 FOREIGN KEY("shiftId","tenantId","companyId","membershipId") REFERENCES "DriverTrackingShift"(id,"tenantId","companyId","membershipId")
);
CREATE TABLE "DriverTrackingState" (
 "shiftId" uuid PRIMARY KEY,"tenantId" uuid NOT NULL,"companyId" uuid NOT NULL,"membershipId" uuid NOT NULL,
 "heartbeatAt" timestamptz,"sampleId" uuid,"sequence" bigint NOT NULL DEFAULT 0 CHECK("sequence">=0),
 "observedAt" timestamptz,"receivedAt" timestamptz,lat double precision,lng double precision,"accuracyM" double precision,
 FOREIGN KEY("shiftId","tenantId","companyId","membershipId") REFERENCES "DriverTrackingShift"(id,"tenantId","companyId","membershipId"),
 CHECK((lat IS NULL AND lng IS NULL) OR (lat BETWEEN -90 AND 90 AND lng BETWEEN -180 AND 180)),
 CHECK("accuracyM" IS NULL OR "accuracyM" BETWEEN 0 AND 5000)
);
CREATE FUNCTION "live_map_append_only"() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'Append-only live map evidence'; END $$;
CREATE TRIGGER "DriverTrackingOperation_immutable" BEFORE UPDATE OR DELETE ON "DriverTrackingOperation" FOR EACH ROW EXECUTE FUNCTION "live_map_append_only"();
CREATE TABLE "MapUsageAction" (
 id uuid NOT NULL,"tenantId" uuid NOT NULL,"companyId" uuid NOT NULL,"membershipId" uuid NOT NULL,
 kind text NOT NULL CHECK(kind IN ('route-request','map-initialization-report')),"bodyHash" char(64) NOT NULL,"basisHash" char(64),
 "createdAt" timestamptz NOT NULL DEFAULT clock_timestamp(),
 PRIMARY KEY("tenantId","companyId","membershipId",id),
 FOREIGN KEY("membershipId","tenantId","companyId") REFERENCES "CompanyMembership"(id,"tenantId","companyId")
);
CREATE INDEX "MapUsageAction_month" ON "MapUsageAction"("tenantId","companyId","createdAt",kind);
CREATE TABLE "RoadRouteExecution" (
 id uuid PRIMARY KEY,"tenantId" uuid NOT NULL,"companyId" uuid NOT NULL,"basisHash" char(64) NOT NULL,
 "actionId" uuid NOT NULL,"membershipId" uuid NOT NULL,
 "createdAt" timestamptz NOT NULL DEFAULT clock_timestamp(),"finishedAt" timestamptz,
 FOREIGN KEY("tenantId","companyId") REFERENCES "Organization"("tenantId",id),
 FOREIGN KEY("tenantId","companyId","membershipId","actionId") REFERENCES "MapUsageAction"("tenantId","companyId","membershipId",id),
 UNIQUE(id,"tenantId","companyId")
);
CREATE UNIQUE INDEX "RoadRouteExecution_one_pending" ON "RoadRouteExecution"("tenantId","companyId","basisHash") WHERE "finishedAt" IS NULL;
CREATE TABLE "MapUsageEvidence" (
 id uuid PRIMARY KEY,"tenantId" uuid NOT NULL,"companyId" uuid NOT NULL,"membershipId" uuid NOT NULL,"actionId" uuid NOT NULL,
 "executionId" uuid,"attemptId" uuid,
 kind text NOT NULL CHECK(kind IN ('attempt-start','attempt-success','attempt-failed','attempt-unknown','reused-inflight','route-success','route-failed')),
 provider text NOT NULL DEFAULT 'mapbox' CHECK(provider='mapbox'),service text NOT NULL DEFAULT 'directions' CHECK(service='directions'),
 "createdAt" timestamptz NOT NULL DEFAULT clock_timestamp(),
 FOREIGN KEY("tenantId","companyId","membershipId","actionId") REFERENCES "MapUsageAction"("tenantId","companyId","membershipId",id),
 FOREIGN KEY("executionId","tenantId","companyId") REFERENCES "RoadRouteExecution"(id,"tenantId","companyId"),
 UNIQUE("tenantId","companyId","membershipId","actionId",kind,"attemptId")
);
CREATE INDEX "MapUsageEvidence_month" ON "MapUsageEvidence"("tenantId","companyId","createdAt",kind);
CREATE UNIQUE INDEX "MapUsageEvidence_one_action_result" ON "MapUsageEvidence"("tenantId","companyId","membershipId","actionId",kind) WHERE "attemptId" IS NULL;
CREATE UNIQUE INDEX "MapUsageEvidence_one_attempt_result" ON "MapUsageEvidence"("attemptId") WHERE kind IN ('attempt-success','attempt-failed','attempt-unknown');
CREATE TRIGGER "MapUsageAction_immutable" BEFORE UPDATE OR DELETE ON "MapUsageAction" FOR EACH ROW EXECUTE FUNCTION "live_map_append_only"();
CREATE TRIGGER "MapUsageEvidence_immutable" BEFORE UPDATE OR DELETE ON "MapUsageEvidence" FOR EACH ROW EXECUTE FUNCTION "live_map_append_only"();
CREATE FUNCTION "tracking_end_is_final"() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN
 IF OLD."endedAt" IS NOT NULL AND NEW."endedAt" IS DISTINCT FROM OLD."endedAt" THEN RAISE EXCEPTION 'Ended shift is final'; END IF;
 RETURN NEW; END $$;
CREATE TRIGGER "DriverTrackingShift_end_final" BEFORE UPDATE ON "DriverTrackingShift" FOR EACH ROW EXECUTE FUNCTION "tracking_end_is_final"();

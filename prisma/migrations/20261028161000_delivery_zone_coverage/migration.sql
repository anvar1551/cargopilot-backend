-- Additive coverage configuration; does not assign or backfill any order.
BEGIN;
SET LOCAL lock_timeout='2s';
SET LOCAL statement_timeout='60s';
CREATE TABLE "DeliveryCoverageCatalog" (
  "tenantId" uuid NOT NULL, "companyId" uuid NOT NULL,
  generation integer NOT NULL DEFAULT 0 CHECK(generation>=0),
  "updatedAt" timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY("tenantId","companyId"),
  FOREIGN KEY("tenantId","companyId") REFERENCES "Organization"("tenantId",id)
);
CREATE TABLE "DeliveryZone" (
  id uuid PRIMARY KEY, "tenantId" uuid NOT NULL, "companyId" uuid NOT NULL,
  "activeRevisionId" uuid, "createdAt" timestamptz NOT NULL DEFAULT clock_timestamp(),
  UNIQUE("tenantId","companyId",id),
  FOREIGN KEY("tenantId","companyId") REFERENCES "DeliveryCoverageCatalog"("tenantId","companyId")
);
CREATE TABLE "DeliveryZoneDraft" (
  "zoneId" uuid PRIMARY KEY, "tenantId" uuid NOT NULL, "companyId" uuid NOT NULL,
  version integer NOT NULL CHECK(version>0), "baseRevisionId" uuid,
  action text NOT NULL CHECK(action IN ('publish','retire')),
  name text NOT NULL CHECK(length(btrim(name)) BETWEEN 1 AND 100),
  "warehouseId" uuid NOT NULL,
  "serviceTypes" text[] NOT NULL CHECK(cardinality("serviceTypes") BETWEEN 1 AND 2 AND "serviceTypes" <@ ARRAY['DOOR_TO_DOOR','POINT_TO_DOOR']::text[]),
  boundary jsonb NOT NULL CHECK(octet_length(boundary::text)<=262144),
  reason text NOT NULL DEFAULT '' CHECK(length(reason)<=1000),
  "updatedAt" timestamptz NOT NULL DEFAULT clock_timestamp(),
  "actorMembershipId" uuid NOT NULL,
  FOREIGN KEY("tenantId","companyId","zoneId") REFERENCES "DeliveryZone"("tenantId","companyId",id),
  FOREIGN KEY("tenantId","warehouseId") REFERENCES "Warehouse"("tenantId",id),
  FOREIGN KEY("actorMembershipId","tenantId","companyId") REFERENCES "CompanyMembership"(id,"tenantId","companyId")
);
CREATE TABLE "DeliveryCoverageOperation" (
  id uuid PRIMARY KEY, "tenantId" uuid NOT NULL, "companyId" uuid NOT NULL,
  "actorMembershipId" uuid NOT NULL, kind text NOT NULL CHECK(kind IN ('save','review','publish','retire')),
  "intentHash" text NOT NULL CHECK("intentHash" ~ '^[a-f0-9]{64}$'), result jsonb NOT NULL,
  "createdAt" timestamptz NOT NULL DEFAULT clock_timestamp(),
  UNIQUE("tenantId","companyId",id),
  FOREIGN KEY("tenantId","companyId") REFERENCES "DeliveryCoverageCatalog"("tenantId","companyId"),
  FOREIGN KEY("actorMembershipId","tenantId","companyId") REFERENCES "CompanyMembership"(id,"tenantId","companyId")
);
CREATE TABLE "DeliveryCoverageReview" (
  id uuid PRIMARY KEY, "tenantId" uuid NOT NULL, "companyId" uuid NOT NULL, "zoneId" uuid NOT NULL,
  "draftVersion" integer NOT NULL CHECK("draftVersion">0), "baseRevisionId" uuid,
  generation integer NOT NULL CHECK(generation>=0), action text NOT NULL CHECK(action IN ('publish','retire')),
  candidate jsonb NOT NULL, "basisHash" text NOT NULL CHECK("basisHash" ~ '^[a-f0-9]{64}$'),
  summary jsonb NOT NULL, "actorMembershipId" uuid NOT NULL,
  "operationId" uuid NOT NULL, "createdAt" timestamptz NOT NULL DEFAULT clock_timestamp(),
  UNIQUE("tenantId","companyId",id),
  FOREIGN KEY("tenantId","companyId","zoneId") REFERENCES "DeliveryZone"("tenantId","companyId",id),
  FOREIGN KEY("actorMembershipId","tenantId","companyId") REFERENCES "CompanyMembership"(id,"tenantId","companyId"),
  FOREIGN KEY("tenantId","companyId","operationId") REFERENCES "DeliveryCoverageOperation"("tenantId","companyId",id) DEFERRABLE INITIALLY DEFERRED
);
CREATE TABLE "DeliveryZoneRevision" (
  id uuid PRIMARY KEY, "tenantId" uuid NOT NULL, "companyId" uuid NOT NULL, "zoneId" uuid NOT NULL,
  generation integer NOT NULL CHECK(generation>0), action text NOT NULL CHECK(action IN ('publish','retire')),
  name text NOT NULL CHECK(length(btrim(name)) BETWEEN 1 AND 100), "warehouseId" uuid NOT NULL,
  "serviceTypes" text[] NOT NULL CHECK(cardinality("serviceTypes") BETWEEN 1 AND 2 AND "serviceTypes" <@ ARRAY['DOOR_TO_DOOR','POINT_TO_DOOR']::text[]),
  geometry geometry(MultiPolygon,4326) NOT NULL CHECK(ST_IsValid(geometry) AND NOT ST_IsEmpty(geometry) AND ST_Area(geometry)>0),
  "reviewId" uuid NOT NULL, "operationId" uuid NOT NULL, "actorMembershipId" uuid NOT NULL,
  reason text NOT NULL CHECK(length(reason)<=1000 AND (action<>'retire' OR length(btrim(reason))>0)),
  "createdAt" timestamptz NOT NULL DEFAULT clock_timestamp(),
  UNIQUE("tenantId","companyId",id), UNIQUE("tenantId","companyId","zoneId",id), UNIQUE("tenantId","companyId",generation),
  FOREIGN KEY("tenantId","companyId","zoneId") REFERENCES "DeliveryZone"("tenantId","companyId",id),
  FOREIGN KEY("tenantId","warehouseId") REFERENCES "Warehouse"("tenantId",id),
  FOREIGN KEY("tenantId","companyId","reviewId") REFERENCES "DeliveryCoverageReview"("tenantId","companyId",id),
  FOREIGN KEY("tenantId","companyId","operationId") REFERENCES "DeliveryCoverageOperation"("tenantId","companyId",id) DEFERRABLE INITIALLY DEFERRED,
  FOREIGN KEY("actorMembershipId","tenantId","companyId") REFERENCES "CompanyMembership"(id,"tenantId","companyId")
);
ALTER TABLE "DeliveryZone" ADD FOREIGN KEY("tenantId","companyId",id,"activeRevisionId") REFERENCES "DeliveryZoneRevision"("tenantId","companyId","zoneId",id);
ALTER TABLE "DeliveryZoneDraft" ADD FOREIGN KEY("tenantId","companyId","zoneId","baseRevisionId") REFERENCES "DeliveryZoneRevision"("tenantId","companyId","zoneId",id);
ALTER TABLE "DeliveryCoverageReview" ADD FOREIGN KEY("tenantId","companyId","zoneId","baseRevisionId") REFERENCES "DeliveryZoneRevision"("tenantId","companyId","zoneId",id);
CREATE INDEX "DeliveryZoneRevision_spatial" ON "DeliveryZoneRevision" USING gist(geometry);
CREATE INDEX "DeliveryZoneRevision_context" ON "DeliveryZoneRevision"("tenantId","companyId","zoneId");
CREATE TABLE "DeliveryCoverageReviewItem" (
  "reviewId" uuid NOT NULL, "orderId" uuid NOT NULL, "tenantId" uuid NOT NULL, "companyId" uuid NOT NULL,
  basis jsonb NOT NULL, "currentResult" jsonb NOT NULL, "proposedResult" jsonb NOT NULL,
  PRIMARY KEY("reviewId","orderId"),
  FOREIGN KEY("tenantId","companyId","reviewId") REFERENCES "DeliveryCoverageReview"("tenantId","companyId",id),
  FOREIGN KEY("tenantId","orderId","companyId") REFERENCES "Order"("tenantId",id,"ownerOrgId")
);
CREATE TABLE "DeliveryCoverageEvent" (
  id uuid PRIMARY KEY, "tenantId" uuid NOT NULL, "companyId" uuid NOT NULL,
  "zoneId" uuid NOT NULL, "operationId" uuid NOT NULL, "actorMembershipId" uuid NOT NULL,
  kind text NOT NULL CHECK(kind IN ('saved','reviewed','published','retired')), content jsonb NOT NULL,
  "createdAt" timestamptz NOT NULL DEFAULT clock_timestamp(),
  FOREIGN KEY("tenantId","companyId","zoneId") REFERENCES "DeliveryZone"("tenantId","companyId",id),
  FOREIGN KEY("tenantId","companyId","operationId") REFERENCES "DeliveryCoverageOperation"("tenantId","companyId",id) DEFERRABLE INITIALLY DEFERRED,
  FOREIGN KEY("actorMembershipId","tenantId","companyId") REFERENCES "CompanyMembership"(id,"tenantId","companyId")
);
CREATE INDEX "DeliveryCoverageEvent_context" ON "DeliveryCoverageEvent"("tenantId","companyId","zoneId","createdAt");
CREATE TABLE "OrderDeliveryCoverageDecision" (
  id uuid PRIMARY KEY, "tenantId" uuid NOT NULL, "companyId" uuid NOT NULL, "orderId" uuid NOT NULL,
  "policyVersion" integer NOT NULL CHECK("policyVersion"=1), generation integer NOT NULL CHECK(generation>=0),
  basis jsonb NOT NULL, result jsonb NOT NULL,
  "createdAt" timestamptz NOT NULL DEFAULT clock_timestamp(),
  UNIQUE("tenantId","companyId","orderId"),
  FOREIGN KEY("tenantId","orderId","companyId") REFERENCES "Order"("tenantId",id,"ownerOrgId")
);
CREATE FUNCTION cp_coverage_immutable() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN
  RAISE EXCEPTION 'Coverage history is append-only';
END $$;
DO $$ DECLARE t text; BEGIN
  FOREACH t IN ARRAY ARRAY['DeliveryZoneRevision','DeliveryCoverageReview','DeliveryCoverageReviewItem','DeliveryCoverageOperation','DeliveryCoverageEvent','OrderDeliveryCoverageDecision'] LOOP
    EXECUTE format('CREATE TRIGGER coverage_immutable BEFORE UPDATE OR DELETE ON %I FOR EACH ROW EXECUTE FUNCTION cp_coverage_immutable()',t);
    EXECUTE format('CREATE TRIGGER coverage_no_truncate BEFORE TRUNCATE ON %I FOR EACH STATEMENT EXECUTE FUNCTION cp_coverage_immutable()',t);
  END LOOP;
END $$;
COMMIT;

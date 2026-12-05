-- Frozen references only; parcel custody and OrderLeg remain canonical.
CREATE TABLE "LinehaulPackedLoadSelection" (
 id uuid PRIMARY KEY, "tenantId" uuid NOT NULL, "companyId" uuid NOT NULL,
 "tripId" uuid NOT NULL, "tripVersion" integer NOT NULL CHECK("tripVersion">=0),
 "loadId" uuid NOT NULL, "revisionId" uuid NOT NULL, "operationId" uuid NOT NULL,
 "createdAt" timestamptz NOT NULL DEFAULT clock_timestamp(),
 UNIQUE("tripId","tripVersion","loadId"),
 FOREIGN KEY("tripId","tenantId","companyId") REFERENCES "LinehaulTrip"(id,"tenantId","companyId"),
 FOREIGN KEY("revisionId","loadId","tenantId","companyId") REFERENCES "PackedLoadRevision"(id,"loadId","tenantId","companyId"),
 FOREIGN KEY("operationId","tenantId","companyId") REFERENCES "LinehaulTripOperation"(id,"tenantId","companyId") DEFERRABLE INITIALLY DEFERRED
);
CREATE INDEX "PackedSelection_trip" ON "LinehaulPackedLoadSelection"("tenantId","companyId","tripId","tripVersion");
CREATE TRIGGER "LinehaulPackedLoadSelection_history" BEFORE UPDATE OR DELETE ON "LinehaulPackedLoadSelection" FOR EACH ROW EXECUTE FUNCTION cp_linehaul_append_only();

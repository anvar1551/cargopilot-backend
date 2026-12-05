-- Reviewed source package only. Persistent installation requires separate exact approval.
CREATE TABLE "LocationControlOutbox" (
 "tenantId" uuid NOT NULL,
 "companyId" uuid NOT NULL,
 "membershipId" uuid NOT NULL,
 "operationId" uuid NOT NULL,
 "shiftId" uuid NOT NULL,
 kind text NOT NULL CHECK (kind IN ('start','end')),
 "createdAt" timestamptz NOT NULL DEFAULT clock_timestamp(),
 "nextAttemptAt" timestamptz NOT NULL DEFAULT clock_timestamp(),
 "claimToken" uuid,
 "leaseUntil" timestamptz,
 attempts integer NOT NULL DEFAULT 0 CHECK (attempts BETWEEN 0 AND 20),
 "deliveredAt" timestamptz,
 "lastErrorCode" text CHECK ("lastErrorCode" IS NULL OR "lastErrorCode" ~ '^[A-Z_]{1,60}$'),
 PRIMARY KEY ("tenantId","companyId","membershipId","operationId"),
 CONSTRAINT "LocationControlOutbox_operation_fk" FOREIGN KEY ("tenantId","companyId","membershipId","operationId") REFERENCES "DriverTrackingOperation" ("tenantId","companyId","membershipId",id) ON DELETE RESTRICT,
 CONSTRAINT "LocationControlOutbox_shift_fk" FOREIGN KEY ("shiftId","tenantId","companyId","membershipId") REFERENCES "DriverTrackingShift" (id,"tenantId","companyId","membershipId") ON DELETE RESTRICT,
 CONSTRAINT "LocationControlOutbox_lease_pair" CHECK (("claimToken" IS NULL) = ("leaseUntil" IS NULL))
);
CREATE INDEX "LocationControlOutbox_pending" ON "LocationControlOutbox" ("nextAttemptAt","createdAt","operationId") WHERE "deliveredAt" IS NULL AND attempts < 20;
CREATE INDEX "LocationControlOutbox_owner" ON "LocationControlOutbox" ("tenantId","companyId","membershipId","createdAt");
CREATE FUNCTION cp_location_control_source() RETURNS trigger LANGUAGE plpgsql SET search_path = pg_catalog, public AS $$
BEGIN
 IF NOT EXISTS (SELECT 1 FROM public."DriverTrackingOperation" o WHERE o."tenantId"=NEW."tenantId" AND o."companyId"=NEW."companyId" AND o."membershipId"=NEW."membershipId" AND o.id=NEW."operationId" AND o."shiftId"=NEW."shiftId" AND o.kind=NEW.kind) THEN
  RAISE EXCEPTION 'Location control requires its exact durable lifecycle receipt';
 END IF;
 RETURN NEW;
END;
$$;
CREATE TRIGGER "LocationControlOutbox_source" BEFORE INSERT ON "LocationControlOutbox" FOR EACH ROW EXECUTE FUNCTION cp_location_control_source();
CREATE FUNCTION cp_location_control_identity() RETURNS trigger LANGUAGE plpgsql SET search_path = pg_catalog, public AS $$
BEGIN
 IF ROW(NEW."tenantId",NEW."companyId",NEW."membershipId",NEW."operationId",NEW."shiftId",NEW.kind,NEW."createdAt") IS DISTINCT FROM ROW(OLD."tenantId",OLD."companyId",OLD."membershipId",OLD."operationId",OLD."shiftId",OLD.kind,OLD."createdAt") THEN
  RAISE EXCEPTION 'Location control identity is immutable';
 END IF;
 IF OLD."deliveredAt" IS NOT NULL AND NEW IS DISTINCT FROM OLD THEN
  RAISE EXCEPTION 'Completed location publication is immutable';
 END IF;
 RETURN NEW;
END;
$$;
CREATE TRIGGER "LocationControlOutbox_identity" BEFORE UPDATE ON "LocationControlOutbox" FOR EACH ROW EXECUTE FUNCTION cp_location_control_identity();
-- Compatibility: old durable receipts remain valid. V2 receipts explicitly mark
-- their transport; every such lifecycle receipt must commit with its outbox row.
CREATE FUNCTION cp_location_receipt_publication() RETURNS trigger LANGUAGE plpgsql SET search_path = pg_catalog, public AS $$
BEGIN
 IF NEW.kind IN ('start','end') AND NEW.result->>'transport'='redis.v2' AND NOT EXISTS (
  SELECT 1 FROM public."LocationControlOutbox" c WHERE c."tenantId"=NEW."tenantId" AND c."companyId"=NEW."companyId" AND c."membershipId"=NEW."membershipId" AND c."operationId"=NEW.id AND c."shiftId"=NEW."shiftId" AND c.kind=NEW.kind
 ) THEN RAISE EXCEPTION 'V2 lifecycle receipt requires atomic control publication'; END IF;
 RETURN NEW;
END;
$$;
CREATE CONSTRAINT TRIGGER "DriverTrackingOperation_control_required" AFTER INSERT ON "DriverTrackingOperation" DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION cp_location_receipt_publication();

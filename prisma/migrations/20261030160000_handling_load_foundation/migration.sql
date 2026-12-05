-- Additive only: no legacy custody repair, grants, catalog registration or data conversion.
CREATE TABLE "HandlingAsset" (
 id uuid PRIMARY KEY, "tenantId" uuid NOT NULL, "companyId" uuid NOT NULL,
 "managingWarehouseId" uuid NOT NULL,
 barcode text NOT NULL CHECK(length(barcode) BETWEEN 8 AND 120),
 kind text NOT NULL CHECK(kind IN ('bag','cage','pallet')),
 label text NOT NULL CHECK(length(label) BETWEEN 1 AND 160),
 active boolean NOT NULL DEFAULT true, version integer NOT NULL DEFAULT 0 CHECK(version>=0),
 "createdAt" timestamptz NOT NULL DEFAULT clock_timestamp(),
 UNIQUE(id,"tenantId","companyId"), UNIQUE("tenantId","companyId",barcode),
 FOREIGN KEY("tenantId","companyId") REFERENCES "Organization"("tenantId",id),
 FOREIGN KEY("tenantId","managingWarehouseId") REFERENCES "Warehouse"("tenantId",id)
);
CREATE TABLE "HandlingOperation" (
 id uuid PRIMARY KEY, "tenantId" uuid NOT NULL, "companyId" uuid NOT NULL,
 "actorMembershipId" uuid NOT NULL, kind text NOT NULL,
 "intentHash" char(64) NOT NULL CHECK("intentHash" ~ '^[a-f0-9]{64}$'),
 intent jsonb NOT NULL, result jsonb NOT NULL,
 "createdAt" timestamptz NOT NULL DEFAULT clock_timestamp(),
 UNIQUE(id,"tenantId","companyId"),
 FOREIGN KEY("actorMembershipId","tenantId","companyId") REFERENCES "CompanyMembership"(id,"tenantId","companyId")
);
CREATE TABLE "PackedLoad" (
 id uuid PRIMARY KEY, "tenantId" uuid NOT NULL, "companyId" uuid NOT NULL,
 barcode text NOT NULL CHECK(barcode ~ '^CPLOAD-[A-F0-9-]{36}$'),
 kind text NOT NULL CHECK(kind IN ('bag','cage','pallet')),
 "assetId" uuid, "originWarehouseId" uuid NOT NULL, "nextUnloadWarehouseId" uuid NOT NULL,
 status text NOT NULL DEFAULT 'open' CHECK(status IN ('open','closed','superseded','cancelled','opened')),
 version integer NOT NULL DEFAULT 0 CHECK(version>=0),
 "revisionId" uuid, "successorId" uuid, "assetReleasedAt" timestamptz,
 "createdAt" timestamptz NOT NULL DEFAULT clock_timestamp(),
 CHECK("originWarehouseId"<>"nextUnloadWarehouseId"),
 CHECK((status='open' AND "revisionId" IS NULL) OR status<>'open'),
 CHECK(status NOT IN ('closed','superseded','opened') OR "revisionId" IS NOT NULL),
 UNIQUE(id,"tenantId","companyId"), UNIQUE("tenantId","companyId",barcode),
 FOREIGN KEY("tenantId","companyId") REFERENCES "Organization"("tenantId",id),
 FOREIGN KEY("assetId","tenantId","companyId") REFERENCES "HandlingAsset"(id,"tenantId","companyId"),
 FOREIGN KEY("tenantId","originWarehouseId") REFERENCES "Warehouse"("tenantId",id),
 FOREIGN KEY("tenantId","nextUnloadWarehouseId") REFERENCES "Warehouse"("tenantId",id),
 FOREIGN KEY("successorId","tenantId","companyId") REFERENCES "PackedLoad"(id,"tenantId","companyId")
);
CREATE UNIQUE INDEX "PackedLoad_live_asset" ON "PackedLoad"("tenantId","companyId","assetId") WHERE "assetId" IS NOT NULL AND "assetReleasedAt" IS NULL;
CREATE INDEX "PackedLoad_warehouse_queue" ON "PackedLoad"("tenantId","companyId","originWarehouseId",status,id);
CREATE TABLE "PackedLoadMember" (
 id uuid PRIMARY KEY, "tenantId" uuid NOT NULL, "companyId" uuid NOT NULL,
 "loadId" uuid NOT NULL, "orderId" uuid NOT NULL, "parcelId" uuid NOT NULL,
 "routeBasis" jsonb NOT NULL, "addedOperationId" uuid NOT NULL,
 "removedOperationId" uuid, "removedAt" timestamptz,
 "createdAt" timestamptz NOT NULL DEFAULT clock_timestamp(),
 CHECK(("removedAt" IS NULL)=("removedOperationId" IS NULL)),
 UNIQUE(id,"tenantId","companyId","loadId","orderId","parcelId"),
 FOREIGN KEY("loadId","tenantId","companyId") REFERENCES "PackedLoad"(id,"tenantId","companyId"),
 FOREIGN KEY("tenantId","orderId","companyId") REFERENCES "Order"("tenantId",id,"ownerOrgId"),
 FOREIGN KEY("parcelId","orderId") REFERENCES "Parcel"(id,"orderId"),
 FOREIGN KEY("addedOperationId","tenantId","companyId") REFERENCES "HandlingOperation"(id,"tenantId","companyId") DEFERRABLE INITIALLY DEFERRED,
 FOREIGN KEY("removedOperationId","tenantId","companyId") REFERENCES "HandlingOperation"(id,"tenantId","companyId") DEFERRABLE INITIALLY DEFERRED
);
CREATE UNIQUE INDEX "PackedLoadMember_one_active_parcel" ON "PackedLoadMember"("tenantId","companyId","parcelId") WHERE "removedAt" IS NULL;
CREATE INDEX "PackedLoadMember_contents" ON "PackedLoadMember"("tenantId","companyId","loadId",id) WHERE "removedAt" IS NULL;
CREATE TABLE "PackedLoadRevision" (
 id uuid PRIMARY KEY, "tenantId" uuid NOT NULL, "companyId" uuid NOT NULL,
 "loadId" uuid NOT NULL, "loadVersion" integer NOT NULL CHECK("loadVersion">0),
 "manifestHash" char(64) NOT NULL CHECK("manifestHash" ~ '^[a-f0-9]{64}$'),
 "parcelCount" integer NOT NULL CHECK("parcelCount" BETWEEN 1 AND 250),
 "originWarehouseId" uuid NOT NULL, "nextUnloadWarehouseId" uuid NOT NULL,
 "closureMethod" text NOT NULL CHECK("closureMethod" IN ('serialized-tamper-evident','unsealed')),
 "sealNumber" text, declaration text NOT NULL,
 "actorMembershipId" uuid NOT NULL, "operationId" uuid NOT NULL,
 "creationTransaction" xid8 NOT NULL DEFAULT pg_current_xact_id(),
 "createdAt" timestamptz NOT NULL DEFAULT clock_timestamp(),
 CHECK(("closureMethod"='serialized-tamper-evident' AND "sealNumber" IS NOT NULL AND length(btrim("sealNumber")) BETWEEN 1 AND 100) OR ("closureMethod"='unsealed' AND "sealNumber" IS NULL)),
 CHECK(length(declaration) BETWEEN 10 AND 500), CHECK("originWarehouseId"<>"nextUnloadWarehouseId"),
 UNIQUE(id,"tenantId","companyId"), UNIQUE(id,"loadId","tenantId","companyId"), UNIQUE("loadId","loadVersion"),
 FOREIGN KEY("loadId","tenantId","companyId") REFERENCES "PackedLoad"(id,"tenantId","companyId"),
 FOREIGN KEY("actorMembershipId","tenantId","companyId") REFERENCES "CompanyMembership"(id,"tenantId","companyId"),
 FOREIGN KEY("operationId","tenantId","companyId") REFERENCES "HandlingOperation"(id,"tenantId","companyId") DEFERRABLE INITIALLY DEFERRED,
 FOREIGN KEY("tenantId","originWarehouseId") REFERENCES "Warehouse"("tenantId",id),
 FOREIGN KEY("tenantId","nextUnloadWarehouseId") REFERENCES "Warehouse"("tenantId",id)
);
ALTER TABLE "PackedLoad" ADD CONSTRAINT "PackedLoad_exact_revision" FOREIGN KEY("revisionId",id,"tenantId","companyId") REFERENCES "PackedLoadRevision"(id,"loadId","tenantId","companyId");
CREATE TABLE "PackedLoadRevisionParcel" (
 "revisionId" uuid NOT NULL, "loadId" uuid NOT NULL, "tenantId" uuid NOT NULL,
 "companyId" uuid NOT NULL, "memberId" uuid NOT NULL, "orderId" uuid NOT NULL,
 "parcelId" uuid NOT NULL, "routeBasis" jsonb NOT NULL,
 PRIMARY KEY("revisionId","parcelId"),
 FOREIGN KEY("revisionId","loadId","tenantId","companyId") REFERENCES "PackedLoadRevision"(id,"loadId","tenantId","companyId"),
 FOREIGN KEY("memberId","tenantId","companyId","loadId","orderId","parcelId") REFERENCES "PackedLoadMember"(id,"tenantId","companyId","loadId","orderId","parcelId")
);
CREATE TABLE "HandlingEvent" (
 id uuid PRIMARY KEY, "tenantId" uuid NOT NULL, "companyId" uuid NOT NULL,
 "loadId" uuid, "operationId" uuid NOT NULL, "actorMembershipId" uuid NOT NULL,
 kind text NOT NULL, content jsonb NOT NULL,
 "createdAt" timestamptz NOT NULL DEFAULT clock_timestamp(),
 FOREIGN KEY("loadId","tenantId","companyId") REFERENCES "PackedLoad"(id,"tenantId","companyId"),
 FOREIGN KEY("operationId","tenantId","companyId") REFERENCES "HandlingOperation"(id,"tenantId","companyId") DEFERRABLE INITIALLY DEFERRED,
 FOREIGN KEY("actorMembershipId","tenantId","companyId") REFERENCES "CompanyMembership"(id,"tenantId","companyId")
);
CREATE INDEX "HandlingEvent_load_history" ON "HandlingEvent"("tenantId","companyId","loadId","createdAt",id);
CREATE INDEX "HandlingOperation_actor" ON "HandlingOperation"("tenantId","companyId","actorMembershipId",id);

CREATE FUNCTION cp_handling_member_guard() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE s text;
BEGIN
 IF TG_OP='DELETE' THEN RAISE EXCEPTION 'Packing history cannot be deleted' USING ERRCODE='23514'; END IF;
 IF TG_OP='UPDATE' AND ((to_jsonb(NEW)-ARRAY['removedAt','removedOperationId']) IS DISTINCT FROM (to_jsonb(OLD)-ARRAY['removedAt','removedOperationId']) OR OLD."removedAt" IS NOT NULL OR NEW."removedAt" IS NULL) THEN
  RAISE EXCEPTION 'Packing history permits only explicit removal' USING ERRCODE='23514';
 END IF;
 SELECT status INTO s FROM "PackedLoad" WHERE id=NEW."loadId" AND "tenantId"=NEW."tenantId" AND "companyId"=NEW."companyId" FOR UPDATE;
 -- Supersession can release memberships only within the operation changing the
 -- old load to superseded; ordinary closed-load edits remain impossible.
 IF s<>'open' AND NOT(TG_OP='UPDATE' AND s IN ('superseded','opened','cancelled')) THEN
  RAISE EXCEPTION 'Closed load manifest cannot be changed' USING ERRCODE='23514';
 END IF;
 RETURN NEW;
END $$;
CREATE TRIGGER "PackedLoadMember_history" BEFORE INSERT OR UPDATE OR DELETE ON "PackedLoadMember" FOR EACH ROW EXECUTE FUNCTION cp_handling_member_guard();
CREATE TRIGGER "PackedLoadRevision_history" BEFORE UPDATE OR DELETE ON "PackedLoadRevision" FOR EACH ROW EXECUTE FUNCTION cp_linehaul_append_only();
CREATE TRIGGER "PackedLoadRevisionParcel_history" BEFORE UPDATE OR DELETE ON "PackedLoadRevisionParcel" FOR EACH ROW EXECUTE FUNCTION cp_linehaul_append_only();
CREATE TRIGGER "HandlingOperation_history" BEFORE UPDATE OR DELETE ON "HandlingOperation" FOR EACH ROW EXECUTE FUNCTION cp_linehaul_append_only();
CREATE TRIGGER "HandlingEvent_history" BEFORE UPDATE OR DELETE ON "HandlingEvent" FOR EACH ROW EXECUTE FUNCTION cp_linehaul_append_only();
CREATE FUNCTION cp_handling_load_guard() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN
 IF TG_OP='DELETE' THEN RAISE EXCEPTION 'Load history cannot be deleted' USING ERRCODE='23514'; END IF;
 IF ROW(NEW.id,NEW."tenantId",NEW."companyId",NEW.barcode,NEW.kind,NEW."assetId",NEW."originWarehouseId",NEW."nextUnloadWarehouseId",NEW."createdAt") IS DISTINCT FROM ROW(OLD.id,OLD."tenantId",OLD."companyId",OLD.barcode,OLD.kind,OLD."assetId",OLD."originWarehouseId",OLD."nextUnloadWarehouseId",OLD."createdAt")
 OR NEW.version<>OLD.version+1 OR (OLD."revisionId" IS NOT NULL AND NEW."revisionId" IS DISTINCT FROM OLD."revisionId")
 OR NOT((OLD.status='open' AND NEW.status IN ('open','closed','cancelled')) OR (OLD.status='closed' AND NEW.status IN ('superseded','opened')) OR (OLD.status=NEW.status AND OLD.status IN ('closed','opened','superseded','cancelled')))
 THEN RAISE EXCEPTION 'Invalid immutable load transition' USING ERRCODE='23514'; END IF;
 IF NEW.status='closed' AND NEW."revisionId" IS NULL THEN RAISE EXCEPTION 'Closed load requires frozen manifest' USING ERRCODE='23514'; END IF;
 RETURN NEW;
END $$;
CREATE TRIGGER "PackedLoad_history" BEFORE UPDATE OR DELETE ON "PackedLoad" FOR EACH ROW EXECUTE FUNCTION cp_handling_load_guard();
CREATE FUNCTION cp_handling_asset_guard() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN
 IF TG_OP='DELETE' OR (to_jsonb(NEW)-ARRAY['label','active','version']) IS DISTINCT FROM (to_jsonb(OLD)-ARRAY['label','active','version']) OR NEW.version<>OLD.version+1 THEN
  RAISE EXCEPTION 'Asset identity is immutable; use versioned label or availability changes' USING ERRCODE='23514';
 END IF;
 RETURN NEW;
END $$;
CREATE TRIGGER "HandlingAsset_history" BEFORE UPDATE OR DELETE ON "HandlingAsset" FOR EACH ROW EXECUTE FUNCTION cp_handling_asset_guard();

-- Deferred consistency ensures an immutable snapshot is complete at commit.
CREATE FUNCTION cp_handling_revision_complete() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE expected integer; actual integer; l "PackedLoad"; r "PackedLoadRevision";
BEGIN
 IF TG_TABLE_NAME='PackedLoadRevision' THEN r:=NEW;
 ELSE SELECT * INTO r FROM "PackedLoadRevision" WHERE id=NEW."revisionId"; END IF;
 SELECT * INTO l FROM "PackedLoad" WHERE id=r."loadId";
 SELECT count(*) INTO actual FROM "PackedLoadRevisionParcel" WHERE "revisionId"=r.id;
 SELECT count(*) INTO expected FROM "PackedLoadMember" WHERE "loadId"=r."loadId" AND "removedAt" IS NULL;
 IF l.status<>'closed' OR l."revisionId" IS DISTINCT FROM r.id OR l.version<>r."loadVersion" OR actual<>r."parcelCount" OR actual<>expected
 OR l."originWarehouseId"<>r."originWarehouseId" OR l."nextUnloadWarehouseId"<>r."nextUnloadWarehouseId"
 OR EXISTS(SELECT 1 FROM "PackedLoadRevisionParcel" p JOIN "PackedLoadMember" m ON m.id=p."memberId" WHERE p."revisionId"=r.id AND (m."removedAt" IS NOT NULL OR p."routeBasis" IS DISTINCT FROM m."routeBasis")) THEN
  RAISE EXCEPTION 'Exact closed manifest is incomplete' USING ERRCODE='23514';
 END IF;
 RETURN NEW;
END $$;
CREATE CONSTRAINT TRIGGER "PackedLoadRevision_complete" AFTER INSERT ON "PackedLoadRevision" DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION cp_handling_revision_complete();
CREATE FUNCTION cp_handling_revision_insert() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN
 IF NOT EXISTS(SELECT 1 FROM "PackedLoadRevision" WHERE id=NEW."revisionId" AND "creationTransaction"=pg_current_xact_id()) THEN
  RAISE EXCEPTION 'Frozen manifest cannot gain members after closure' USING ERRCODE='23514';
 END IF;
 RETURN NEW;
END $$;
CREATE TRIGGER "PackedLoadRevisionParcel_insert" BEFORE INSERT ON "PackedLoadRevisionParcel" FOR EACH ROW EXECUTE FUNCTION cp_handling_revision_insert();

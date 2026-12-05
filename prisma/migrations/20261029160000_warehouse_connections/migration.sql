BEGIN;
SET LOCAL lock_timeout='3s';
SET LOCAL statement_timeout='30s';
CREATE TABLE "WarehouseConnectionCatalog" (
 "tenantId" uuid NOT NULL,"companyId" uuid NOT NULL,generation integer NOT NULL DEFAULT 0 CHECK(generation>=0),"updatedAt" timestamptz NOT NULL DEFAULT clock_timestamp(),
 PRIMARY KEY("tenantId","companyId"),FOREIGN KEY("tenantId","companyId") REFERENCES "Organization"("tenantId",id) ON DELETE RESTRICT);
CREATE TABLE "WarehouseConnection" (
 id uuid PRIMARY KEY,"tenantId" uuid NOT NULL,"companyId" uuid NOT NULL,"activeRevisionId" uuid,"createdAt" timestamptz NOT NULL DEFAULT clock_timestamp(),
 UNIQUE("tenantId","companyId",id),FOREIGN KEY("tenantId","companyId") REFERENCES "WarehouseConnectionCatalog"("tenantId","companyId") ON DELETE RESTRICT);
CREATE TABLE "WarehouseConnectionOperation" (
 id uuid PRIMARY KEY,"tenantId" uuid NOT NULL,"companyId" uuid NOT NULL,"actorMembershipId" uuid NOT NULL,kind text NOT NULL CHECK(kind IN('save','review','publish')),"intentHash" text NOT NULL CHECK("intentHash"~'^[a-f0-9]{64}$'),result jsonb NOT NULL,"createdAt" timestamptz NOT NULL DEFAULT clock_timestamp(),
 UNIQUE("tenantId","companyId",id),FOREIGN KEY("tenantId","companyId") REFERENCES "WarehouseConnectionCatalog"("tenantId","companyId"),FOREIGN KEY("actorMembershipId","tenantId","companyId") REFERENCES "CompanyMembership"(id,"tenantId","companyId"));
CREATE TABLE "WarehouseConnectionDraft" (
 "connectionId" uuid PRIMARY KEY,"tenantId" uuid NOT NULL,"companyId" uuid NOT NULL,version integer NOT NULL CHECK(version>0),"baseRevisionId" uuid,action text NOT NULL CHECK(action IN('publish','retire')),
 "fromWarehouseId" uuid NOT NULL,"toWarehouseId" uuid NOT NULL,"serviceTypes" text[] NOT NULL,"transportMode" "TransportMode" NOT NULL DEFAULT 'road',reason text NOT NULL DEFAULT '',"actorMembershipId" uuid NOT NULL,"updatedAt" timestamptz NOT NULL DEFAULT clock_timestamp(),
 CHECK("fromWarehouseId"<>"toWarehouseId"),CHECK(cardinality("serviceTypes") BETWEEN 1 AND 2 AND "serviceTypes"<@ARRAY['DOOR_TO_DOOR','POINT_TO_DOOR']::text[] AND array_position("serviceTypes",NULL) IS NULL AND (cardinality("serviceTypes")=1 OR "serviceTypes"[1]<>"serviceTypes"[2])),CHECK("transportMode"='road'),CHECK(length(reason)<=1000 AND (action<>'retire' OR length(btrim(reason))>0)),
 FOREIGN KEY("tenantId","companyId","connectionId") REFERENCES "WarehouseConnection"("tenantId","companyId",id),FOREIGN KEY("tenantId","fromWarehouseId") REFERENCES "Warehouse"("tenantId",id),FOREIGN KEY("tenantId","toWarehouseId") REFERENCES "Warehouse"("tenantId",id),FOREIGN KEY("actorMembershipId","tenantId","companyId") REFERENCES "CompanyMembership"(id,"tenantId","companyId"));
CREATE TABLE "WarehouseConnectionReview" (
 id uuid PRIMARY KEY,"tenantId" uuid NOT NULL,"companyId" uuid NOT NULL,"connectionId" uuid NOT NULL,"draftVersion" integer NOT NULL CHECK("draftVersion">0),generation integer NOT NULL,"baseRevisionId" uuid,candidate jsonb NOT NULL,"basisHash" text NOT NULL CHECK("basisHash"~'^[a-f0-9]{64}$'),summary jsonb NOT NULL,"actorMembershipId" uuid NOT NULL,"operationId" uuid NOT NULL,"createdAt" timestamptz NOT NULL DEFAULT clock_timestamp(),
 UNIQUE("tenantId","companyId",id),FOREIGN KEY("tenantId","companyId","connectionId") REFERENCES "WarehouseConnection"("tenantId","companyId",id),FOREIGN KEY("actorMembershipId","tenantId","companyId") REFERENCES "CompanyMembership"(id,"tenantId","companyId"),FOREIGN KEY("tenantId","companyId","operationId") REFERENCES "WarehouseConnectionOperation"("tenantId","companyId",id) DEFERRABLE INITIALLY DEFERRED);
CREATE TABLE "WarehouseConnectionRevision" (
 id uuid PRIMARY KEY,"tenantId" uuid NOT NULL,"companyId" uuid NOT NULL,"connectionId" uuid NOT NULL,generation integer NOT NULL CHECK(generation>0),action text NOT NULL CHECK(action IN('publish','retire')),
 "fromWarehouseId" uuid NOT NULL,"toWarehouseId" uuid NOT NULL,"serviceTypes" text[] NOT NULL,"transportMode" "TransportMode" NOT NULL DEFAULT 'road',reason text NOT NULL,"reviewId" uuid NOT NULL,"operationId" uuid NOT NULL,"actorMembershipId" uuid NOT NULL,"createdAt" timestamptz NOT NULL DEFAULT clock_timestamp(),
 CHECK("fromWarehouseId"<>"toWarehouseId"),CHECK(cardinality("serviceTypes") BETWEEN 1 AND 2 AND "serviceTypes"<@ARRAY['DOOR_TO_DOOR','POINT_TO_DOOR']::text[] AND array_position("serviceTypes",NULL) IS NULL AND (cardinality("serviceTypes")=1 OR "serviceTypes"[1]<>"serviceTypes"[2])),CHECK("transportMode"='road'),CHECK(length(reason)<=1000 AND (action<>'retire' OR length(btrim(reason))>0)),
 UNIQUE("tenantId","companyId",id),UNIQUE("tenantId","companyId","connectionId",id),UNIQUE("tenantId","companyId",generation),
 FOREIGN KEY("tenantId","companyId","connectionId") REFERENCES "WarehouseConnection"("tenantId","companyId",id),FOREIGN KEY("tenantId","fromWarehouseId") REFERENCES "Warehouse"("tenantId",id),FOREIGN KEY("tenantId","toWarehouseId") REFERENCES "Warehouse"("tenantId",id),FOREIGN KEY("actorMembershipId","tenantId","companyId") REFERENCES "CompanyMembership"(id,"tenantId","companyId"),FOREIGN KEY("tenantId","companyId","reviewId") REFERENCES "WarehouseConnectionReview"("tenantId","companyId",id),FOREIGN KEY("tenantId","companyId","operationId") REFERENCES "WarehouseConnectionOperation"("tenantId","companyId",id) DEFERRABLE INITIALLY DEFERRED);
ALTER TABLE "WarehouseConnection" ADD FOREIGN KEY("tenantId","companyId",id,"activeRevisionId") REFERENCES "WarehouseConnectionRevision"("tenantId","companyId","connectionId",id);
ALTER TABLE "WarehouseConnectionDraft" ADD FOREIGN KEY("tenantId","companyId","connectionId","baseRevisionId") REFERENCES "WarehouseConnectionRevision"("tenantId","companyId","connectionId",id);
ALTER TABLE "WarehouseConnectionReview" ADD FOREIGN KEY("tenantId","companyId","connectionId","baseRevisionId") REFERENCES "WarehouseConnectionRevision"("tenantId","companyId","connectionId",id);
CREATE TABLE "WarehouseConnectionEvent" (
 id uuid PRIMARY KEY,"tenantId" uuid NOT NULL,"companyId" uuid NOT NULL,"connectionId" uuid NOT NULL,"operationId" uuid NOT NULL,"actorMembershipId" uuid NOT NULL,kind text NOT NULL,content jsonb NOT NULL,"createdAt" timestamptz NOT NULL DEFAULT clock_timestamp(),
 FOREIGN KEY("tenantId","companyId","connectionId") REFERENCES "WarehouseConnection"("tenantId","companyId",id),FOREIGN KEY("actorMembershipId","tenantId","companyId") REFERENCES "CompanyMembership"(id,"tenantId","companyId"),FOREIGN KEY("tenantId","companyId","operationId") REFERENCES "WarehouseConnectionOperation"("tenantId","companyId",id) DEFERRABLE INITIALLY DEFERRED);
CREATE INDEX "WarehouseConnectionEvent_context" ON "WarehouseConnectionEvent"("tenantId","companyId","connectionId","createdAt",id);
CREATE INDEX "WarehouseConnectionRevision_endpoints" ON "WarehouseConnectionRevision"("tenantId","companyId","fromWarehouseId","toWarehouseId");
CREATE INDEX "WarehouseConnectionReview_context" ON "WarehouseConnectionReview"("tenantId","companyId","connectionId",id);

CREATE FUNCTION cp_connection_append_only() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'Connection history is append only' USING ERRCODE='23514'; END $$;
DO $$ DECLARE t text; BEGIN FOREACH t IN ARRAY ARRAY['WarehouseConnectionOperation','WarehouseConnectionReview','WarehouseConnectionRevision','WarehouseConnectionEvent'] LOOP
 EXECUTE format('CREATE TRIGGER connection_history BEFORE UPDATE OR DELETE ON %I FOR EACH ROW EXECUTE FUNCTION cp_connection_append_only()',t);
 END LOOP;
 FOREACH t IN ARRAY ARRAY['WarehouseConnectionCatalog','WarehouseConnection','WarehouseConnectionDraft','WarehouseConnectionOperation','WarehouseConnectionReview','WarehouseConnectionRevision','WarehouseConnectionEvent'] LOOP
 EXECUTE format('CREATE TRIGGER connection_no_truncate BEFORE TRUNCATE ON %I FOR EACH STATEMENT EXECUTE FUNCTION cp_connection_append_only()',t);
 END LOOP; END $$;
CREATE FUNCTION cp_connection_mutable_guard() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
 IF TG_OP='DELETE' THEN RAISE EXCEPTION 'Connection configuration history is retained'; END IF;
 IF NEW."tenantId"<>OLD."tenantId" OR NEW."companyId"<>OLD."companyId" THEN RAISE EXCEPTION 'Connection context is immutable'; END IF;
 IF TG_TABLE_NAME='WarehouseConnectionDraft' THEN
  IF NEW."connectionId"<>OLD."connectionId" OR NEW.version<>OLD.version+1 THEN RAISE EXCEPTION 'Next connection draft version required'; END IF;
 ELSIF TG_TABLE_NAME='WarehouseConnectionCatalog' THEN
  IF NEW.generation<>OLD.generation+1 THEN RAISE EXCEPTION 'Next network generation required'; END IF;
 ELSE
  IF NEW.id<>OLD.id OR NEW."createdAt"<>OLD."createdAt" THEN RAISE EXCEPTION 'Connection identity is immutable'; END IF;
 END IF;
 RETURN NEW;
END $$;
CREATE TRIGGER connection_draft_guard BEFORE UPDATE OR DELETE ON "WarehouseConnectionDraft" FOR EACH ROW EXECUTE FUNCTION cp_connection_mutable_guard();
CREATE TRIGGER connection_catalog_guard BEFORE UPDATE OR DELETE ON "WarehouseConnectionCatalog" FOR EACH ROW EXECUTE FUNCTION cp_connection_mutable_guard();
CREATE TRIGGER connection_identity_guard BEFORE UPDATE OR DELETE ON "WarehouseConnection" FOR EACH ROW EXECUTE FUNCTION cp_connection_mutable_guard();

CREATE FUNCTION cp_connection_reviewed_revision() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE r "WarehouseConnectionReview"; d "WarehouseConnectionDraft"; head uuid; g integer;
BEGIN
 SELECT generation INTO g FROM "WarehouseConnectionCatalog" WHERE "tenantId"=NEW."tenantId" AND "companyId"=NEW."companyId" FOR UPDATE;
 SELECT * INTO r FROM "WarehouseConnectionReview" WHERE id=NEW."reviewId" AND "tenantId"=NEW."tenantId" AND "companyId"=NEW."companyId" AND "connectionId"=NEW."connectionId";
 SELECT * INTO d FROM "WarehouseConnectionDraft" WHERE "connectionId"=NEW."connectionId" AND "tenantId"=NEW."tenantId" AND "companyId"=NEW."companyId";
 SELECT "activeRevisionId" INTO head FROM "WarehouseConnection" WHERE id=NEW."connectionId" AND "tenantId"=NEW."tenantId" AND "companyId"=NEW."companyId";
 IF r.id IS NULL OR d.version IS DISTINCT FROM r."draftVersion" OR r.generation IS DISTINCT FROM g OR NEW.generation<>g+1 OR head IS DISTINCT FROM r."baseRevisionId" OR d."baseRevisionId" IS DISTINCT FROM head
 OR r.candidate IS DISTINCT FROM jsonb_build_object('connectionId',d."connectionId",'version',d.version,'baseRevisionId',d."baseRevisionId",'action',d.action,'fromWarehouseId',d."fromWarehouseId",'toWarehouseId',d."toWarehouseId",'serviceTypes',d."serviceTypes",'transportMode',d."transportMode",'reason',d.reason)
 OR (NEW.action,NEW."fromWarehouseId",NEW."toWarehouseId",NEW."serviceTypes",NEW."transportMode",NEW.reason) IS DISTINCT FROM (d.action,d."fromWarehouseId",d."toWarehouseId",d."serviceTypes",d."transportMode",d.reason)
 THEN RAISE EXCEPTION 'Exact current reviewed connection required'; END IF;
 IF NEW.action='retire' AND NOT EXISTS(SELECT 1 FROM "WarehouseConnectionRevision" WHERE id=head AND action='publish') THEN RAISE EXCEPTION 'Only active connections can retire'; END IF;
 RETURN NEW;
END $$;
CREATE TRIGGER connection_reviewed_revision BEFORE INSERT ON "WarehouseConnectionRevision" FOR EACH ROW EXECUTE FUNCTION cp_connection_reviewed_revision();
CREATE FUNCTION cp_connection_effective_guard() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE r "WarehouseConnectionRevision";
BEGIN
 PERFORM 1 FROM "WarehouseConnectionCatalog" WHERE "tenantId"=NEW."tenantId" AND "companyId"=NEW."companyId" FOR UPDATE;
 IF NEW."activeRevisionId" IS NULL THEN RAISE EXCEPTION 'Published connection history cannot be cleared'; END IF;
 SELECT * INTO r FROM "WarehouseConnectionRevision" WHERE id=NEW."activeRevisionId" AND "connectionId"=NEW.id AND "tenantId"=NEW."tenantId" AND "companyId"=NEW."companyId";
 IF r.id IS NULL THEN RAISE EXCEPTION 'Owned connection revision required'; END IF;
 IF r.action='publish' AND EXISTS(SELECT 1 FROM "WarehouseConnection" c JOIN "WarehouseConnectionRevision" x ON x.id=c."activeRevisionId" AND x."tenantId"=c."tenantId" AND x."companyId"=c."companyId" AND x."connectionId"=c.id WHERE c."tenantId"=NEW."tenantId" AND c."companyId"=NEW."companyId" AND c.id<>NEW.id AND x.action='publish' AND x."fromWarehouseId"=r."fromWarehouseId" AND x."toWarehouseId"=r."toWarehouseId" AND x."transportMode"=r."transportMode" AND x."serviceTypes"&&r."serviceTypes") THEN RAISE EXCEPTION 'Conflicting effective directed connection' USING ERRCODE='23514'; END IF;
 RETURN NEW;
END $$;
CREATE TRIGGER connection_effective_guard BEFORE UPDATE OF "activeRevisionId" ON "WarehouseConnection" FOR EACH ROW EXECUTE FUNCTION cp_connection_effective_guard();
CREATE FUNCTION cp_connection_revision_commit() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
 IF NOT EXISTS(SELECT 1 FROM "WarehouseConnection" c JOIN "WarehouseConnectionCatalog" n USING("tenantId","companyId") WHERE c.id=NEW."connectionId" AND c."tenantId"=NEW."tenantId" AND c."companyId"=NEW."companyId" AND c."activeRevisionId"=NEW.id AND n.generation=NEW.generation)
 OR NOT EXISTS(SELECT 1 FROM "WarehouseConnectionOperation" o WHERE o.id=NEW."operationId" AND o."tenantId"=NEW."tenantId" AND o."companyId"=NEW."companyId" AND o.kind='publish' AND o."actorMembershipId"=NEW."actorMembershipId" AND o.result->>'revisionId'=NEW.id::text) THEN RAISE EXCEPTION 'Committed publication head and exact receipt required'; END IF;
 RETURN NEW;
END $$;
CREATE CONSTRAINT TRIGGER connection_revision_commit AFTER INSERT ON "WarehouseConnectionRevision" DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION cp_connection_revision_commit();
COMMIT;

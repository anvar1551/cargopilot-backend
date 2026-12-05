-- Additive only: no legacy custody adoption, backfill, permission grants or order writes.
CREATE TABLE "WarehouseReceiptSession" (
 id uuid PRIMARY KEY, "tenantId" uuid NOT NULL, "companyId" uuid NOT NULL, "orderId" uuid NOT NULL,
 "sourceEventId" uuid NOT NULL, version integer NOT NULL DEFAULT 0 CHECK(version>=0), completed boolean NOT NULL DEFAULT false,
 "createdAt" timestamptz NOT NULL DEFAULT clock_timestamp(),
 UNIQUE(id,"tenantId","companyId","orderId"),
 UNIQUE("sourceEventId","orderId"),
 FOREIGN KEY("tenantId","orderId","companyId") REFERENCES "Order"("tenantId",id,"ownerOrgId") ON DELETE RESTRICT,
 FOREIGN KEY("sourceEventId","orderId") REFERENCES "OrderCustodyAction"(id,"orderId") ON DELETE RESTRICT
);
CREATE UNIQUE INDEX "WarehouseReceiptSession_one_active" ON "WarehouseReceiptSession"("tenantId","companyId","orderId") WHERE NOT completed;
CREATE TABLE "WarehouseReceiptOffer" (
 id uuid PRIMARY KEY, "sessionId" uuid NOT NULL, "tenantId" uuid NOT NULL, "companyId" uuid NOT NULL, "orderId" uuid NOT NULL,
 "offeringMembershipId" uuid NOT NULL, "warehouseId" uuid NOT NULL, "createdAt" timestamptz NOT NULL DEFAULT clock_timestamp(),
 UNIQUE(id,"sessionId"),
 FOREIGN KEY("sessionId","tenantId","companyId","orderId") REFERENCES "WarehouseReceiptSession"(id,"tenantId","companyId","orderId"),
 FOREIGN KEY("tenantId","warehouseId") REFERENCES "Warehouse"("tenantId",id),
 FOREIGN KEY("offeringMembershipId") REFERENCES "CompanyMembership"(id)
);
CREATE TABLE "WarehouseParcelState" (
 "sessionId" uuid NOT NULL, "parcelId" uuid NOT NULL, "orderId" uuid NOT NULL,
 "holderMembershipId" uuid, "warehouseId" uuid, "pendingOfferId" uuid,
 PRIMARY KEY("sessionId","parcelId"), CHECK (("holderMembershipId" IS NULL)<>("warehouseId" IS NULL)),
 CHECK("pendingOfferId" IS NULL OR "holderMembershipId" IS NOT NULL),
 FOREIGN KEY("sessionId") REFERENCES "WarehouseReceiptSession"(id),
 FOREIGN KEY("parcelId","orderId") REFERENCES "Parcel"(id,"orderId"),
 FOREIGN KEY("pendingOfferId","sessionId") REFERENCES "WarehouseReceiptOffer"(id,"sessionId"),
 FOREIGN KEY("holderMembershipId") REFERENCES "CompanyMembership"(id),
 FOREIGN KEY("warehouseId") REFERENCES "Warehouse"(id)
);
CREATE TABLE "WarehouseReceiptOfferParcel" (
 "offerId" uuid NOT NULL,"sessionId" uuid NOT NULL,"parcelId" uuid NOT NULL,
 PRIMARY KEY("offerId","parcelId"),
 FOREIGN KEY("offerId","sessionId") REFERENCES "WarehouseReceiptOffer"(id,"sessionId"),
 FOREIGN KEY("sessionId","parcelId") REFERENCES "WarehouseParcelState"("sessionId","parcelId")
);
CREATE TABLE "WarehouseIncident" (
 id uuid PRIMARY KEY, "sessionId" uuid NOT NULL, "tenantId" uuid NOT NULL, "companyId" uuid NOT NULL, "orderId" uuid NOT NULL,
 "parcelId" uuid NOT NULL, "warehouseId" uuid NOT NULL, kind text NOT NULL CHECK(kind IN ('shortage','damage')),
 status text NOT NULL DEFAULT 'open' CHECK(status IN ('open','resolved')), "dispatchHold" boolean NOT NULL DEFAULT true,
 description text NOT NULL CHECK(length(description) BETWEEN 1 AND 2000),
 "ownerMembershipId" uuid NOT NULL, "fallbackMembershipId" uuid NOT NULL, "reporterMembershipId" uuid NOT NULL,
 "followUpAt" timestamptz NOT NULL, "originalDueAt" timestamptz NOT NULL, "firstOverdueAt" timestamptz,
 revision integer NOT NULL DEFAULT 1 CHECK(revision>0), "authorizedRevision" integer,
 "createdAt" timestamptz NOT NULL DEFAULT clock_timestamp(), "resolvedAt" timestamptz, "lastCheckedAt" timestamptz NOT NULL DEFAULT 'epoch',
 CHECK("ownerMembershipId"<>"fallbackMembershipId"), CHECK("authorizedRevision" IS NULL OR "authorizedRevision"=revision),
 CHECK(kind<>'damage' OR "dispatchHold"),
 UNIQUE(id,"tenantId","companyId","orderId"),
 FOREIGN KEY("sessionId","tenantId","companyId","orderId") REFERENCES "WarehouseReceiptSession"(id,"tenantId","companyId","orderId"),
 FOREIGN KEY("parcelId","orderId") REFERENCES "Parcel"(id,"orderId"),
 FOREIGN KEY("tenantId","warehouseId") REFERENCES "Warehouse"("tenantId",id),
 FOREIGN KEY("ownerMembershipId") REFERENCES "CompanyMembership"(id), FOREIGN KEY("fallbackMembershipId") REFERENCES "CompanyMembership"(id),
 FOREIGN KEY("reporterMembershipId") REFERENCES "CompanyMembership"(id)
);
CREATE UNIQUE INDEX "WarehouseIncident_one_open" ON "WarehouseIncident"("sessionId","parcelId",kind) WHERE status='open';
CREATE INDEX "WarehouseIncident_scope_queue" ON "WarehouseIncident"("tenantId","companyId","warehouseId",status,"followUpAt",id);
CREATE TABLE "WarehouseOperation" (
 "operationId" uuid PRIMARY KEY, "tenantId" uuid NOT NULL, "companyId" uuid NOT NULL, "orderId" uuid NOT NULL,
 "actorMembershipId" uuid NOT NULL, "intentHash" char(64) NOT NULL, intent jsonb NOT NULL, kind text NOT NULL, result jsonb NOT NULL,
 "createdAt" timestamptz NOT NULL DEFAULT clock_timestamp(),
 FOREIGN KEY("tenantId","orderId","companyId") REFERENCES "Order"("tenantId",id,"ownerOrgId"),
 FOREIGN KEY("actorMembershipId") REFERENCES "CompanyMembership"(id)
);
CREATE TABLE "WarehouseIncidentEvent" (
 id uuid PRIMARY KEY, "incidentId" uuid NOT NULL REFERENCES "WarehouseIncident"(id), "operationId" uuid NOT NULL REFERENCES "WarehouseOperation"("operationId") DEFERRABLE INITIALLY DEFERRED,
 "actorMembershipId" uuid REFERENCES "CompanyMembership"(id), kind text NOT NULL, content jsonb NOT NULL,
 "createdAt" timestamptz NOT NULL DEFAULT clock_timestamp()
);
CREATE TABLE "WarehouseParcelEvent" (
 id uuid PRIMARY KEY, "sessionId" uuid NOT NULL, "parcelId" uuid NOT NULL, "operationId" uuid NOT NULL REFERENCES "WarehouseOperation"("operationId") DEFERRABLE INITIALLY DEFERRED,
 kind text NOT NULL, "beforeState" jsonb NOT NULL, "afterState" jsonb NOT NULL, "createdAt" timestamptz NOT NULL DEFAULT clock_timestamp(),
 FOREIGN KEY("sessionId","parcelId") REFERENCES "WarehouseParcelState"("sessionId","parcelId")
);
CREATE TABLE "WarehousePhysicalCheck" (
 id uuid PRIMARY KEY, "tenantId" uuid NOT NULL, "companyId" uuid NOT NULL, "orderId" uuid NOT NULL, "warehouseId" uuid NOT NULL,
 "actorMembershipId" uuid NOT NULL REFERENCES "CompanyMembership"(id), "expectedVersion" integer NOT NULL,
 "parcelIds" uuid[] NOT NULL CHECK(cardinality("parcelIds") BETWEEN 1 AND 100), method text NOT NULL CHECK(method IN ('scan','physical-recheck')),
 "operationId" uuid NOT NULL UNIQUE REFERENCES "WarehouseOperation"("operationId") DEFERRABLE INITIALLY DEFERRED,
 "createdAt" timestamptz NOT NULL DEFAULT clock_timestamp(), "consumedBy" uuid UNIQUE,
 FOREIGN KEY("tenantId","orderId","companyId") REFERENCES "Order"("tenantId",id,"ownerOrgId"),
 FOREIGN KEY("tenantId","warehouseId") REFERENCES "Warehouse"("tenantId",id)
);
CREATE TABLE "WarehouseEvidence" (
 id uuid PRIMARY KEY, "tenantId" uuid NOT NULL, "companyId" uuid NOT NULL, "orderId" uuid NOT NULL, "parcelId" uuid NOT NULL,
 "actorMembershipId" uuid NOT NULL REFERENCES "CompanyMembership"(id), "storageKey" text NOT NULL UNIQUE, sha256 char(64) NOT NULL,
 "incidentId" uuid REFERENCES "WarehouseIncident"(id), "createdAt" timestamptz NOT NULL DEFAULT clock_timestamp(),
 FOREIGN KEY("tenantId","orderId","companyId") REFERENCES "Order"("tenantId",id,"ownerOrgId"),
 FOREIGN KEY("parcelId","orderId") REFERENCES "Parcel"(id,"orderId")
);
CREATE TABLE "WarehouseIncidentNotice" (
 "incidentId" uuid NOT NULL REFERENCES "WarehouseIncident"(id), stage text NOT NULL,
 "recipientMembershipId" uuid NOT NULL REFERENCES "CompanyMembership"(id), "notificationId" uuid NOT NULL,
 PRIMARY KEY("incidentId",stage,"recipientMembershipId")
);
-- Immutable operational evidence. Mutable projections are rebuilt from these events/receipts.
DO $$ DECLARE t text; BEGIN FOREACH t IN ARRAY ARRAY['WarehouseReceiptOffer','WarehouseReceiptOfferParcel','WarehouseOperation','WarehouseIncidentEvent','WarehouseParcelEvent','WarehouseIncidentNotice'] LOOP
 EXECUTE format('CREATE TRIGGER %I BEFORE UPDATE OR DELETE ON %I FOR EACH ROW EXECUTE FUNCTION cp_custody_append_only()',t||'_immutable',t);
 EXECUTE format('CREATE TRIGGER %I BEFORE TRUNCATE ON %I FOR EACH STATEMENT EXECUTE FUNCTION cp_custody_append_only()',t||'_no_truncate',t);
END LOOP; END $$;

-- Defense in depth for raw-SQL projections, including every membership and session/order bridge.
CREATE FUNCTION cp_warehouse_receiving_owner() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE j jsonb:=to_jsonb(NEW); t uuid; c uuid; o uuid; s record; item record;
BEGIN
 t:=(j->>'tenantId')::uuid; c:=(j->>'companyId')::uuid; o:=(j->>'orderId')::uuid;
 IF j ? 'sessionId' THEN
 SELECT "tenantId","companyId","orderId" INTO STRICT s FROM "WarehouseReceiptSession" WHERE id=(j->>'sessionId')::uuid;
 IF (t IS NOT NULL AND t<>s."tenantId") OR (c IS NOT NULL AND c<>s."companyId") OR o<>s."orderId" THEN RAISE EXCEPTION 'Warehouse session ownership mismatch'; END IF;
 t:=s."tenantId";c:=s."companyId";o:=s."orderId";
 END IF;
 IF j ? 'warehouseId' AND j->>'warehouseId' IS NOT NULL AND NOT EXISTS(SELECT 1 FROM "Warehouse" WHERE id=(j->>'warehouseId')::uuid AND "tenantId"=t) THEN RAISE EXCEPTION 'Warehouse ownership mismatch'; END IF;
 FOR item IN SELECT key,value FROM jsonb_each_text(j) WHERE key LIKE '%MembershipId' AND value IS NOT NULL LOOP
 IF NOT EXISTS(SELECT 1 FROM "CompanyMembership" WHERE id=item.value::uuid AND "tenantId"=t AND "companyId"=c) THEN RAISE EXCEPTION 'Warehouse membership ownership mismatch'; END IF;
 END LOOP;
 RETURN NEW;
END $$;
DO $$ DECLARE t text; BEGIN FOREACH t IN ARRAY ARRAY['WarehouseReceiptOffer','WarehouseParcelState','WarehouseIncident','WarehouseOperation','WarehousePhysicalCheck','WarehouseEvidence'] LOOP
 EXECUTE format('CREATE TRIGGER %I BEFORE INSERT OR UPDATE ON %I FOR EACH ROW EXECUTE FUNCTION cp_warehouse_receiving_owner()',t||'_owner',t);
END LOOP; END $$;
CREATE INDEX "WarehouseIncident_monitor" ON "WarehouseIncident"("lastCheckedAt",id) WHERE status='open';
CREATE FUNCTION cp_warehouse_check_immutable() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN
 IF TG_OP<>'UPDATE' OR (to_jsonb(NEW)-'consumedBy')<>(to_jsonb(OLD)-'consumedBy') OR OLD."consumedBy" IS NOT NULL OR NEW."consumedBy" IS NULL THEN RAISE EXCEPTION 'Physical check is immutable except one receipt consumption'; END IF;
 RETURN NEW;
END $$;
CREATE TRIGGER "WarehousePhysicalCheck_immutable" BEFORE UPDATE OR DELETE ON "WarehousePhysicalCheck" FOR EACH ROW EXECUTE FUNCTION cp_warehouse_check_immutable();
CREATE FUNCTION cp_warehouse_case_history() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN
 IF NEW."originalDueAt"<>OLD."originalDueAt" OR NEW."createdAt"<>OLD."createdAt" OR NEW."sessionId"<>OLD."sessionId" OR NEW."parcelId"<>OLD."parcelId" OR NEW.kind<>OLD.kind OR (OLD."firstOverdueAt" IS NOT NULL AND NEW."firstOverdueAt" IS DISTINCT FROM OLD."firstOverdueAt") THEN RAISE EXCEPTION 'Original incident history cannot be reset'; END IF;
 RETURN NEW;
END $$;
CREATE TRIGGER "WarehouseIncident_history" BEFORE UPDATE ON "WarehouseIncident" FOR EACH ROW EXECUTE FUNCTION cp_warehouse_case_history();

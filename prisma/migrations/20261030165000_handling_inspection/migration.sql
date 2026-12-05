
-- Inspection records observations only; canonical parcel custody remains authoritative.
CREATE TABLE "HandlingInspection" (
 id uuid PRIMARY KEY,"tenantId" uuid NOT NULL,"companyId" uuid NOT NULL,"actorMembershipId" uuid NOT NULL,
 "preparationId" uuid NOT NULL,"scanId" uuid NOT NULL,"revisionId" uuid NOT NULL,
 version integer NOT NULL DEFAULT 0 CHECK(version>=0),"createdAt" timestamptz NOT NULL DEFAULT clock_timestamp(),
 UNIQUE(id,"tenantId","companyId"),UNIQUE("preparationId","scanId"),
 FOREIGN KEY("actorMembershipId","tenantId","companyId") REFERENCES "CompanyMembership"(id,"tenantId","companyId"),
 FOREIGN KEY("scanId","preparationId","tenantId","companyId") REFERENCES "HandlingPreparationScan"(id,"preparationId","tenantId","companyId"),
 FOREIGN KEY("revisionId","tenantId","companyId") REFERENCES "PackedLoadRevision"(id,"tenantId","companyId")
);
CREATE TABLE "HandlingInspectionObservation" (
 id uuid PRIMARY KEY,"tenantId" uuid NOT NULL,"companyId" uuid NOT NULL,"inspectionId" uuid NOT NULL,
 version integer NOT NULL CHECK(version>0),"orderId" uuid NOT NULL,"parcelId" uuid NOT NULL,
 found boolean NOT NULL,damaged boolean NOT NULL,
 placement text NOT NULL CHECK(placement IN ('inside-load','removed-at-receiving-area','not-found')),
 notes text NOT NULL CHECK(length(notes)<=500),"evidenceIds" uuid[] NOT NULL DEFAULT '{}',
 "operationId" uuid NOT NULL,"createdAt" timestamptz NOT NULL DEFAULT clock_timestamp(),
 CHECK((found AND placement<>'not-found') OR (NOT found AND placement='not-found' AND NOT damaged)),
 CHECK(NOT damaged OR length(notes)>=10),CHECK(cardinality("evidenceIds")<=5),
 UNIQUE("inspectionId",version,"parcelId"),
 FOREIGN KEY("inspectionId","tenantId","companyId") REFERENCES "HandlingInspection"(id,"tenantId","companyId"),
 FOREIGN KEY("parcelId","orderId") REFERENCES "Parcel"(id,"orderId"),
 FOREIGN KEY("tenantId","orderId","companyId") REFERENCES "Order"("tenantId",id,"ownerOrgId"),
 FOREIGN KEY("operationId","tenantId","companyId") REFERENCES "HandlingOperation"(id,"tenantId","companyId") DEFERRABLE INITIALLY DEFERRED
);
CREATE TABLE "HandlingInspectionReview" (
 id uuid PRIMARY KEY,"tenantId" uuid NOT NULL,"companyId" uuid NOT NULL,"inspectionId" uuid NOT NULL,
 version integer NOT NULL,"actorMembershipId" uuid NOT NULL,"basisHash" char(64) NOT NULL,
 findings jsonb NOT NULL,"caseSetup" jsonb,"sealEvidenceIds" uuid[] NOT NULL DEFAULT '{}',
 declaration text NOT NULL CHECK(length(declaration) BETWEEN 10 AND 500),"operationId" uuid NOT NULL,
 "creationTransaction" xid8 NOT NULL DEFAULT pg_current_xact_id(),"createdAt" timestamptz NOT NULL DEFAULT clock_timestamp(),
 UNIQUE(id,"tenantId","companyId"),UNIQUE("inspectionId",version),CHECK(cardinality("sealEvidenceIds")<=5),
 FOREIGN KEY("inspectionId","tenantId","companyId") REFERENCES "HandlingInspection"(id,"tenantId","companyId"),
 FOREIGN KEY("actorMembershipId","tenantId","companyId") REFERENCES "CompanyMembership"(id,"tenantId","companyId"),
 FOREIGN KEY("operationId","tenantId","companyId") REFERENCES "HandlingOperation"(id,"tenantId","companyId") DEFERRABLE INITIALLY DEFERRED
);
CREATE INDEX "Inspection_observed_parcels" ON "HandlingInspectionObservation"("tenantId","companyId","inspectionId","parcelId",version DESC);
CREATE INDEX "Inspection_prepared" ON "HandlingInspection"("tenantId","companyId","preparationId","scanId");
CREATE TRIGGER "HandlingInspectionObservation_history" BEFORE UPDATE OR DELETE ON "HandlingInspectionObservation" FOR EACH ROW EXECUTE FUNCTION cp_linehaul_append_only();
CREATE TRIGGER "HandlingInspectionReview_history" BEFORE UPDATE OR DELETE ON "HandlingInspectionReview" FOR EACH ROW EXECUTE FUNCTION cp_linehaul_append_only();
CREATE FUNCTION cp_handling_inspection_guard() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN
 IF TG_OP='DELETE' OR (to_jsonb(NEW)-'version') IS DISTINCT FROM (to_jsonb(OLD)-'version') OR NEW.version<>OLD.version+1 THEN RAISE EXCEPTION 'Inspection identity is immutable; use exact versioned observations' USING ERRCODE='23514';END IF;RETURN NEW;
END $$;
CREATE TRIGGER "HandlingInspection_history" BEFORE UPDATE OR DELETE ON "HandlingInspection" FOR EACH ROW EXECUTE FUNCTION cp_handling_inspection_guard();
CREATE FUNCTION cp_handling_inspection_member() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN
 IF NOT EXISTS(SELECT 1 FROM "HandlingInspection" i JOIN "PackedLoadRevisionParcel" p ON p."revisionId"=i."revisionId" AND p."tenantId"=i."tenantId" AND p."companyId"=i."companyId" WHERE i.id=NEW."inspectionId" AND i."tenantId"=NEW."tenantId" AND i."companyId"=NEW."companyId" AND p."orderId"=NEW."orderId" AND p."parcelId"=NEW."parcelId" AND NEW.version=i.version+1) THEN RAISE EXCEPTION 'Inspection requires exact frozen manifest membership' USING ERRCODE='23514';END IF;RETURN NEW;
END $$;
CREATE TRIGGER "HandlingInspectionObservation_member" BEFORE INSERT ON "HandlingInspectionObservation" FOR EACH ROW EXECUTE FUNCTION cp_handling_inspection_member();
CREATE FUNCTION cp_handling_inspection_review() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE expected integer;seen integer;
BEGIN
 SELECT r."parcelCount" INTO expected FROM "HandlingInspection" i JOIN "PackedLoadRevision" r ON r.id=i."revisionId" AND r."tenantId"=i."tenantId" AND r."companyId"=i."companyId" WHERE i.id=NEW."inspectionId" AND i.version=NEW.version AND i."actorMembershipId"=NEW."actorMembershipId";
 IF jsonb_typeof(NEW.findings) IS DISTINCT FROM 'array' OR jsonb_array_length(NEW.findings) IS DISTINCT FROM expected THEN RAISE EXCEPTION 'Inspection review must identify every exact frozen member' USING ERRCODE='23514';END IF;
 SELECT count(DISTINCT f->>'parcelId') INTO seen FROM jsonb_array_elements(NEW.findings) f;
 IF seen<>expected OR EXISTS(SELECT 1 FROM jsonb_array_elements(NEW.findings) f WHERE NOT EXISTS(SELECT 1 FROM "HandlingInspectionObservation" o WHERE o.id=(f->>'observationId')::uuid AND o."inspectionId"=NEW."inspectionId" AND o."parcelId"=(f->>'parcelId')::uuid AND o."orderId"=(f->>'orderId')::uuid AND o.found=(f->>'found')::boolean AND o.damaged=(f->>'damaged')::boolean AND o.placement=f->>'placement' AND o.notes=f->>'notes' AND to_jsonb(o."evidenceIds")=f->'evidenceIds' AND o.version<=NEW.version AND NOT EXISTS(SELECT 1 FROM "HandlingInspectionObservation" later WHERE later."inspectionId"=o."inspectionId" AND later."parcelId"=o."parcelId" AND later.version>o.version AND later.version<=NEW.version))) THEN RAISE EXCEPTION 'Inspection review differs from current exact observations' USING ERRCODE='23514';END IF;
 RETURN NEW;
END $$;
CREATE CONSTRAINT TRIGGER "HandlingInspectionReview_complete" AFTER INSERT ON "HandlingInspectionReview" DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION cp_handling_inspection_review();

-- Explicit per-member checks for unsealed collection/unloading, without adding
-- duplicate scan units or claiming a sealed-manifest inspection.
CREATE TABLE "HandlingPreparedMemberCheck" (
 id uuid PRIMARY KEY,"tenantId" uuid NOT NULL,"companyId" uuid NOT NULL,"preparationId" uuid NOT NULL,"scanId" uuid NOT NULL,
 "parcelId" uuid NOT NULL,"orderId" uuid NOT NULL,"actorMembershipId" uuid NOT NULL,"operationId" uuid NOT NULL,
 "createdAt" timestamptz NOT NULL DEFAULT clock_timestamp(),
 FOREIGN KEY("scanId","preparationId","tenantId","companyId") REFERENCES "HandlingPreparationScan"(id,"preparationId","tenantId","companyId"),
 FOREIGN KEY("parcelId","orderId") REFERENCES "Parcel"(id,"orderId"),
 FOREIGN KEY("tenantId","orderId","companyId") REFERENCES "Order"("tenantId",id,"ownerOrgId"),
 FOREIGN KEY("actorMembershipId","tenantId","companyId") REFERENCES "CompanyMembership"(id,"tenantId","companyId"),
 FOREIGN KEY("operationId","tenantId","companyId") REFERENCES "HandlingOperation"(id,"tenantId","companyId") DEFERRABLE INITIALLY DEFERRED
);
CREATE INDEX "HandlingMemberCheck_latest" ON "HandlingPreparedMemberCheck"("tenantId","companyId","preparationId","scanId","parcelId","createdAt" DESC);
CREATE TRIGGER "HandlingPreparedMemberCheck_history" BEFORE UPDATE OR DELETE ON "HandlingPreparedMemberCheck" FOR EACH ROW EXECUTE FUNCTION cp_linehaul_append_only();
CREATE FUNCTION cp_handling_member_check() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN
 IF NOT EXISTS(SELECT 1 FROM "HandlingPreparation" p JOIN "HandlingPreparationScan" s ON s."preparationId"=p.id AND s."tenantId"=p."tenantId" AND s."companyId"=p."companyId" JOIN "PackedLoadRevision" r ON r.id=s."loadRevisionId" AND r."tenantId"=p."tenantId" AND r."companyId"=p."companyId" JOIN "HandlingPreparationParcel" m ON m."scanId"=s.id AND m."parcelId"=NEW."parcelId" AND m."orderId"=NEW."orderId" AND m."removedAt" IS NULL WHERE p.id=NEW."preparationId" AND s.id=NEW."scanId" AND p."actorMembershipId"=NEW."actorMembershipId" AND p.status IN ('open','reviewed') AND p.kind<>'receive' AND s."removedAt" IS NULL AND r."closureMethod"='unsealed') THEN RAISE EXCEPTION 'Individual check requires exact active unsealed membership and actor' USING ERRCODE='23514';END IF;RETURN NEW;
END $$;
CREATE TRIGGER "HandlingPreparedMemberCheck_exact" BEFORE INSERT ON "HandlingPreparedMemberCheck" FOR EACH ROW EXECUTE FUNCTION cp_handling_member_check();

CREATE FUNCTION cp_handling_inspection_header() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN
 IF NOT EXISTS(SELECT 1 FROM "HandlingPreparation" p JOIN "HandlingPreparationScan" s ON s."preparationId"=p.id AND s."tenantId"=p."tenantId" AND s."companyId"=p."companyId" WHERE p.id=NEW."preparationId" AND s.id=NEW."scanId" AND s."loadRevisionId"=NEW."revisionId" AND s."removedAt" IS NULL AND p."tenantId"=NEW."tenantId" AND p."companyId"=NEW."companyId" AND p."actorMembershipId"=NEW."actorMembershipId" AND p.kind='receive' AND p.status<>'cancelled') THEN RAISE EXCEPTION 'Inspection header requires exact receiving actor, scan and frozen revision' USING ERRCODE='23514';END IF;RETURN NEW;
END $$;
CREATE TRIGGER "HandlingInspection_exact" BEFORE INSERT ON "HandlingInspection" FOR EACH ROW EXECUTE FUNCTION cp_handling_inspection_header();
CREATE FUNCTION cp_handling_observation_complete() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN
 IF NOT EXISTS(SELECT 1 FROM "HandlingInspection" i JOIN "HandlingOperation" op ON op.id=NEW."operationId" AND op."tenantId"=i."tenantId" AND op."companyId"=i."companyId" AND op."actorMembershipId"=i."actorMembershipId" WHERE i.id=NEW."inspectionId" AND i.version>=NEW.version) THEN RAISE EXCEPTION 'Inspection observation needs its committed version and actor receipt' USING ERRCODE='23514';END IF;RETURN NEW;
END $$;
CREATE CONSTRAINT TRIGGER "HandlingInspectionObservation_complete" AFTER INSERT ON "HandlingInspectionObservation" DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION cp_handling_observation_complete();

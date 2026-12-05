BEGIN;
SET LOCAL lock_timeout='3s';
SET LOCAL statement_timeout='30s';

-- Forward-only addition: earlier spatial migrations have already been exercised
-- on disposable databases. Do not rewrite their migration history.
CREATE FUNCTION cp_coverage_draft_version() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW."tenantId"<>OLD."tenantId" OR NEW."companyId"<>OLD."companyId" OR NEW."zoneId"<>OLD."zoneId" OR NEW.version<>OLD.version+1 THEN
    RAISE EXCEPTION 'Coverage draft requires its next version';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER coverage_draft_version BEFORE UPDATE ON "DeliveryZoneDraft" FOR EACH ROW EXECUTE FUNCTION cp_coverage_draft_version();

CREATE FUNCTION cp_coverage_reviewed_revision() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE reviewed "DeliveryCoverageReview"%ROWTYPE; draft "DeliveryZoneDraft"%ROWTYPE; head uuid;
BEGIN
  SELECT * INTO reviewed FROM "DeliveryCoverageReview" WHERE id=NEW."reviewId" AND "tenantId"=NEW."tenantId" AND "companyId"=NEW."companyId" AND "zoneId"=NEW."zoneId";
  SELECT * INTO draft FROM "DeliveryZoneDraft" WHERE "zoneId"=NEW."zoneId" AND "tenantId"=NEW."tenantId" AND "companyId"=NEW."companyId";
  SELECT "activeRevisionId" INTO head FROM "DeliveryZone" WHERE id=NEW."zoneId" AND "tenantId"=NEW."tenantId" AND "companyId"=NEW."companyId";
  IF reviewed.id IS NULL OR draft."zoneId" IS NULL OR reviewed."draftVersion"<>draft.version OR reviewed."baseRevisionId" IS DISTINCT FROM head
    OR NEW.generation<>reviewed.generation+1 OR NEW.action<>reviewed.action
    OR NEW.name IS DISTINCT FROM reviewed.candidate->>'name'
    OR NEW."warehouseId"::text IS DISTINCT FROM reviewed.candidate->>'warehouseId'
    OR to_jsonb(NEW."serviceTypes") IS DISTINCT FROM reviewed.candidate->'serviceTypes'
    OR NEW.reason IS DISTINCT FROM reviewed.candidate->>'reason'
    OR NOT ST_Equals(NEW.geometry,ST_SetSRID(ST_GeomFromGeoJSON((reviewed.candidate->'boundary')::text),4326)) THEN
    RAISE EXCEPTION 'Coverage revision must match its current reviewed draft';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER coverage_reviewed_revision BEFORE INSERT ON "DeliveryZoneRevision" FOR EACH ROW EXECUTE FUNCTION cp_coverage_reviewed_revision();

CREATE FUNCTION cp_coverage_head_transition() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE prior integer; upcoming integer; catalog integer;
BEGIN
  SELECT generation INTO prior FROM "DeliveryZoneRevision" WHERE id=OLD."activeRevisionId";
  SELECT generation INTO upcoming FROM "DeliveryZoneRevision" WHERE id=NEW."activeRevisionId" AND "zoneId"=NEW.id AND "tenantId"=NEW."tenantId" AND "companyId"=NEW."companyId";
  SELECT generation INTO catalog FROM "DeliveryCoverageCatalog" WHERE "tenantId"=NEW."tenantId" AND "companyId"=NEW."companyId";
  IF NEW.id<>OLD.id OR NEW."tenantId"<>OLD."tenantId" OR NEW."companyId"<>OLD."companyId" OR upcoming IS NULL OR upcoming<=COALESCE(prior,0) OR upcoming<>catalog+1 THEN
    RAISE EXCEPTION 'Coverage head must advance to the next catalog revision';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER coverage_head_transition BEFORE UPDATE ON "DeliveryZone" FOR EACH ROW EXECUTE FUNCTION cp_coverage_head_transition();

CREATE FUNCTION cp_coverage_catalog_transition() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW."tenantId"<>OLD."tenantId" OR NEW."companyId"<>OLD."companyId" OR NEW.generation<>OLD.generation+1
    OR NOT EXISTS(SELECT 1 FROM "DeliveryZone" z JOIN "DeliveryZoneRevision" r ON r.id=z."activeRevisionId" AND r."zoneId"=z.id AND r."tenantId"=z."tenantId" AND r."companyId"=z."companyId" WHERE z."tenantId"=NEW."tenantId" AND z."companyId"=NEW."companyId" AND r.generation=NEW.generation) THEN
    RAISE EXCEPTION 'Coverage catalog must advance with its published head';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER coverage_catalog_transition BEFORE UPDATE ON "DeliveryCoverageCatalog" FOR EACH ROW EXECUTE FUNCTION cp_coverage_catalog_transition();
COMMIT;

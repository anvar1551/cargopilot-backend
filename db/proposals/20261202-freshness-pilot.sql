-- Disposable-only pilot schema. Installation into normal services is not approved.
CREATE SCHEMA freshness;
REVOKE ALL ON SCHEMA freshness FROM PUBLIC;
CREATE TABLE freshness.clock (
 tenant uuid NOT NULL, company uuid NOT NULL, seq bigint NOT NULL DEFAULT 0,
 floor bigint NOT NULL DEFAULT 0, PRIMARY KEY(tenant,company),
 FOREIGN KEY(tenant,company) REFERENCES public."Organization"("tenantId",id),
 CHECK(floor>=0 AND floor<=seq)
);
CREATE TABLE freshness.capture_receipt (
 kind text NOT NULL CHECK(kind IN ('trip','warehouse')), operation uuid NOT NULL,
 event uuid NOT NULL UNIQUE, tenant uuid NOT NULL, company uuid NOT NULL, hash text NOT NULL,
 PRIMARY KEY(kind,operation), UNIQUE(event,tenant,company),
 FOREIGN KEY(tenant,company) REFERENCES public."Organization"("tenantId",id)
);
CREATE TABLE freshness.change (
 event uuid PRIMARY KEY REFERENCES freshness.capture_receipt(event),
 tenant uuid NOT NULL, company uuid NOT NULL, seq bigint NOT NULL, trips uuid[] NOT NULL, warehouses uuid[] NOT NULL,
 order_id uuid, order_warehouse uuid,
 warehouse_scope jsonb NOT NULL DEFAULT '{}'::jsonb,
 source_valid boolean NOT NULL DEFAULT true, created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
 schema_version smallint NOT NULL DEFAULT 1 CHECK(schema_version=1),
 event_type text NOT NULL DEFAULT 'linehaul.trip.changed.v1' CHECK(event_type IN ('linehaul.trip.changed.v1','warehouse.receiving.changed.v1')),
 UNIQUE(tenant,company,seq), FOREIGN KEY(tenant,company) REFERENCES freshness.clock(tenant,company),
 FOREIGN KEY(event,tenant,company) REFERENCES freshness.capture_receipt(event,tenant,company),
 CHECK(cardinality(trips) BETWEEN 0 AND 100),
 CHECK((order_id IS NULL) = (order_warehouse IS NULL)),
 CHECK(cardinality(trips)>0 OR order_id IS NOT NULL)
);
CREATE TABLE freshness.delivery (
 event uuid PRIMARY KEY REFERENCES freshness.change(event) ON DELETE CASCADE,
 state text NOT NULL DEFAULT 'ready' CHECK(state IN ('ready','claimed','published','paused')),
 token uuid, lease timestamptz, attempts integer NOT NULL DEFAULT 0,
 retry_at timestamptz NOT NULL DEFAULT clock_timestamp(), error_code text,
 CHECK((state='claimed')=(token IS NOT NULL AND lease IS NOT NULL))
);
CREATE INDEX ON freshness.delivery(retry_at) WHERE state='ready';
CREATE INDEX ON freshness.delivery(lease) WHERE state='claimed';
CREATE FUNCTION freshness.validate_capture() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE matches boolean;
BEGIN
 IF NEW.kind='trip' THEN
  SELECT EXISTS(SELECT 1 FROM public."LinehaulTripOperation" WHERE id=NEW.operation AND "tenantId"=NEW.tenant AND "companyId"=NEW.company AND "intentHash"=NEW.hash) INTO matches;
 ELSE
  SELECT EXISTS(SELECT 1 FROM public."WarehouseOperation" WHERE "operationId"=NEW.operation AND "tenantId"=NEW.tenant AND "companyId"=NEW.company AND "intentHash"=NEW.hash) INTO matches;
 END IF;
 IF NOT matches THEN RAISE EXCEPTION 'Accepted capture source required'; END IF;
 RETURN NEW;
END $$;
CREATE TRIGGER validate_capture BEFORE INSERT ON freshness.capture_receipt FOR EACH ROW EXECUTE FUNCTION freshness.validate_capture();
CREATE FUNCTION freshness.immutable_receipt() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN RAISE EXCEPTION 'Capture receipts are immutable'; END $$;
CREATE TRIGGER immutable_receipt BEFORE UPDATE OR DELETE ON freshness.capture_receipt FOR EACH ROW EXECUTE FUNCTION freshness.immutable_receipt();

CREATE INDEX ON freshness.change USING gin(trips);
CREATE INDEX ON freshness.change(tenant,company,order_id,order_warehouse,seq) WHERE order_id IS NOT NULL;

-- Only accepted operation identities cross the capture interface.
CREATE FUNCTION freshness.capture(sources jsonb) RETURNS void
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE item record; affected uuid[]; warehouses uuid[]; scopes jsonb;
        order_target uuid; order_warehouse_target uuid; existing_hash text; event_id uuid; next_seq bigint; n integer := 0;
BEGIN
 IF jsonb_typeof(sources) IS DISTINCT FROM 'array' OR jsonb_array_length(sources)>128 THEN
   RAISE EXCEPTION 'Invalid freshness capture batch';
 END IF;
 FOR item IN
   WITH requested AS (
     SELECT DISTINCT x.kind,x.operation FROM jsonb_to_recordset(sources) AS x(kind text,operation uuid)
   ), accepted AS (
     SELECT r.kind,r.operation,o."tenantId" tenant,o."companyId" company,o."intentHash" hash,
            NULL::uuid order_id,NULL::text operation_kind,NULL::jsonb intent,NULL::jsonb result,o.xmin source_xid
     FROM requested r JOIN public."LinehaulTripOperation" o ON r.kind='trip' AND o.id=r.operation
     UNION ALL
     SELECT r.kind,r.operation,o."tenantId",o."companyId",o."intentHash",o."orderId",o.kind,o.intent,o.result,o.xmin
     FROM requested r JOIN public."WarehouseOperation" o ON r.kind='warehouse' AND o."operationId"=r.operation
   )
   SELECT * FROM accepted ORDER BY tenant,company,operation,kind
 LOOP
   n := n+1;
   IF item.source_xid<>pg_current_xact_id()::xid THEN
     IF EXISTS(SELECT 1 FROM freshness.capture_receipt r WHERE r.kind=item.kind AND r.operation=item.operation
       AND r.tenant=item.tenant AND r.company=item.company AND r.hash=item.hash) THEN CONTINUE; END IF;
     RAISE EXCEPTION 'Capture source must belong to this transaction';
   END IF;
   WITH matched AS (
     SELECT t.id FROM public."LinehaulTrip" t
     WHERE t."tenantId"=item.tenant AND t."companyId"=item.company AND (
       EXISTS(SELECT 1 FROM public."LinehaulTripEvent" e WHERE e."tripId"=t.id AND e."operationId"=item.operation)
       OR EXISTS(SELECT 1 FROM public."LinehaulManifestParcel" m WHERE m."tripId"=t.id AND m."tenantId"=item.tenant AND m."companyId"=item.company AND (
         m."unloadedOperationId"=item.operation OR (
           item.operation_kind IN ('report','decision','evidence','followUp','container-inspection')
           AND m."orderId"=item.order_id AND m."removedAt" IS NULL
         )
       ))
     )
   ), scoped AS (
     SELECT t.id,ARRAY(
       SELECT DISTINCT s."warehouseId" FROM public."LinehaulTripStop" s
       WHERE s."tripId"=t.id AND s."removedAt" IS NULL AND (
         item.kind='trip' OR item.intent->>'warehouseId'=s."warehouseId"::text OR item.intent->>'stopId'=s.id::text
         OR (item.operation_kind IN ('report','decision','evidence','followUp','container-inspection')
           AND EXISTS(SELECT 1 FROM public."LinehaulManifestParcel" m WHERE m."tripId"=t.id
             AND m."tenantId"=item.tenant AND m."companyId"=item.company AND m."orderId"=item.order_id
             AND m."removedAt" IS NULL AND s.id IN (m."loadStopId",m."unloadStopId")))
       )
       ORDER BY s."warehouseId"
     ) ids FROM matched t
   )
   SELECT array_agg(id ORDER BY id),jsonb_object_agg(id,ids) INTO affected,scopes FROM scoped;
   order_target := NULL;
   order_warehouse_target := NULL;
   IF item.kind='warehouse' AND item.operation_kind<>'check' THEN
     SELECT w.id INTO order_warehouse_target FROM public."Warehouse" w
     WHERE w."tenantId"=item.tenant AND w.id=COALESCE(
       (item.intent->>'warehouseId')::uuid,
       (SELECT stop."warehouseId" FROM public."LinehaulTripStop" stop
        WHERE stop.id=COALESCE(item.intent->>'stopId',item.result->>'stopId')::uuid
          AND stop."tenantId"=item.tenant AND stop."companyId"=item.company)
     );
     IF order_warehouse_target IS NOT NULL THEN order_target := item.order_id; END IF;
   END IF;
   IF affected IS NULL AND order_target IS NULL THEN CONTINUE; END IF;
   affected := COALESCE(affected,ARRAY[]::uuid[]);
   scopes := COALESCE(scopes,'{}'::jsonb);
   SELECT ARRAY(SELECT DISTINCT w.value::uuid FROM jsonb_each(scopes) s CROSS JOIN LATERAL jsonb_array_elements_text(s.value) AS w(value) ORDER BY 1)
     INTO warehouses;
   INSERT INTO freshness.clock(tenant,company) VALUES(item.tenant,item.company) ON CONFLICT DO NOTHING;
   PERFORM 1 FROM freshness.clock c WHERE c.tenant=item.tenant AND c.company=item.company FOR UPDATE;
   SELECT hash INTO existing_hash FROM freshness.capture_receipt WHERE kind=item.kind AND operation=item.operation;
   IF FOUND THEN
     IF existing_hash<>item.hash THEN RAISE EXCEPTION 'Freshness source identity changed'; END IF;
     CONTINUE;
   END IF;
   event_id := gen_random_uuid();
   UPDATE freshness.clock c SET seq=c.seq+1 WHERE c.tenant=item.tenant AND c.company=item.company RETURNING seq INTO next_seq;
   INSERT INTO freshness.capture_receipt(kind,operation,event,tenant,company,hash)
     VALUES(item.kind,item.operation,event_id,item.tenant,item.company,item.hash);
   INSERT INTO freshness.change(event,tenant,company,seq,trips,warehouses,warehouse_scope,order_id,order_warehouse,event_type)
     VALUES(event_id,item.tenant,item.company,next_seq,affected,warehouses,scopes,order_target,order_warehouse_target,
       CASE WHEN cardinality(affected)=0 THEN 'warehouse.receiving.changed.v1' ELSE 'linehaul.trip.changed.v1' END);
   INSERT INTO freshness.delivery(event) VALUES(event_id);
 END LOOP;
 IF n<>(SELECT count(*) FROM (SELECT DISTINCT x.kind,x.operation FROM jsonb_to_recordset(sources) x(kind text,operation uuid)) requested) THEN
   RAISE EXCEPTION 'Accepted freshness source required';
 END IF;
END $$;

-- The API performs the full session and delegation proof. At the SQL boundary
-- independently bind the session, current grant and exact trip, and derive scope.
CREATE FUNCTION freshness.read_scope(sid uuid, grant_id uuid, trip uuid)
RETURNS TABLE(tenant uuid, company uuid, profile text, warehouses uuid[])
LANGUAGE sql STABLE SET search_path = pg_catalog, pg_temp AS $$
 SELECT g."tenantId",g."companyId",g.profile,g."warehouseIds"
 FROM public."UserRefreshSession" s
 JOIN public."CompanyMembership" m ON m.id=s."companyMembershipId" AND m."tenantId"=s."tenantId"
   AND m."tenantMembershipId"=s."tenantMembershipId" AND m."userId"=s."userId" AND m.status='active'
 JOIN public."LinehaulAccessGrant" g ON g.id=grant_id AND g."membershipId"=m.id
   AND g."tenantId"=m."tenantId" AND g."companyId"=m."companyId"
   AND g."revokedAt" IS NULL AND g."authorityVersion"=m."authorizationVersion"
 JOIN public."LinehaulTrip" t ON t.id=trip AND t."tenantId"=g."tenantId" AND t."companyId"=g."companyId"
 WHERE s.id=sid AND s."revokedAt" IS NULL AND s."replacedBySessionId" IS NULL
   AND s."expiresAt">statement_timestamp()
   AND (s."absoluteExpiresAt" IS NULL OR s."absoluteExpiresAt">statement_timestamp())
   AND (s."idleExpiresAt" IS NULL OR s."idleExpiresAt">statement_timestamp())
   AND CASE g.profile
     WHEN 'linehaul-warehouse.v1' THEN t.status<>'draft' AND EXISTS(
       SELECT 1 FROM public."LinehaulTripStop" x WHERE x."tripId"=t.id AND x."removedAt" IS NULL AND x."warehouseId"=ANY(g."warehouseIds"))
     WHEN 'linehaul-driver.v1' THEN t.status<>'draft' AND t."driverMembershipId"=m.id
     WHEN 'linehaul-planner.v1' THEN true ELSE false END
   AND (g.profile='linehaul-warehouse.v1' OR NOT EXISTS(
     SELECT 1 FROM public."LinehaulTripStop" x WHERE x."tripId"=t.id AND x."removedAt" IS NULL AND NOT (x."warehouseId"=ANY(g."warehouseIds"))))
$$;

CREATE FUNCTION freshness.read_clock(sid uuid, grant_id uuid, trip uuid)
RETURNS TABLE(seq bigint, floor bigint)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
 SELECT COALESCE(c.seq,0),COALESCE(c.floor,0)
 FROM freshness.read_scope(sid,grant_id,trip) a LEFT JOIN freshness.clock c USING(tenant,company)
$$;

CREATE FUNCTION freshness.replay(sid uuid, grant_id uuid, trip uuid, after_seq bigint)
RETURNS TABLE(event uuid, source_valid boolean)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
 SELECT c.event,c.source_valid FROM freshness.read_scope(sid,grant_id,trip) a
 JOIN freshness.change c USING(tenant,company)
 WHERE c.seq>after_seq AND c.trips @> ARRAY[trip]
   AND (a.profile<>'linehaul-warehouse.v1' OR (c.warehouse_scope->trip::text) ?| ARRAY(SELECT unnest(a.warehouses)::text))
 ORDER BY c.seq LIMIT 101
$$;

-- Receiving authorization also runs through the canonical service before dispatch.
CREATE FUNCTION freshness.receiving_scope(sid uuid, requested_order uuid, warehouse uuid)
RETURNS TABLE(tenant uuid, company uuid)
LANGUAGE sql STABLE SET search_path = pg_catalog, pg_temp AS $$
 SELECT m."tenantId",m."companyId"
 FROM public."UserRefreshSession" s
 JOIN public."CompanyMembership" m ON m.id=s."companyMembershipId" AND m."tenantId"=s."tenantId"
   AND m."tenantMembershipId"=s."tenantMembershipId" AND m."userId"=s."userId" AND m.status='active'
 JOIN public."Order" o ON o.id=requested_order AND o."tenantId"=m."tenantId" AND o."ownerOrgId"=m."companyId"
   AND (o."assignedOrgId" IS NULL OR o."assignedOrgId"=m."companyId")
 JOIN public."MembershipScope" w ON w."membershipId"=m.id AND w."scopeType"='warehouse' AND w."scopeRefId"=warehouse
 WHERE s.id=sid AND s."revokedAt" IS NULL AND s."replacedBySessionId" IS NULL
   AND s."expiresAt">statement_timestamp()
   AND (s."absoluteExpiresAt" IS NULL OR s."absoluteExpiresAt">statement_timestamp())
   AND (s."idleExpiresAt" IS NULL OR s."idleExpiresAt">statement_timestamp())
$$;

CREATE FUNCTION freshness.receiving_clock(sid uuid, requested_order uuid, warehouse uuid)
RETURNS TABLE(seq bigint, floor bigint)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
 SELECT COALESCE(c.seq,0),COALESCE(c.floor,0)
 FROM freshness.receiving_scope(sid,requested_order,warehouse) a LEFT JOIN freshness.clock c USING(tenant,company)
$$;

CREATE FUNCTION freshness.receiving_replay(sid uuid, requested_order uuid, warehouse uuid, after_seq bigint)
RETURNS TABLE(event uuid, source_valid boolean)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
 SELECT c.event,c.source_valid FROM freshness.receiving_scope(sid,requested_order,warehouse) a
 JOIN freshness.change c USING(tenant,company)
 WHERE c.seq>after_seq AND c.order_id=requested_order AND c.order_warehouse=warehouse
 ORDER BY c.seq LIMIT 101
$$;

CREATE FUNCTION freshness.claim(claim_token uuid) RETURNS TABLE(event uuid)
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
BEGIN
 UPDATE freshness.delivery d SET state='paused',token=NULL,lease=NULL,error_code='RELAY_ATTEMPTS_EXHAUSTED'
    WHERE d.event IN (SELECT pending.event FROM freshness.delivery pending WHERE attempts>=10 AND
      (state='ready' OR (state='claimed' AND lease<clock_timestamp())) FOR UPDATE SKIP LOCKED LIMIT 4);
 RETURN QUERY 
    UPDATE freshness.delivery d SET state='claimed',token=claim_token,lease=clock_timestamp()+interval '30 seconds',attempts=attempts+1
    WHERE d.event IN (SELECT x.event FROM freshness.delivery x JOIN freshness.change c USING(event)
      WHERE c.source_valid AND x.attempts<10 AND ((x.state='ready' AND x.retry_at<=clock_timestamp()) OR (x.state='claimed' AND x.lease<clock_timestamp()))
      ORDER BY c.created_at FOR UPDATE OF x SKIP LOCKED LIMIT 4) RETURNING d.event;
END $$;

CREATE FUNCTION freshness.finish(event_id uuid, claim_token uuid, published boolean) RETURNS boolean
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
BEGIN
 IF published THEN
   UPDATE freshness.delivery SET state='published',token=NULL,lease=NULL WHERE event=event_id AND token=claim_token AND lease>clock_timestamp();
 ELSE
   UPDATE freshness.delivery SET state=CASE WHEN attempts>=10 THEN 'paused' ELSE 'ready' END,token=NULL,lease=NULL,retry_at=clock_timestamp()+make_interval(secs=>random()*LEAST(60,power(2,attempts))::int),error_code='REDIS_APPEND_UNCONFIRMED' WHERE event=event_id AND token=claim_token AND lease>clock_timestamp();
 END IF;
 RETURN FOUND;
END $$;

CREATE FUNCTION freshness.prune(owner_tenant uuid, owner_company uuid, cutoff timestamptz) RETURNS void
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE next_floor bigint; row_to_prune record;
BEGIN
 SELECT floor INTO next_floor FROM freshness.clock WHERE tenant=owner_tenant AND company=owner_company FOR UPDATE;
 IF NOT FOUND THEN RETURN; END IF;
 FOR row_to_prune IN
   SELECT c.seq,(c.source_valid AND d.state='published' AND c.created_at<LEAST(cutoff,statement_timestamp()-interval '24 hours')) AS eligible
   FROM freshness.change c JOIN freshness.delivery d USING(event)
   WHERE tenant=owner_tenant AND company=owner_company ORDER BY c.seq LIMIT 100
 LOOP
   EXIT WHEN NOT row_to_prune.eligible OR row_to_prune.seq<>next_floor+1;
   next_floor := row_to_prune.seq;
 END LOOP;
 DELETE FROM freshness.change WHERE tenant=owner_tenant AND company=owner_company AND seq<=next_floor;
 UPDATE freshness.clock SET floor=next_floor WHERE tenant=owner_tenant AND company=owner_company;
END $$;

REVOKE ALL ON ALL FUNCTIONS IN SCHEMA freshness FROM PUBLIC;
GRANT USAGE ON SCHEMA freshness TO cp_freshness_api,cp_freshness_relay,cp_freshness_maintenance,cp_freshness_definer;
GRANT SELECT,INSERT,UPDATE ON freshness.clock TO cp_freshness_definer;
GRANT SELECT,INSERT ON freshness.capture_receipt TO cp_freshness_definer;
GRANT SELECT,INSERT,DELETE ON freshness.change TO cp_freshness_definer;
GRANT SELECT,INSERT,UPDATE ON freshness.delivery TO cp_freshness_definer;
GRANT SELECT ON public."LinehaulTripOperation",public."WarehouseOperation",public."LinehaulTrip",
  public."LinehaulTripEvent",public."LinehaulManifestParcel",public."LinehaulTripStop",
  public."LinehaulAccessGrant" TO cp_freshness_definer;
GRANT SELECT(id,"companyMembershipId","tenantId","tenantMembershipId","userId","revokedAt",
  "replacedBySessionId","expiresAt","absoluteExpiresAt","idleExpiresAt") ON public."UserRefreshSession" TO cp_freshness_definer;
GRANT SELECT(id,"tenantId","tenantMembershipId","userId",status,"companyId","authorizationVersion")
  ON public."CompanyMembership" TO cp_freshness_definer;
GRANT EXECUTE ON FUNCTION freshness.validate_capture(),freshness.read_scope(uuid,uuid,uuid) TO cp_freshness_definer;
ALTER FUNCTION freshness.capture(jsonb) OWNER TO cp_freshness_definer;
ALTER FUNCTION freshness.read_clock(uuid,uuid,uuid) OWNER TO cp_freshness_definer;
ALTER FUNCTION freshness.replay(uuid,uuid,uuid,bigint) OWNER TO cp_freshness_definer;
ALTER FUNCTION freshness.claim(uuid) OWNER TO cp_freshness_definer;
ALTER FUNCTION freshness.finish(uuid,uuid,boolean) OWNER TO cp_freshness_definer;
ALTER FUNCTION freshness.prune(uuid,uuid,timestamptz) OWNER TO cp_freshness_definer;
GRANT EXECUTE ON FUNCTION freshness.capture(jsonb),freshness.read_clock(uuid,uuid,uuid),freshness.replay(uuid,uuid,uuid,bigint) TO cp_freshness_api;
GRANT EXECUTE ON FUNCTION freshness.claim(uuid),freshness.finish(uuid,uuid,boolean) TO cp_freshness_relay;
GRANT EXECUTE ON FUNCTION freshness.prune(uuid,uuid,timestamptz) TO cp_freshness_maintenance;

GRANT SELECT(id,"tenantId") ON public."Warehouse" TO cp_freshness_definer;
GRANT SELECT(id,"tenantId","ownerOrgId","assignedOrgId") ON public."Order" TO cp_freshness_definer;
GRANT SELECT("membershipId","scopeType","scopeRefId") ON public."MembershipScope" TO cp_freshness_definer;
GRANT EXECUTE ON FUNCTION freshness.receiving_scope(uuid,uuid,uuid) TO cp_freshness_definer;
ALTER FUNCTION freshness.receiving_clock(uuid,uuid,uuid) OWNER TO cp_freshness_definer;
ALTER FUNCTION freshness.receiving_replay(uuid,uuid,uuid,bigint) OWNER TO cp_freshness_definer;
GRANT EXECUTE ON FUNCTION freshness.receiving_clock(uuid,uuid,uuid),freshness.receiving_replay(uuid,uuid,uuid,bigint) TO cp_freshness_api;

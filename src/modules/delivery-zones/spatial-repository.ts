import { COVERAGE_SERVICES, validateCoveragePoint, type SpatialQuery, type CoverageGeometry } from "./geometry";
import { coverageScopeSchema, coverageResult, type CoverageScope, type CoverageMatch } from "./contracts";

/** Internal repository. Call only after fresh scoped authorization, inside its transaction. */
export async function matchDeliveryCoverage(query:SpatialQuery, scope:CoverageScope, input:{longitude:number|null;latitude:number|null;serviceType:string}):Promise<CoverageMatch> {
  const {tenantId,companyId}=coverageScopeSchema.parse({tenantId:scope.tenantId,companyId:scope.companyId});
  const supported=(COVERAGE_SERVICES as readonly string[]).includes(input.serviceType);
  const hasPoint=input.longitude!==null&&input.latitude!==null;
  if(hasPoint)validateCoveragePoint(input.longitude,input.latitude);
  // One statement gives generation and heads the same PostgreSQL snapshot,
  // including when a concurrent publisher commits under READ COMMITTED.
  const rows=await query<{generation:number;matches:CoverageMatch["matches"]}>(`
    WITH matches AS (
    SELECT z.id AS "zoneId",r.id AS "revisionId",r.name,r."warehouseId"
    FROM "DeliveryZone" z JOIN "DeliveryZoneRevision" r ON r.id=z."activeRevisionId"
      AND r."tenantId"=z."tenantId" AND r."companyId"=z."companyId" AND r."zoneId"=z.id
    WHERE z."tenantId"=$1::uuid AND z."companyId"=$2::uuid AND r.action='publish'
      AND $3::text=ANY(r."serviceTypes") AND $6::boolean
      AND ST_Covers(r.geometry,ST_SetSRID(ST_MakePoint($4::double precision,$5::double precision),4326))
    ORDER BY z.id LIMIT 501)
    SELECT COALESCE((SELECT generation FROM "DeliveryCoverageCatalog" WHERE "tenantId"=$1::uuid AND "companyId"=$2::uuid),0) AS generation,
      COALESCE((SELECT jsonb_agg(to_jsonb(m) ORDER BY m."zoneId") FROM matches m),'[]'::jsonb) AS matches`,
    [tenantId,companyId,input.serviceType,input.longitude,input.latitude,supported&&hasPoint]);
  const {generation,matches}=rows[0];
  if(!supported)return coverageResult("unsupported_service",generation);
  if(!hasPoint)return coverageResult("missing_location",generation);
  if(generation===0)return coverageResult("not_configured",generation);
  if(matches.length>500) throw new Error("Coverage catalog exceeds validated bounds");
  return coverageResult(matches.length===1?"matched":matches.length?"conflict":"outside_coverage",generation,matches);
}

export async function findCoverageConflicts(query:SpatialQuery,scope:CoverageScope,zoneId:string,boundary:CoverageGeometry,services:string[]) {
  const {tenantId,companyId}=coverageScopeSchema.parse({tenantId:scope.tenantId,companyId:scope.companyId});
  return query<{zoneId:string;name:string;warehouseId:string;boundary:unknown}>(`
    WITH candidate AS(SELECT ST_SetSRID(ST_GeomFromGeoJSON($4::text),4326) AS geometry)
    SELECT z.id AS "zoneId",r.name,r."warehouseId",ST_AsGeoJSON(ST_Intersection(r.geometry,c.geometry))::jsonb AS boundary
    FROM "DeliveryZone" z JOIN "DeliveryZoneRevision" r ON r.id=z."activeRevisionId"
      AND r."tenantId"=z."tenantId" AND r."companyId"=z."companyId" AND r."zoneId"=z.id
    CROSS JOIN candidate c
    WHERE z."tenantId"=$1::uuid AND z."companyId"=$2::uuid AND z.id<>$3::uuid AND r.action='publish'
      AND r."serviceTypes" && $5::text[] AND r.geometry && c.geometry
      AND ST_Relate(r.geometry,c.geometry,'T********') ORDER BY z.id LIMIT 501`,
    [tenantId,companyId,zoneId,JSON.stringify(boundary),services]);
}

import { randomUUID } from "crypto";
import { orderError, type OrderActor } from "../orders-core/shared";
import {requireTenantBoundOrderCompanyAuthority} from "../orders-core/domain/company-authority";
import { requireCoverageActor, requireServingWarehouse, type CoverageActor } from "./access";
import { coverageHash, publishCoverageSchema, reviewCoverageSchema } from "./contracts";
import { validateSpatialBoundary } from "./geometry";
import { findCoverageConflicts } from "./spatial-repository";
import { coverageReceipt, storeCoverageReceipt, coverageEvent, getDraft, lockCoverageCatalog, spatialQuery, type CoverageTx, type ZoneDraft } from "./drafts";

type ImpactRow={id:string;basis:unknown;currentResult:unknown;proposedResult:unknown;eligible:boolean;published:boolean;missing:boolean};
/** Set based, bounded snapshot; no order locations or identifiers leave this internal result. */
async function impact(tx:CoverageTx,a:CoverageActor,draft:ZoneDraft) {
  const rows=await tx.$queryRawUnsafe<ImpactRow[]>(`
    WITH active AS (
      SELECT z.id,r."warehouseId",r."serviceTypes",r.geometry FROM "DeliveryZone" z
      JOIN "DeliveryZoneRevision" r ON r.id=z."activeRevisionId" AND r."zoneId"=z.id AND r."tenantId"=z."tenantId" AND r."companyId"=z."companyId"
      WHERE z."tenantId"=$1::uuid AND z."companyId"=$2::uuid AND r.action='publish'
    ), proposed AS (
      SELECT * FROM active WHERE id<>$3::uuid
      UNION ALL SELECT $3::uuid,$4::uuid,$5::text[],ST_SetSRID(ST_GeomFromGeoJSON($6::text),4326) WHERE $7='publish'
    ), orders AS (
      SELECT o.id,o."updatedAt",o.status,o."serviceType",o."dropoffLat",o."dropoffLng",
        o.status='pending' AND o."assignedDriverId" IS NULL AND o."currentWarehouseId" IS NULL
        AND NOT EXISTS(SELECT 1 FROM "OrderLeg" l WHERE l."orderId"=o.id)
        AND NOT EXISTS(SELECT 1 FROM "OrderCustodyAction" c WHERE c."orderId"=o.id)
        AND NOT EXISTS(SELECT 1 FROM "LinehaulManifestParcel" m WHERE m."orderId"=o.id AND m."removedAt" IS NULL) AS eligible,
        EXISTS(SELECT 1 FROM "LinehaulManifestParcel" m WHERE m."orderId"=o.id AND m."publishedAt" IS NOT NULL AND m."removedAt" IS NULL) AS published
      FROM "Order" o WHERE o."tenantId"=$1::uuid AND o."ownerOrgId"=$2::uuid
      ORDER BY o.id LIMIT 10001
    ) SELECT o.id,
      jsonb_build_object('updatedAt',o."updatedAt",'status',o.status,'serviceType',o."serviceType",'longitude',o."dropoffLng",'latitude',o."dropoffLat",'eligible',o.eligible,'published',o.published) AS basis,
      COALESCE((SELECT jsonb_agg(jsonb_build_object('zoneId',z.id,'warehouseId',z."warehouseId") ORDER BY z.id) FROM active z
        WHERE o."serviceType"::text=ANY(z."serviceTypes") AND o."dropoffLng" IS NOT NULL AND o."dropoffLat" IS NOT NULL AND ST_Covers(z.geometry,ST_SetSRID(ST_MakePoint(o."dropoffLng",o."dropoffLat"),4326))),'[]'::jsonb) AS "currentResult",
      COALESCE((SELECT jsonb_agg(jsonb_build_object('zoneId',z.id,'warehouseId',z."warehouseId") ORDER BY z.id) FROM proposed z
        WHERE o."serviceType"::text=ANY(z."serviceTypes") AND o."dropoffLng" IS NOT NULL AND o."dropoffLat" IS NOT NULL AND ST_Covers(z.geometry,ST_SetSRID(ST_MakePoint(o."dropoffLng",o."dropoffLat"),4326))),'[]'::jsonb) AS "proposedResult",
      o.eligible,o.published,(o."dropoffLng" IS NULL OR o."dropoffLat" IS NULL) AS missing FROM orders o ORDER BY o.id`,
    a.tenantId,a.companyId,draft.zoneId,draft.warehouseId,draft.serviceTypes,JSON.stringify(draft.boundary),draft.action);
  if(rows.length>10000) throw orderError("Impact preview exceeds the current tested limit of 10,000 orders; no publication was performed",422);
  const changed=rows.filter(row=>row.eligible&&JSON.stringify(row.currentResult)!==JSON.stringify(row.proposedResult));
  const summary={eligibleChanged:changed.length,publishedTripsRetained:rows.filter(row=>row.published).length,missingLocations:rows.filter(row=>row.eligible&&row.missing).length,inspected:rows.length,automaticReassignment:false};
  return {rows,summary,hash:coverageHash("impact",rows)};
}

async function validateCandidate(tx:CoverageTx,a:CoverageActor,draft:ZoneDraft) {
  await requireServingWarehouse(tx,a,draft.warehouseId);
  const heads=await tx.$queryRaw<{activeRevisionId:string|null}[]>`SELECT "activeRevisionId" FROM "DeliveryZone" WHERE "tenantId"=${a.tenantId}::uuid AND "companyId"=${a.companyId}::uuid AND id=${draft.zoneId}::uuid`;
  if(!heads[0]||heads[0].activeRevisionId!==draft.baseRevisionId) throw orderError("Published coverage changed; save a refreshed draft",409);
  if(draft.baseRevisionId){
    const previous=await tx.$queryRaw<{warehouseId:string}[]>`SELECT "warehouseId" FROM "DeliveryZoneRevision" WHERE id=${draft.baseRevisionId}::uuid AND "tenantId"=${a.tenantId}::uuid AND "companyId"=${a.companyId}::uuid`;
    if(!previous[0])throw orderError("Published coverage unavailable",409);
    await requireServingWarehouse(tx,a,previous[0].warehouseId);
  }
  if(draft.action==="retire") {
    const active=await tx.$queryRaw<{action:string;warehouseId:string}[]>`SELECT action,"warehouseId" FROM "DeliveryZoneRevision" WHERE id=${draft.baseRevisionId}::uuid AND "tenantId"=${a.tenantId}::uuid AND "companyId"=${a.companyId}::uuid`;
    if(active[0]?.action!=="publish") throw orderError("Zone is not currently published",409);
    await requireServingWarehouse(tx,a,active[0].warehouseId);
  }
  const boundary=await validateSpatialBoundary(spatialQuery(tx),draft.boundary);
  if(draft.action==="publish") {
    const conflicts=await findCoverageConflicts(spatialQuery(tx),a,draft.zoneId,boundary,draft.serviceTypes);
    if(conflicts.length) throw orderError("Resolve conflicting coverage before review or publication",409);
  }
  return {...draft,boundary};
}

export async function reviewCoverage(tx:CoverageTx,actor:OrderActor,body:unknown) {
  const a=await requireCoverageActor(tx,actor,"deliveryZone.read"),input=reviewCoverageSchema.parse(body),hash=coverageHash("review",input);
  try{await requireTenantBoundOrderCompanyAuthority(tx,actor,"deliveryZone.edit");}catch(e){if((e as {statusCode?:number}).statusCode!==403)throw e;await requireTenantBoundOrderCompanyAuthority(tx,actor,"deliveryZone.publish");}
  const replay=await coverageReceipt(tx,a,input.operationId,"review",hash); if(replay) return replay;
  const generation=await lockCoverageCatalog(tx,a),draft=await getDraft(tx,a,input.zoneId);
  if(draft.version!==input.expectedVersion) throw orderError("Draft changed; reload before review",409);
  const candidate=await validateCandidate(tx,a,draft),preview=await impact(tx,a,candidate),id=randomUUID();
  const basisHash=coverageHash("review-basis",{candidate,generation,impactHash:preview.hash});
  await tx.$executeRaw`INSERT INTO "DeliveryCoverageReview"(id,"tenantId","companyId","zoneId","draftVersion","baseRevisionId",generation,action,candidate,"basisHash",summary,"actorMembershipId","operationId") VALUES(${id}::uuid,${a.tenantId}::uuid,${a.companyId}::uuid,${draft.zoneId}::uuid,${draft.version},${draft.baseRevisionId}::uuid,${generation},${draft.action},${JSON.stringify(candidate)}::jsonb,${basisHash},${JSON.stringify(preview.summary)}::jsonb,${a.membershipId}::uuid,${input.operationId}::uuid)`;
  await tx.$executeRaw`INSERT INTO "DeliveryCoverageReviewItem"("reviewId","orderId","tenantId","companyId",basis,"currentResult","proposedResult") SELECT ${id}::uuid,x.id,${a.tenantId}::uuid,${a.companyId}::uuid,x.basis,x."currentResult",x."proposedResult" FROM jsonb_to_recordset(${JSON.stringify(preview.rows)}::jsonb) AS x(id uuid,basis jsonb,"currentResult" jsonb,"proposedResult" jsonb)`;
  const result={id,basisHash,generation,candidate,summary:preview.summary};
  await storeCoverageReceipt(tx,a,input.operationId,"review",hash,result);
  await coverageEvent(tx,a,draft.zoneId,input.operationId,"reviewed",{reviewId:id,draftVersion:draft.version,generation});
  return {result,replayed:false};
}

export async function publishCoverage(tx:CoverageTx,actor:OrderActor,body:unknown) {
  const a=await requireCoverageActor(tx,actor,"deliveryZone.publish"),input=publishCoverageSchema.parse(body),hash=coverageHash("publish",input);
  const replay=await coverageReceipt(tx,a,input.operationId,"publish",hash); if(replay) return replay;
  const generation=await lockCoverageCatalog(tx,a);
  const reviews=await tx.$queryRaw<{zoneId:string;draftVersion:number;generation:number;basisHash:string;candidate:ZoneDraft}[]>`SELECT "zoneId","draftVersion",generation,"basisHash",candidate FROM "DeliveryCoverageReview" WHERE id=${input.reviewId}::uuid AND "tenantId"=${a.tenantId}::uuid AND "companyId"=${a.companyId}::uuid`;
  const review=reviews[0];
  if(!review||review.basisHash!==input.basisHash||review.generation!==generation) throw orderError("Coverage review is stale or unavailable; review again",409);
  const draft=await getDraft(tx,a,review.zoneId);
  if(draft.version!==review.draftVersion) throw orderError("Draft changed after review; review again",409);
  const candidate=await validateCandidate(tx,a,draft),preview=await impact(tx,a,candidate);
  if(coverageHash("review-basis",{candidate,generation,impactHash:preview.hash})!==review.basisHash) throw orderError("Impact changed after review; review again",409);
  const id=randomUUID(),next=generation+1;
  await tx.$executeRaw`INSERT INTO "DeliveryZoneRevision"(id,"tenantId","companyId","zoneId",generation,action,name,"warehouseId","serviceTypes",geometry,"reviewId","operationId","actorMembershipId",reason) VALUES(${id}::uuid,${a.tenantId}::uuid,${a.companyId}::uuid,${draft.zoneId}::uuid,${next},${draft.action},${draft.name},${draft.warehouseId}::uuid,${draft.serviceTypes}::text[],ST_SetSRID(ST_GeomFromGeoJSON(${JSON.stringify(candidate.boundary)}::text),4326),${input.reviewId}::uuid,${input.operationId}::uuid,${a.membershipId}::uuid,${draft.reason})`;
  await tx.$executeRaw`UPDATE "DeliveryZone" SET "activeRevisionId"=${id}::uuid WHERE "tenantId"=${a.tenantId}::uuid AND "companyId"=${a.companyId}::uuid AND id=${draft.zoneId}::uuid`;
  await tx.$executeRaw`UPDATE "DeliveryCoverageCatalog" SET generation=${next},"updatedAt"=clock_timestamp() WHERE "tenantId"=${a.tenantId}::uuid AND "companyId"=${a.companyId}::uuid`;
  await tx.$executeRaw`UPDATE "DeliveryZoneDraft" SET "baseRevisionId"=${id}::uuid,version=version+1,"updatedAt"=clock_timestamp() WHERE "tenantId"=${a.tenantId}::uuid AND "companyId"=${a.companyId}::uuid AND "zoneId"=${draft.zoneId}::uuid`;
  const result={zoneId:draft.zoneId,revisionId:id,generation:next,action:draft.action,version:draft.version+1};
  await storeCoverageReceipt(tx,a,input.operationId,"publish",hash,result);
  await coverageEvent(tx,a,draft.zoneId,input.operationId,draft.action==="retire"?"retired":"published",{revisionId:id,reviewId:input.reviewId,generation:next});
  return {result,replayed:false};
}

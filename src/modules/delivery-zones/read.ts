import {z} from "zod";
import {hasCompanyScope,requireTenantBoundOrderCompanyAuthority} from "../orders-core/domain/company-authority";
import {orderError,type OrderActor} from "../orders-core/shared";
import {requireCoverageActor,requireServingWarehouse} from "./access";
import {getDraft,spatialQuery,type CoverageTx} from "./drafts";
import {validateSpatialBoundary,validateCoveragePoint,COVERAGE_SERVICES,CoverageGeometryError} from "./geometry";
import {findCoverageConflicts,matchDeliveryCoverage} from "./spatial-repository";
export async function coverageWorkspace(tx:CoverageTx,actor:OrderActor) {
 const a=await requireCoverageActor(tx,actor,"deliveryZone.read");
 const warehouses=await tx.warehouse.findMany({where:{tenantId:a.tenantId,id:{in:a.warehouseIds},type:"warehouse"},select:{id:true,name:true,latitude:true,longitude:true},orderBy:{id:"asc"},take:21});
 if(warehouses.length>20)throw orderError("Warehouse scope exceeds the supported bound",422);
 const zones=await tx.$queryRaw<Record<string,unknown>[]>`SELECT z.id,z."activeRevisionId",r.action AS "activeAction",r.name AS "activeName",r."warehouseId" AS "activeWarehouseId",r."serviceTypes" AS "activeServiceTypes",ST_AsGeoJSON(r.geometry)::jsonb AS "activeBoundary",d.version,d."baseRevisionId",d.action,d.name,d."warehouseId",d."serviceTypes",d.boundary,d.reason FROM "DeliveryZone" z LEFT JOIN "DeliveryZoneDraft" d ON d."zoneId"=z.id AND d."tenantId"=z."tenantId" AND d."companyId"=z."companyId" LEFT JOIN "DeliveryZoneRevision" r ON r.id=z."activeRevisionId" AND r."zoneId"=z.id AND r."tenantId"=z."tenantId" AND r."companyId"=z."companyId" WHERE z."tenantId"=${a.tenantId}::uuid AND z."companyId"=${a.companyId}::uuid ORDER BY z.id LIMIT 501`;
 if(zones.length>500)throw orderError("Coverage catalog exceeds the supported bound",422);
 const capabilities={edit:false,publish:false};
 for(const permission of ["edit","publish"] as const)try{await requireTenantBoundOrderCompanyAuthority(tx,actor,`deliveryZone.${permission}`);capabilities[permission]=true;}catch(e){if((e as {statusCode?:number}).statusCode!==403)throw e;}
 return {zones,warehouses,capabilities,services:[{value:"DOOR_TO_DOOR",label:"Door to door"},{value:"POINT_TO_DOOR",label:"Point to door"}],limits:{zones:500,components:16,rings:32,vertices:1024}};
}
export const testCoverageSchema=z.object({zoneId:z.uuid(),longitude:z.number(),latitude:z.number(),serviceType:z.enum(COVERAGE_SERVICES)}).strict();
export async function validateCoverageDraft(tx:CoverageTx,actor:OrderActor,body:unknown){
 const {zoneId}=z.object({zoneId:z.uuid()}).strict().parse(body),a=await requireCoverageActor(tx,actor,"deliveryZone.read");
 const draft=await getDraft(tx,a,zoneId);await requireServingWarehouse(tx,a,draft.warehouseId);
 try{
  const boundary=await validateSpatialBoundary(spatialQuery(tx),draft.boundary);
  const conflicts=draft.action==="retire"?[]:await findCoverageConflicts(spatialQuery(tx),a,zoneId,boundary,draft.serviceTypes);
  return {status:conflicts.length?"conflict":"valid",conflicts,draftVersion:draft.version};
 }catch(e){if(e instanceof CoverageGeometryError)return{status:"invalid_boundary",error:e.message,conflicts:[],draftVersion:draft.version};throw e;}
}
export async function testCoverage(tx:CoverageTx,actor:OrderActor,body:unknown) {
 const a=await requireCoverageActor(tx,actor,"deliveryZone.read"),input=testCoverageSchema.parse(body);
 validateCoveragePoint(input.longitude,input.latitude);
 const draft=await getDraft(tx,a,input.zoneId);await requireServingWarehouse(tx,a,draft.warehouseId);
 const live=await matchDeliveryCoverage(spatialQuery(tx),a,input);
 let boundary;
 try{boundary=await validateSpatialBoundary(spatialQuery(tx),draft.boundary);}catch(e){if(e instanceof CoverageGeometryError)return{status:"invalid_boundary",error:e.message,live,conflicts:[]};throw e;}
 const conflicts=draft.action==="retire"?[]:await findCoverageConflicts(spatialQuery(tx),a,input.zoneId,boundary,draft.serviceTypes);
 const selected=await tx.$queryRaw<{matched:boolean}[]>`SELECT ST_Covers(ST_SetSRID(ST_GeomFromGeoJSON(${JSON.stringify(boundary)}::text),4326),ST_SetSRID(ST_MakePoint(${input.longitude}::double precision,${input.latitude}::double precision),4326)) AS matched`;
 const matches=live.matches.filter(m=>m.zoneId!==input.zoneId);
 if(draft.action==="publish"&&draft.serviceTypes.includes(input.serviceType)&&selected[0].matched)matches.push({zoneId:input.zoneId,revisionId:"draft",name:draft.name,warehouseId:draft.warehouseId});
 return {status:matches.length===1?"matched":matches.length?"conflict":"outside_coverage",matches,conflicts,live,transportPath:{status:"not_evaluated"},dispatchEligibility:{status:"not_evaluated"}};
}

/** Counts are coverage metadata. Order references require separate, current shipment authority. */
export async function coverageReviewItems(tx:CoverageTx,actor:OrderActor,query:unknown) {
 const input=z.object({reviewId:z.uuid(),after:z.uuid().optional()}).strict().parse(query);
 const a=await requireCoverageActor(tx,actor,"deliveryZone.read");
 const reviews=await tx.$queryRaw<{id:string}[]>`SELECT id FROM "DeliveryCoverageReview" WHERE id=${input.reviewId}::uuid AND "tenantId"=${a.tenantId}::uuid AND "companyId"=${a.companyId}::uuid`;
 if(!reviews.length)throw orderError("Coverage review unavailable",404);
 let authorized=false;
 try{authorized=hasCompanyScope(await requireTenantBoundOrderCompanyAuthority(tx,actor,"shipment.view"));}catch(e){if((e as {statusCode?:number}).statusCode!==403)throw e;}
 if(!authorized)return {visible:false,items:[],next:null};
 const rows=await tx.$queryRaw<{orderId:string;reference:string;currentResult:{warehouseId:string}[];proposedResult:{warehouseId:string}[]}[]>`
 SELECT i."orderId",o."orderNumber"::text AS reference,i."currentResult",i."proposedResult"
 FROM "DeliveryCoverageReviewItem" i JOIN "Order" o ON o.id=i."orderId" AND o."tenantId"=i."tenantId" AND o."ownerOrgId"=i."companyId"
 WHERE i."reviewId"=${input.reviewId}::uuid AND i."tenantId"=${a.tenantId}::uuid AND i."companyId"=${a.companyId}::uuid
 AND i.basis->>'eligible'='true' AND i."currentResult"<>i."proposedResult"
 AND (${input.after??null}::uuid IS NULL OR i."orderId">${input.after??null}::uuid)
 ORDER BY i."orderId" LIMIT 21`;
 const items=rows.slice(0,20),ids=[...new Set(items.flatMap(row=>[...row.currentResult,...row.proposedResult].map(match=>match.warehouseId)))];
 const warehouses=await tx.warehouse.findMany({where:{tenantId:a.tenantId,id:{in:ids}},select:{id:true,name:true}});
 const label=(matches:{warehouseId:string}[])=>matches.length>1?"Conflicting coverage":matches.length===0?"Needs routing":warehouses.find(w=>w.id===matches[0].warehouseId)?.name??"Warehouse unavailable";
 return {visible:true,items:items.map(row=>({orderId:row.orderId,reference:row.reference,current:label(row.currentResult),proposed:label(row.proposedResult)})),next:rows.length>20?items[items.length-1].orderId:null};
}

export async function coverageHistory(tx:CoverageTx,actor:OrderActor,query:unknown){
 const input=z.object({zoneId:z.uuid(),before:z.coerce.number().int().positive().optional()}).strict().parse(query),a=await requireCoverageActor(tx,actor,"deliveryZone.read");
 const zone=await tx.$queryRaw<{id:string}[]>`SELECT id FROM "DeliveryZone" WHERE id=${input.zoneId}::uuid AND "tenantId"=${a.tenantId}::uuid AND "companyId"=${a.companyId}::uuid`;
 if(!zone.length)throw orderError("Coverage zone unavailable",404);
 const rows=await tx.$queryRaw<Record<string,unknown>[]>`SELECT id,generation,action,name,"warehouseId","serviceTypes",reason,"createdAt",ST_AsGeoJSON(geometry)::jsonb AS boundary FROM "DeliveryZoneRevision" WHERE "zoneId"=${input.zoneId}::uuid AND "tenantId"=${a.tenantId}::uuid AND "companyId"=${a.companyId}::uuid AND (${input.before??null}::integer IS NULL OR generation<${input.before??null}::integer) ORDER BY generation DESC LIMIT 21`;
 return {items:rows.slice(0,20),next:rows.length>20?rows[19].generation:null};
}

export async function coverageOperation(tx:CoverageTx,actor:OrderActor,query:unknown){
 const input=z.object({operationId:z.uuid()}).strict().parse(query),a=await requireCoverageActor(tx,actor,"deliveryZone.read");
 const rows=await tx.$queryRaw<{id:string;kind:string;result:unknown}[]>`SELECT id,kind,result FROM "DeliveryCoverageOperation" WHERE id=${input.operationId}::uuid AND "tenantId"=${a.tenantId}::uuid AND "companyId"=${a.companyId}::uuid AND "actorMembershipId"=${a.membershipId}::uuid`;
 if(!rows.length)throw orderError("Original coverage receipt unavailable; preserve the request for reconciliation",404);
 return {operationId:rows[0].id,kind:rows[0].kind,result:rows[0].result};
}

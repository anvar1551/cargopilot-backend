import {randomUUID} from "crypto";
import type {Prisma} from "@prisma/client";
import type {TripActor} from "../linehaul-core/access";
import {orderError} from "../orders-core/shared";
import {lockConnectionCatalog} from "./configuration";
import {requireConnectionInstalled} from "./access";
import {validateRouteSelection,routeSelectionSchema,type RouteSelectionInput} from "./preview";
type Tx=Prisma.TransactionClient;
type Entry={orderId:string;parcelId:string;loadSequence:number;unloadSequence:number};
export async function routeSelectionInstalled(tx:Tx){return(await tx.$queryRaw<{ok:boolean}[]>`SELECT to_regclass('"LinehaulRouteSelection"') IS NOT NULL AS ok`)[0]?.ok===true;}
export async function prepareDraftRoutes(tx:Tx,a:TripActor,tripId:string,version:number,warehouses:string[],entries:Entry[],raw:RouteSelectionInput[]|null){
 const installed=await routeSelectionInstalled(tx);
 if(raw&&!installed)await requireConnectionInstalled(tx);
 if(!installed)return[];
 const prior=await tx.$queryRaw<{id:string}[]>`SELECT id FROM "LinehaulRouteSelection" WHERE "tripId"=${tripId}::uuid AND "tenantId"=${a.tenantId}::uuid AND "companyId"=${a.companyId}::uuid AND "tripVersion"=${version} LIMIT 1`;
 if(!raw){if(prior.length)throw orderError("This draft contains reviewed route selections. Use a compatible planner and preserve or explicitly review them; a legacy save cannot discard them.",409);return[];}
 await lockConnectionCatalog(tx,{tenantId:a.tenantId!,companyId:a.companyId!});
 for(const id of [...new Set(raw.map(r=>r.orderId))].sort())await tx.$queryRaw`SELECT id FROM "Order" WHERE id=${id}::uuid AND "tenantId"=${a.tenantId}::uuid AND "ownerOrgId"=${a.companyId}::uuid FOR UPDATE`;
 const seen=new Set<string>(),prepared=[];
 for(const input of raw){const v=routeSelectionSchema.parse(input),r=await validateRouteSelection(tx,a,v),chosen=r.alternatives.find(path=>JSON.stringify(path.revisionIds)===JSON.stringify(v.selectedRevisionIds))!;
  const group=entries.filter(e=>e.orderId===v.orderId&&v.parcelIds.includes(e.parcelId));
  if(group.length!==v.parcelIds.length||group.some(e=>seen.has(e.parcelId)))throw orderError("Route selection must match exact unique draft parcels",409);for(const e of group)seen.add(e.parcelId);
  const from=group[0].loadSequence,to=group[0].unloadSequence,unload=warehouses[to-1];
  if(group.some(e=>e.loadSequence!==from||e.unloadSequence!==to)||warehouses[from-1]!==v.originWarehouseId)throw orderError("Each route selection needs one exact loading and unloading group",409);
  const target=chosen.warehouses.findIndex(w=>w.id===unload);if(target<1)throw orderError("Choose an unloading warehouse on the selected path, or review a different path",409);
  // A through parcel may remain onboard at intermediate truck stops. Check the
  // required path prefix appears in order; never manufacture unloading receipts.
  let at=from-1;for(const w of chosen.warehouses.slice(0,target+1)){while(at<to&&warehouses[at]!==w.id)at++;if(at>=to)throw orderError("Current truck stops no longer contain this selected path; review the selection",409);at++;}
  prepared.push({input:v,coverageDecisionId:r.coverage.decisionId,finalWarehouseId:r.coverage.finalWarehouse.id,nextUnloadWarehouseId:unload,parcels:r._internal.parcels});
 }
 // Existing selections cannot be dropped by omitting one group on a new save.
 const old=await tx.$queryRaw<{parcelId:string}[]>`SELECT p."parcelId" FROM "LinehaulRouteSelection" s JOIN "LinehaulRouteSelectionParcel" p ON p."selectionId"=s.id WHERE s."tripId"=${tripId}::uuid AND s."tenantId"=${a.tenantId}::uuid AND s."companyId"=${a.companyId}::uuid AND s."tripVersion"=${version}`;
 if(old.some(p=>entries.some(e=>e.parcelId===p.parcelId)&&!seen.has(p.parcelId)))throw orderError("Retained parcels must retain their route selection; check the route again",409);
 return prepared;
}
export async function storeDraftRoutes(tx:Tx,a:TripActor,tripId:string,tripVersion:number,operationId:string,prepared:Awaited<ReturnType<typeof prepareDraftRoutes>>){
 for(const p of prepared){const id=randomUUID(),v=p.input;
  await tx.$executeRaw`INSERT INTO "LinehaulRouteSelection"(id,"tenantId","companyId","tripId","tripVersion","orderId","coverageDecisionId","originWarehouseId","finalWarehouseId","nextUnloadWarehouseId","policyVersion","networkBasisHash","basisHash",basis,"operationId") VALUES(${id}::uuid,${a.tenantId}::uuid,${a.companyId}::uuid,${tripId}::uuid,${tripVersion},${v.orderId}::uuid,${p.coverageDecisionId}::uuid,${v.originWarehouseId}::uuid,${p.finalWarehouseId}::uuid,${p.nextUnloadWarehouseId}::uuid,1,${v.networkBasisHash},${v.basisHash},${JSON.stringify(v)}::jsonb,${operationId}::uuid)`;
  for(const [i,revisionId] of v.selectedRevisionIds.entries())await tx.$executeRaw`INSERT INTO "LinehaulRouteSelectionEdge"("selectionId","tenantId","companyId",sequence,"revisionId") VALUES(${id}::uuid,${a.tenantId}::uuid,${a.companyId}::uuid,${i+1},${revisionId}::uuid)`;
  for(const parcelId of v.parcelIds)await tx.$executeRaw`INSERT INTO "LinehaulRouteSelectionParcel"("selectionId","tripId","tenantId","companyId","orderId","parcelId","manifestParcelId") SELECT ${id}::uuid,${tripId}::uuid,${a.tenantId}::uuid,${a.companyId}::uuid,${v.orderId}::uuid,${parcelId}::uuid,m.id FROM "LinehaulManifestParcel" m WHERE m."tripId"=${tripId}::uuid AND m."tenantId"=${a.tenantId}::uuid AND m."companyId"=${a.companyId}::uuid AND m."orderId"=${v.orderId}::uuid AND m."parcelId"=${parcelId}::uuid AND m."removedAt" IS NULL`;
 }
}
export async function validatePublishedRoutes(tx:Tx,a:TripActor,tripId:string,version:number){
 if(!await routeSelectionInstalled(tx))return;
 const rows=await tx.$queryRaw<{basis:RouteSelectionInput}[]>`SELECT basis FROM "LinehaulRouteSelection" WHERE "tripId"=${tripId}::uuid AND "tenantId"=${a.tenantId}::uuid AND "companyId"=${a.companyId}::uuid AND "tripVersion"=${version} ORDER BY id`;
 if(!rows.length)return;await lockConnectionCatalog(tx,{tenantId:a.tenantId!,companyId:a.companyId!});
 for(const r of rows)await validateRouteSelection(tx,a,r.basis);
}
export async function lockRoutePublication(tx:Tx,a:TripActor,tripId:string,version:number){
 if(!await routeSelectionInstalled(tx))return;
 const exists=await tx.$queryRaw<{id:string}[]>`SELECT id FROM "LinehaulRouteSelection" WHERE "tripId"=${tripId}::uuid AND "tenantId"=${a.tenantId}::uuid AND "companyId"=${a.companyId}::uuid AND "tripVersion"=${version} LIMIT 1`;
 if(exists.length)await lockConnectionCatalog(tx,{tenantId:a.tenantId!,companyId:a.companyId!});
}
export async function readRouteSelections(tx:Tx,a:TripActor,tripId:string,version:number,status:string){
 if(a.profile!=="linehaul-planner.v1"||!await routeSelectionInstalled(tx))return[];
 const rows=await tx.$queryRaw<{id:string;orderId:string;originWarehouseId:string;finalWarehouseId:string;nextUnloadWarehouseId:string;basis:RouteSelectionInput}[]>`SELECT id,"orderId","originWarehouseId","finalWarehouseId","nextUnloadWarehouseId",basis FROM "LinehaulRouteSelection" WHERE "tripId"=${tripId}::uuid AND "tenantId"=${a.tenantId}::uuid AND "companyId"=${a.companyId}::uuid AND "tripVersion"=(SELECT max("tripVersion") FROM "LinehaulRouteSelection" WHERE "tripId"=${tripId}::uuid AND "tenantId"=${a.tenantId}::uuid AND "companyId"=${a.companyId}::uuid AND "tripVersion"<=${version}) ORDER BY id`;
 const warehouses=await tx.warehouse.findMany({where:{tenantId:a.tenantId!,id:{in:a.warehouseIds}},select:{id:true,name:true}}),labels=new Map(warehouses.map(w=>[w.id,w.name]));
 const result=[];for(const r of rows){const edges=await tx.$queryRaw<{fromWarehouseId:string;toWarehouseId:string}[]>`SELECT x."fromWarehouseId",x."toWarehouseId" FROM "LinehaulRouteSelectionEdge" e JOIN "WarehouseConnectionRevision" x ON x.id=e."revisionId" AND x."tenantId"=e."tenantId" AND x."companyId"=e."companyId" WHERE e."selectionId"=${r.id}::uuid AND e."tenantId"=${a.tenantId}::uuid AND e."companyId"=${a.companyId}::uuid ORDER BY e.sequence`;
  if(edges.some(e=>!labels.has(e.fromWarehouseId)||!labels.has(e.toWarehouseId))){result.push({restricted:true,needsReview:status==='draft',message:"Route provenance details are unavailable in your current scope."});continue;}
  let needsReview=false;if(status==='draft')try{await validateRouteSelection(tx,a,r.basis);}catch(e){if(![403,409].includes((e as {statusCode?:number}).statusCode??0))throw e;needsReview=true;}
  result.push({restricted:false,orderId:r.orderId,finalWarehouse:labels.get(r.finalWarehouseId),nextUnloadWarehouse:labels.get(r.nextUnloadWarehouseId),path:[edges[0].fromWarehouseId,...edges.map(e=>e.toWarehouseId)].map(id=>labels.get(id)!),needsReview,frozen:status!=='draft',selection:status==='draft'?r.basis:null});
 }return result;
}

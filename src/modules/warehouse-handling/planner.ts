import {randomUUID} from "node:crypto";
import {Prisma} from "@prisma/client";
import {orderError} from "../orders-core/shared";
import type {TripActor} from "../linehaul-core/access";
import {onwardInstalled,onwardLoad,lockOnwardAsset} from './onward-context';
import {movementRecord,validateMovementForPlanning} from './onward-movement';
import {canonicalHash} from '../orders-core/receiving/policy';
import type {RouteSelectionInput} from '../warehouse-connections/preview';
type Entry={orderId:string;parcelId:string;loadSequence:number;unloadSequence:number};
type Tx=Prisma.TransactionClient;
async function installed(tx:Tx){return(await tx.$queryRaw<{ok:boolean}[]>`SELECT to_regclass('"LinehaulPackedLoadSelection"') IS NOT NULL AS ok`)[0]?.ok===true;}
/** Caller has locked current authority/catalog/orders. Lock loads in stable order. */
export async function preparePackedPlanning(tx:Tx,a:TripActor,entries:Entry[],warehouses:string[],routeParcelIds:string[],onward?:{tripId:string;selections:{movementId:string;expectedVersion:number}[];publication?:boolean;routes?:RouteSelectionInput[]}){
 if(!await installed(tx))return[];
 const parcels=entries.map(e=>e.parcelId);if(!parcels.length)return[];
 const hints=await tx.$queryRaw<{loadId:string}[]>`SELECT DISTINCT "loadId" FROM "PackedLoadMember" WHERE "tenantId"=${a.tenantId}::uuid AND "companyId"=${a.companyId}::uuid AND "parcelId"=ANY(${parcels}::uuid[]) AND "removedAt" IS NULL ORDER BY "loadId"`;
 if(hints.length&&!routeParcelIds.length)throw orderError('Container cargo requires a compatible route-aware planner; retain its exact frozen manifest',409);
 const result:{loadId:string;revisionId:string;movementId?:string;movementVersion?:number}[]=[];
 const movementSchema=await onwardInstalled(tx);
 for(const {loadId} of hints){
  const hint=movementSchema?await onwardLoad(tx,a,loadId):null;
  if(hint)await lockOnwardAsset(tx,a,hint);
  const load=(await tx.$queryRaw<{id:string;revisionId:string|null;status:string;originWarehouseId:string;nextUnloadWarehouseId:string}[]>`SELECT id,"revisionId",status,"originWarehouseId","nextUnloadWarehouseId" FROM "PackedLoad" WHERE id=${loadId}::uuid AND "tenantId"=${a.tenantId}::uuid AND "companyId"=${a.companyId}::uuid FOR UPDATE`)[0];
  if(!load||load.status!=='closed'||!load.revisionId)throw orderError('Finish packing and close the exact container before planning it',409);
  const live=movementSchema?await tx.$queryRaw<{id:string;version:number}[]>`SELECT id,version FROM "PackedLoadMovement" WHERE "tenantId"=${a.tenantId}::uuid AND "companyId"=${a.companyId}::uuid AND "loadId"=${load.id}::uuid AND status IN ('prepared','draft','published')`:[];
  const movement=onward?.selections.find(s=>live.some(m=>m.id===s.movementId));
  if(live.length&&!movement)throw orderError('This bag requires its exact onward movement and a compatible planner. Original endpoints were not changed.',409);
  if(movement){
   const m=await movementRecord(tx,a,movement.movementId,true);if(m.version!==movement.expectedVersion)throw orderError('The onward movement changed. Review its current reservation.',409);
   const validated=await validateMovementForPlanning(tx,a,m,onward!.tripId,!!onward?.publication);
   if(onward?.routes&&validated.routes.some(r=>!onward.routes!.some(s=>s.orderId===r.orderId&&s.originWarehouseId===r.originWarehouseId&&canonicalHash(s.selectedRevisionIds)===canonicalHash(r.selectedRevisionIds)&&r.parcelIds.every(id=>s.parcelIds.includes(id)))))throw orderError('The chosen planner path differs from the reviewed movement. Review that exact route before saving.',409);
   const selected=entries.filter(e=>validated.members.some(p=>p.parcelId===e.parcelId&&p.orderId===e.orderId));
   if(selected.length!==validated.members.length||selected.some(e=>!routeParcelIds.includes(e.parcelId)||warehouses[e.loadSequence-1]!==m.originWarehouseId||warehouses[e.unloadSequence-1]!==m.nextUnloadWarehouseId)||new Set(selected.map(e=>e.loadSequence+':'+e.unloadSequence)).size!==1)throw orderError('An onward movement must retain its whole exact manifest and one loading/unloading stop.',409);
   result.push({loadId,revisionId:m.revisionId,movementId:m.id,movementVersion:m.version});continue;
  }
  if(!a.warehouseIds.includes(load.originWarehouseId)||!a.warehouseIds.includes(load.nextUnloadWarehouseId))throw orderError('Container unavailable in your current warehouse scope',403);
  const members=await tx.$queryRaw<{parcelId:string;orderId:string}[]>`SELECT "parcelId","orderId" FROM "PackedLoadRevisionParcel" WHERE "revisionId"=${load.revisionId}::uuid AND "tenantId"=${a.tenantId}::uuid AND "companyId"=${a.companyId}::uuid ORDER BY "parcelId"`;
  const selected=entries.filter(e=>members.some(m=>m.parcelId===e.parcelId&&m.orderId===e.orderId));
  if(!members.length||selected.length!==members.length||members.some(m=>!routeParcelIds.includes(m.parcelId))||selected.some(e=>warehouses[e.loadSequence-1]!==load.originWarehouseId||warehouses[e.unloadSequence-1]!==load.nextUnloadWarehouseId)||new Set(selected.map(e=>e.loadSequence+':'+e.unloadSequence)).size!==1)throw orderError('A closed container must remain whole with one exact loading and unloading stop',409);
  result.push({loadId,revisionId:load.revisionId});
 }
 if(onward?.selections.some(s=>!result.some(r=>r.movementId===s.movementId)))throw orderError('Every selected onward movement must match an exact included bag.',409);
 return result;
}
export async function storePackedPlanning(tx:Tx,a:TripActor,tripId:string,version:number,operationId:string,loads:{loadId:string;revisionId:string;movementId?:string;movementVersion?:number}[]){
 const schema=await onwardInstalled(tx);
 if(schema){
  const previous=await tx.$queryRaw<{id:string;loadId:string;version:number}[]>`SELECT id,"loadId",version FROM "PackedLoadMovement" WHERE "tripId"=${tripId}::uuid AND "tenantId"=${a.tenantId}::uuid AND "companyId"=${a.companyId}::uuid AND status='draft' ORDER BY "loadId"`;
  for(const m of previous.filter(m=>!loads.some(l=>l.movementId===m.id))){await onwardLoad(tx,a,m.loadId,true);await tx.$executeRaw`UPDATE "PackedLoadMovement" SET status='cancelled',version=version+1 WHERE id=${m.id}::uuid`;}
 }
 for(const load of loads){
  if(load.movementId){const m=await movementRecord(tx,a,load.movementId,true);if(m.status==='prepared'){await tx.$executeRaw`UPDATE "PackedLoadMovement" SET status='draft',"tripId"=${tripId}::uuid,version=version+1 WHERE id=${m.id}::uuid`;load.movementVersion=m.version+1;}
   await tx.$executeRaw`INSERT INTO "LinehaulPackedLoadSelection"(id,"tenantId","companyId","tripId","tripVersion","loadId","revisionId","movementId","movementVersion","operationId") VALUES(${randomUUID()}::uuid,${a.tenantId}::uuid,${a.companyId}::uuid,${tripId}::uuid,${version},${load.loadId}::uuid,${load.revisionId}::uuid,${load.movementId}::uuid,${load.movementVersion},${operationId}::uuid)`;
  }else await tx.$executeRaw`INSERT INTO "LinehaulPackedLoadSelection"(id,"tenantId","companyId","tripId","tripVersion","loadId","revisionId","operationId") VALUES(${randomUUID()}::uuid,${a.tenantId}::uuid,${a.companyId}::uuid,${tripId}::uuid,${version},${load.loadId}::uuid,${load.revisionId}::uuid,${operationId}::uuid)`;
 }
}
export async function validatePackedPublication(tx:Tx,a:TripActor,tripId:string,version:number,entries:Entry[],warehouses:string[]){
 if(!await installed(tx))return;
 const schema=await onwardInstalled(tx);
 const previous=await tx.$queryRaw<{loadId:string;revisionId:string;movementId?:string;movementVersion?:number}[]>`SELECT "loadId","revisionId" ${schema?Prisma.sql`,"movementId","movementVersion"`:Prisma.empty} FROM "LinehaulPackedLoadSelection" WHERE "tenantId"=${a.tenantId}::uuid AND "companyId"=${a.companyId}::uuid AND "tripId"=${tripId}::uuid AND "tripVersion"=${version} ORDER BY "loadId"`;
 const selected=previous.filter(p=>p.movementId).map(p=>({movementId:p.movementId!,expectedVersion:p.movementVersion!}));
 const current=await preparePackedPlanning(tx,a,entries,warehouses,previous.length?entries.map(e=>e.parcelId):[],selected.length?{tripId,selections:selected,publication:true}:undefined);
 // Null additive columns do not change legacy snapshot identity.
 for(const p of previous){if(!p.movementId){delete p.movementId;delete p.movementVersion;}}
 if(JSON.stringify(current)!==JSON.stringify(previous))throw orderError('Container membership or closed revision changed; review the saved draft before publication',409);
}

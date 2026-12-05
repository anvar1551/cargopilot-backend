import {randomUUID} from 'node:crypto';
import {z} from 'zod';
import {Prisma} from '@prisma/client';
import {canonicalHash,uuid} from '../orders-core/receiving/policy';
import {orderError,type OrderActor} from '../orders-core/shared';
import {evaluateRoute,validateRouteSelection,type RouteSelectionInput} from '../warehouse-connections/preview';
import {lockConnectionCatalog} from '../warehouse-connections/configuration';
import {handlingOriginal,handlingReceipt,type HandlingTx} from './operations';
import {sealVerificationProblem,type Closure} from './policy';
import {ONWARD_CONTRACT,PHYSICAL_EVIDENCE_MS,requireOnward,onwardActor,onwardLoad,onwardMembers,lockOnwardOrders,lockOnwardAsset,assertWholeAtWarehouse,assertNoLiveMovement} from './onward-context';

const identity=z.object({contract:z.literal(ONWARD_CONTRACT),operationId:uuid});
const review=identity.extend({loadId:uuid,expectedVersion:z.number().int().min(0),warehouseId:uuid,nextUnloadWarehouseId:uuid,movementId:uuid.optional(),expectedMovementVersion:z.number().int().min(0).optional(),physicallyPresent:z.literal(true),observedSeal:z.string().trim().min(1).max(100),condition:z.literal('intact'),choices:z.array(z.object({orderId:uuid,revisionIds:z.array(uuid).min(1).max(19)})).max(250).default([])}).strict();
const prepare=identity.extend({movementId:uuid,reviewId:uuid,basisHash:z.string().regex(/^[a-f0-9]{64}$/)}).strict();
const cancel=identity.extend({movementId:uuid,expectedVersion:z.number().int().min(0),warehouseId:uuid,reason:z.string().trim().min(10).max(500)}).strict();
export type Movement={id:string;loadId:string;revisionId:string;reviewId:string;originWarehouseId:string;nextUnloadWarehouseId:string;status:string;version:number;tripId:string|null};
type ReviewBasis={loadVersion:number;revisionId:string;members:Awaited<ReturnType<typeof onwardMembers>>;routes:RouteSelectionInput[];observedSeal:string;condition:'intact'};
export async function movementRecord(tx:HandlingTx,a:OrderActor,id:string,lock=false){
 const rows=await tx.$queryRaw<Movement[]>`SELECT id,"loadId","revisionId","reviewId","originWarehouseId","nextUnloadWarehouseId",status,version,"tripId" FROM "PackedLoadMovement" WHERE id=${id}::uuid AND "tenantId"=${a.tenantId}::uuid AND "companyId"=${a.companyId}::uuid ${lock?Prisma.sql`FOR UPDATE`:Prisma.empty}`;
 if(!rows[0])throw orderError('Movement unavailable in this context',404);return rows[0];
}
async function continuationBasis(tx:HandlingTx,a:Awaited<ReturnType<typeof onwardActor>>,v:z.infer<typeof review>){
 if(!a.warehouseIds.includes(v.nextUnloadWarehouseId)||v.warehouseId===v.nextUnloadWarehouseId)throw orderError('Choose a different authorized next unloading warehouse',403);
 const load=await onwardLoad(tx,a,v.loadId),members=await onwardMembers(tx,a,load);
 if(load.version!==v.expectedVersion)throw orderError('Container changed. Review its current manifest.',409);
 assertWholeAtWarehouse(load,members,v.warehouseId);
 if(v.movementId){const m=await movementRecord(tx,a,v.movementId,true);if(m.loadId!==load.id||m.originWarehouseId!==v.warehouseId||m.nextUnloadWarehouseId!==v.nextUnloadWarehouseId||m.version!==v.expectedMovementVersion||!['prepared','draft'].includes(m.status))throw orderError('Exact current prepared movement required for a new physical review',409);}
 await assertNoLiveMovement(tx,a,load.id,v.movementId);
 const revision=(await tx.$queryRaw<{closureMethod:string;sealNumber:string|null;parcelCount:number}[]>`SELECT "closureMethod","sealNumber","parcelCount" FROM "PackedLoadRevision" WHERE id=${load.revisionId}::uuid AND "loadId"=${load.id}::uuid AND "tenantId"=${a.tenantId}::uuid AND "companyId"=${a.companyId}::uuid`)[0];
 if(!revision||revision.parcelCount!==members.length)throw orderError('Exact frozen manifest unavailable',409);
 const sealProblem=sealVerificationProblem({closureMethod:revision.closureMethod,sealNumber:revision.sealNumber} as Closure,{sealNumber:v.observedSeal,intact:v.condition==='intact'});
 if(sealProblem)throw orderError(sealProblem,409);
 // Explicit eligibility for existing received bags. No invented historical movement.
 const received=await tx.$queryRaw<{parcelId:string}[]>`
 SELECT DISTINCT m."parcelId" FROM "LinehaulPackedLoadSelection" x
 JOIN "LinehaulManifestParcel" m ON m."tripId"=x."tripId" AND m."tenantId"=x."tenantId" AND m."companyId"=x."companyId" AND m."unloadedOperationId" IS NOT NULL AND m."removedAt" IS NULL
 JOIN "LinehaulTripStop" s ON s.id=m."unloadStopId" AND s."tripId"=m."tripId" AND s."warehouseId"=${v.warehouseId}::uuid
 WHERE x."loadId"=${load.id}::uuid AND x."revisionId"=${load.revisionId}::uuid AND x."tenantId"=${a.tenantId}::uuid AND x."companyId"=${a.companyId}::uuid AND m."parcelId"=ANY(${members.map(m=>m.parcelId)}::uuid[])`;
 if(members.some(m=>!received.some(r=>r.parcelId===m.parcelId)))throw orderError('Every exact member needs a confirmed incoming warehouse handover before onward continuation.',409);
 const routes:RouteSelectionInput[]=[];
 for(const orderId of [...new Set(members.map(m=>m.orderId))].sort()){
  const selected=v.choices.filter(c=>c.orderId===orderId);if(selected.length>1)throw orderError('Choose one explicit path per shipment',400);
  const r=await evaluateRoute(tx,a,{orderId,parcelIds:members.filter(m=>m.orderId===orderId).map(m=>m.parcelId),originWarehouseId:v.warehouseId,...(selected[0]?{selectedRevisionIds:selected[0].revisionIds}:{})});
  if(r.status!=='available'||!('selection' in r)||!r.selection||r.operational.status!=='ready')throw orderError('A member needs routing, an explicit alternative choice or resolution of its operational blockers before continuation.',409);
  const path=r.alternatives.find(p=>JSON.stringify(p.revisionIds)===JSON.stringify(r.selection!.selectedRevisionIds));
  if(!path?.warehouses.slice(1).some(w=>w.id===v.nextUnloadWarehouseId))throw orderError('Every member must have a compatible path to this next unload.',409);
  routes.push(r.selection);
 }
 const basis:ReviewBasis={loadVersion:load.version,revisionId:load.revisionId!,members,routes,observedSeal:v.observedSeal,condition:v.condition};return{load,members,basis,hash:canonicalHash(basis)};
}
export async function mutateMovement(tx:HandlingTx,requested:OrderActor,kind:'review'|'prepare'|'cancel',raw:unknown){
 if(kind==='review'){
  const v=review.parse(raw),a=await onwardActor(tx,requested,v.warehouseId,'dispatch'),original=await handlingOriginal(tx,a,'movement-review',v);if(original.result)return original.result;
  await requireOnward(tx);await lockConnectionCatalog(tx,{tenantId:a.tenantId!,companyId:a.companyId!});
  const hint=await onwardLoad(tx,a,v.loadId);await lockOnwardOrders(tx,a,await onwardMembers(tx,a,hint));await lockOnwardAsset(tx,a,hint);await onwardLoad(tx,a,v.loadId,true);
  const s=await continuationBasis(tx,a,v),reviewId=randomUUID();
  await tx.$executeRaw`INSERT INTO "PackedLoadMovementReview"(id,"tenantId","companyId","loadId","revisionId","warehouseId","nextUnloadWarehouseId","actorMembershipId","basisHash",basis,"operationId") VALUES(${reviewId}::uuid,${a.tenantId}::uuid,${a.companyId}::uuid,${v.loadId}::uuid,${s.load.revisionId}::uuid,${v.warehouseId}::uuid,${v.nextUnloadWarehouseId}::uuid,${a.companyMembershipId}::uuid,${s.hash},${JSON.stringify({...s.basis,input:v})}::jsonb,${v.operationId}::uuid)`;
  return handlingReceipt(tx,a,'movement-review',v,original.hash,{reviewId,basisHash:s.hash,loadId:v.loadId,parcels:s.members.length,expiresAt:new Date(Date.now()+PHYSICAL_EVIDENCE_MS).toISOString(),custodyChanged:false},v.loadId);
 }
 if(kind==='prepare'){
  const v=prepare.parse(raw);if(!requested.tenantId||!requested.companyId)throw orderError('Current company required',403);await requireOnward(tx);
  const r=(await tx.$queryRaw<{warehouseId:string;actorMembershipId:string;basisHash:string;basis:ReviewBasis&{input:z.infer<typeof review>};createdAt:Date}[]>`SELECT "warehouseId","actorMembershipId","basisHash",basis,"createdAt" FROM "PackedLoadMovementReview" WHERE id=${v.reviewId}::uuid AND "tenantId"=${requested.tenantId}::uuid AND "companyId"=${requested.companyId}::uuid`)[0];
  if(!r)throw orderError('Reviewed continuation unavailable',404);
  const a=await onwardActor(tx,requested,r.warehouseId,'dispatch'),original=await handlingOriginal(tx,a,'movement-prepare',v);if(original.result)return original.result;
  if(r.basis.input.movementId||r.actorMembershipId!==a.companyMembershipId||r.basisHash!==v.basisHash||Date.now()-r.createdAt.getTime()>PHYSICAL_EVIDENCE_MS)throw orderError('Review current physical presence and seal again before preparation.',409);
  await lockConnectionCatalog(tx,{tenantId:a.tenantId!,companyId:a.companyId!});const hint=await onwardLoad(tx,a,r.basis.input.loadId);await lockOnwardOrders(tx,a,await onwardMembers(tx,a,hint));await lockOnwardAsset(tx,a,hint);await onwardLoad(tx,a,hint.id,true);
  const s=await continuationBasis(tx,a,r.basis.input);if(s.hash!==r.basisHash)throw orderError('Custody, route, seal or manifest basis changed. Review again.',409);
  await tx.$executeRaw`INSERT INTO "PackedLoadMovement"(id,"tenantId","companyId","loadId","revisionId","reviewId","originWarehouseId","nextUnloadWarehouseId") VALUES(${v.movementId}::uuid,${a.tenantId}::uuid,${a.companyId}::uuid,${hint.id}::uuid,${hint.revisionId}::uuid,${v.reviewId}::uuid,${r.warehouseId}::uuid,${r.basis.input.nextUnloadWarehouseId}::uuid)`;
  return handlingReceipt(tx,a,'movement-prepare',v,original.hash,{movementId:v.movementId,loadId:hint.id,version:0,status:'prepared',custodyChanged:false},hint.id);
 }
 const v=cancel.parse(raw),a=await onwardActor(tx,requested,v.warehouseId,'dispatch'),original=await handlingOriginal(tx,a,'movement-cancel',v);if(original.result)return original.result;await requireOnward(tx);
 const hint=await movementRecord(tx,a,v.movementId);if(hint.originWarehouseId!==v.warehouseId)throw orderError('Movement outside this current warehouse',403);
 const l=await onwardLoad(tx,a,hint.loadId);await lockOnwardOrders(tx,a,await onwardMembers(tx,a,l));await lockOnwardAsset(tx,a,l);await onwardLoad(tx,a,l.id,true);const m=await movementRecord(tx,a,hint.id,true);
 if(m.version!==v.expectedVersion||m.status!=='prepared'||m.tripId)throw orderError('Only an unused prepared movement can be cancelled here. Withdraw its unused trip or reconcile the original handover first.',409);
 await tx.$executeRaw`UPDATE "PackedLoadMovement" SET status='cancelled',version=version+1 WHERE id=${m.id}::uuid`;
 return handlingReceipt(tx,a,'movement-cancel',v,original.hash,{movementId:m.id,status:'cancelled',version:m.version+1,custodyChanged:false},l.id);
}

export async function validateMovementForPlanning(tx:HandlingTx,a:OrderActor&{warehouseIds:string[]},movement:Movement,tripId:string,publication=false){
 if(!a.warehouseIds.includes(movement.originWarehouseId)||!a.warehouseIds.includes(movement.nextUnloadWarehouseId))throw orderError('Movement unavailable in this current warehouse scope',403);
 if(movement.tripId&&movement.tripId!==tripId||!['prepared','draft'].includes(movement.status))throw orderError('Movement already allocated or no longer available',409);
 const l=await onwardLoad(tx,a,movement.loadId),members=await onwardMembers(tx,a,l);assertWholeAtWarehouse(l,members,movement.originWarehouseId);await assertNoLiveMovement(tx,a,l.id,movement.id);
 if(l.revisionId!==movement.revisionId)throw orderError('Frozen manifest changed',409);
 const r=(await tx.$queryRaw<{basis:ReviewBasis;createdAt:Date;actorMembershipId:string}[]>`SELECT basis,"createdAt","actorMembershipId" FROM "PackedLoadMovementReview" WHERE (id=${movement.reviewId}::uuid OR basis->'input'->>'movementId'=${movement.id}) AND "loadId"=${l.id}::uuid AND "revisionId"=${movement.revisionId}::uuid AND "warehouseId"=${movement.originWarehouseId}::uuid AND "nextUnloadWarehouseId"=${movement.nextUnloadWarehouseId}::uuid AND "tenantId"=${a.tenantId}::uuid AND "companyId"=${a.companyId}::uuid ORDER BY "createdAt" DESC,id DESC LIMIT 1`)[0];
 if(!r||publication&&Date.now()-r.createdAt.getTime()>PHYSICAL_EVIDENCE_MS)throw orderError('Refresh current warehouse presence and seal evidence before publication.',409);
 if(r.basis.loadVersion!==l.version||canonicalHash(r.basis.members)!==canonicalHash(members))throw orderError('The physical review no longer matches current exact custody. Review again.',409);
 const signer=await tx.companyMembership.findFirst({where:{id:r.actorMembershipId,tenantId:a.tenantId!,companyId:a.companyId!,status:'active'},select:{id:true,userId:true,tenantMembershipId:true}});
 if(!signer?.tenantMembershipId)throw orderError('The physical reviewer no longer has current authority',403);
 await onwardActor(tx,{id:signer.userId,tenantId:a.tenantId,companyId:a.companyId,tenantMembershipId:signer.tenantMembershipId,companyMembershipId:signer.id,membershipId:signer.id},movement.originWarehouseId,'dispatch');
 for(const route of r.basis.routes)await validateRouteSelection(tx,a,route);
 return{load:l,members,routes:r.basis.routes};
}

/** Scoped advisory alternatives; does not create a review, reservation or custody event. */
export async function continuationOptions(tx:HandlingTx,requested:OrderActor,raw:unknown){
 const q=z.object({loadId:uuid,warehouseId:uuid}).strict().parse(raw),a=await onwardActor(tx,requested,q.warehouseId,'dispatch');await requireOnward(tx);
 const load=await onwardLoad(tx,a,q.loadId),members=await onwardMembers(tx,a,load);assertWholeAtWarehouse(load,members,q.warehouseId);
 const shipments=[];
 for(const orderId of [...new Set(members.map(m=>m.orderId))].sort()){
  const r=await evaluateRoute(tx,a,{orderId,parcelIds:members.filter(m=>m.orderId===orderId).map(m=>m.parcelId),originWarehouseId:q.warehouseId});
  shipments.push({orderId,parcelCodes:members.filter(m=>m.orderId===orderId).map(m=>m.parcelCode),status:r.status,alternatives:'alternatives' in r?r.alternatives:[]});
 }
 return{contract:ONWARD_CONTRACT,shipments};
}

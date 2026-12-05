import {mutatePackedLoad} from './packing';
import {randomUUID} from 'node:crypto';
import {z} from 'zod';
import {uuid} from '../orders-core/receiving/policy';
import {orderError,type OrderActor} from '../orders-core/shared';
import {applyHandlingOpeningCases,incidentsFor} from '../orders-core/receiving/service';
import {handlingOriginal,handlingReceipt,type HandlingTx} from './operations';
import {ONWARD_CONTRACT,requireOnward,onwardActor,onwardLoad,onwardMembers,lockOnwardOrders,lockOnwardAsset,assertWholeAtWarehouse,assertNoLiveMovement} from './onward-context';

const identity=z.object({contract:z.literal(ONWARD_CONTRACT),operationId:uuid});
const start=identity.extend({openingId:uuid,loadId:uuid,warehouseId:uuid,expectedVersion:z.number().int().min(0),bagPhysicallyPresent:z.literal(true),reason:z.string().trim().min(10).max(500)}).strict();
const observation=identity.extend({openingId:uuid,expectedVersion:z.number().int().min(0),barcode:z.string().trim().min(1).max(120),found:z.boolean(),damaged:z.boolean(),placement:z.enum(['inside-load','removed-at-receiving-area','not-found']),notes:z.string().trim().max(500),evidenceIds:z.array(uuid).max(5).default([]),caseSetup:z.object({ownerMembershipId:uuid,fallbackMembershipId:uuid,followUpAt:z.string().datetime(),reason:z.string().trim().min(10).max(500)}).nullable().default(null)}).strict();
const release=identity.extend({openingId:uuid,expectedVersion:z.number().int().min(0),assetPhysicallyEmpty:z.literal(true),reserveReplacement:z.object({loadId:uuid,nextUnloadWarehouseId:uuid}).strict().optional()}).strict();
type Opening={id:string;loadId:string;revisionId:string;warehouseId:string;status:string;version:number};
export async function openingContext(tx:HandlingTx,requested:OrderActor,id:string){
 if(!requested.tenantId||!requested.companyId)throw orderError('Current company required',403);await requireOnward(tx);
 const h=(await tx.$queryRaw<Opening[]>`SELECT id,"loadId","revisionId","warehouseId",status,version FROM "PackedLoadOpening" WHERE id=${id}::uuid AND "tenantId"=${requested.tenantId}::uuid AND "companyId"=${requested.companyId}::uuid`)[0];
 if(!h)throw orderError('Opening unavailable in this context',404);
 const a=await onwardActor(tx,requested,h.warehouseId,'inspect'),load=await onwardLoad(tx,a,h.loadId);
 if(load.revisionId!==h.revisionId)throw orderError('The original opening manifest changed',409);
 const members=await onwardMembers(tx,a,load);return{a,h,load,members};
}
async function latestObservations(tx:HandlingTx,a:OrderActor,id:string){
 return tx.$queryRaw<{id:string;parcelId:string;orderId:string;found:boolean;damaged:boolean;placement:string;notes:string;evidenceIds:string[];version:number;createdAt:Date}[]>`SELECT DISTINCT ON("parcelId") id,"parcelId","orderId",found,damaged,placement,notes,"evidenceIds",version,"createdAt" FROM "PackedLoadOpeningObservation" WHERE "openingId"=${id}::uuid AND "tenantId"=${a.tenantId}::uuid AND "companyId"=${a.companyId}::uuid ORDER BY "parcelId",version DESC`;
}
export async function readOpening(tx:HandlingTx,requested:OrderActor,raw:unknown){
 const q=z.object({openingId:uuid,after:uuid.optional(),limit:z.coerce.number().int().min(1).max(50).default(25)}).strict().parse(raw),c=await openingContext(tx,requested,q.openingId),observations=await latestObservations(tx,c.a,c.h.id);
 const page=c.members.filter(m=>!q.after||m.parcelId>q.after).slice(0,q.limit+1);
 const cases=(await Promise.all([...new Set(c.members.map(m=>m.orderId))].map(id=>incidentsFor(tx,c.a,id)))).flat().filter(i=>i.warehouseId===c.h.warehouseId&&c.members.some(m=>m.parcelId===i.parcelId));
 const responsibleIds=[...new Set(cases.flatMap(i=>[i.ownerMembershipId,i.fallbackMembershipId]).filter((id):id is string=>!!id))];
 const responsible=await tx.companyMembership.findMany({where:{id:{in:responsibleIds},tenantId:c.a.tenantId!,companyId:c.a.companyId!},select:{id:true,user:{select:{name:true}}}});
 const replacements=await tx.$queryRaw<{barcode:string;status:string;parcelCodes:string[]}[]>`SELECT l.barcode,l.status,array_agg(p."parcelCode" ORDER BY p."parcelCode") AS "parcelCodes" FROM "PackedLoadParcelLineage" x JOIN "PackedLoad" l ON l.id=x."targetLoadId" AND l."tenantId"=x."tenantId" AND l."companyId"=x."companyId" JOIN "Parcel" p ON p.id=x."parcelId" AND p."orderId"=x."orderId" WHERE x."sourceOpeningId"=${c.h.id}::uuid AND x."tenantId"=${c.a.tenantId}::uuid AND x."companyId"=${c.a.companyId}::uuid AND l."originWarehouseId"=ANY(${c.a.warehouseIds}::uuid[]) AND l."nextUnloadWarehouseId"=ANY(${c.a.warehouseIds}::uuid[]) GROUP BY l.id,l.barcode,l.status ORDER BY l.id LIMIT 250`;
 const reservedReplacement=(await tx.$queryRaw<{id:string;barcode:string;status:string}[]>`SELECT l.id,l.barcode,l.status FROM "HandlingOperation" o JOIN "PackedLoad" l ON l.id=NULLIF(o.result->>'loadId','')::uuid AND l."tenantId"=o."tenantId" AND l."companyId"=o."companyId" WHERE o."tenantId"=${c.a.tenantId}::uuid AND o."companyId"=${c.a.companyId}::uuid AND o.kind='create' AND o.intent->>'assetReleaseOpeningId'=${c.h.id} AND l."originWarehouseId"=ANY(${c.a.warehouseIds}::uuid[]) AND l."nextUnloadWarehouseId"=ANY(${c.a.warehouseIds}::uuid[]) ORDER BY o."createdAt" DESC LIMIT 1`)[0]??null;
 return{contract:ONWARD_CONTRACT,replacements,reservedReplacement,opening:c.h,load:{id:c.load.id,barcode:c.load.barcode,kind:c.load.kind,status:c.load.status,hasReusableAsset:!!c.load.assetId},items:page.slice(0,q.limit).map(m=>({parcelId:m.parcelId,parcelCode:m.parcelCode,orderId:m.orderId,removed:!!m.removedAt,atThisWarehouse:m.warehouseId===c.h.warehouseId&&!m.holderMembershipId,dispatchHeld:m.dispatchHeld,observation:observations.find(o=>o.parcelId===m.parcelId)??null,incidents:cases.filter(i=>i.parcelId===m.parcelId).map(i=>({id:i.id,kind:i.kind,status:i.status,followUpAt:i.followUpAt,dispatchHold:i.dispatchHold,owner:responsible.find(m=>m.id===i.ownerMembershipId)?.user.name??null,fallback:responsible.find(m=>m.id===i.fallbackMembershipId)?.user.name??null}))})),totals:{expected:c.members.length,observed:observations.length,found:observations.filter(o=>o.found).length,missing:observations.filter(o=>!o.found).length,damaged:observations.filter(o=>o.damaged).length,remainingMembers:c.members.filter(m=>!m.removedAt).length},nextCursor:page.length>q.limit?page[q.limit-1].parcelId:null};
}
export async function mutateOpening(tx:HandlingTx,requested:OrderActor,kind:'start'|'observe'|'release',raw:unknown){
 if(kind==='start'){
  const v=start.parse(raw),a=await onwardActor(tx,requested,v.warehouseId,'inspect'),original=await handlingOriginal(tx,a,'opening-start',v);if(original.result)return original.result;await requireOnward(tx);
  const hint=await onwardLoad(tx,a,v.loadId);await lockOnwardOrders(tx,a,await onwardMembers(tx,a,hint));await lockOnwardAsset(tx,a,hint);
  const l=await onwardLoad(tx,a,hint.id,true),members=await onwardMembers(tx,a,l);
  if(l.version!==v.expectedVersion||!['closed','opened'].includes(l.status))throw orderError('Container changed or is no longer eligible for opening',409);
  assertWholeAtWarehouse(l,members,v.warehouseId,{holds:false,active:false});await assertNoLiveMovement(tx,a,l.id);
  const prior=(await tx.$queryRaw<{id:string}[]>`SELECT id FROM "PackedLoadOpening" WHERE "loadId"=${l.id}::uuid AND "tenantId"=${a.tenantId}::uuid AND "companyId"=${a.companyId}::uuid`)[0];
  if(prior)throw orderError('This container already has a shared opening. Resume its recorded work instead of replacing it.',409);
  if(l.status==='closed')await tx.$executeRaw`UPDATE "PackedLoad" SET status='opened',version=version+1 WHERE id=${l.id}::uuid`;
  await tx.$executeRaw`INSERT INTO "PackedLoadOpening"(id,"tenantId","companyId","loadId","revisionId","warehouseId","actorMembershipId","operationId",reason) VALUES(${v.openingId}::uuid,${a.tenantId}::uuid,${a.companyId}::uuid,${l.id}::uuid,${l.revisionId}::uuid,${v.warehouseId}::uuid,${a.companyMembershipId}::uuid,${v.operationId}::uuid,${v.reason})`;
  return handlingReceipt(tx,a,'opening-start',v,original.hash,{openingId:v.openingId,loadId:l.id,version:0,status:'open',custodyChanged:false},l.id);
 }
 const v=(kind==='observe'?observation:release).parse(raw),hint=await openingContext(tx,requested,v.openingId),original=await handlingOriginal(tx,hint.a,'opening-'+kind,v);if(original.result)return original.result;
 await lockOnwardOrders(tx,hint.a,hint.members);await lockOnwardAsset(tx,hint.a,hint.load);await onwardLoad(tx,hint.a,hint.load.id,true);
 await tx.$queryRaw`SELECT id FROM "PackedLoadOpening" WHERE id=${hint.h.id}::uuid AND "tenantId"=${hint.a.tenantId}::uuid AND "companyId"=${hint.a.companyId}::uuid FOR UPDATE`;
 const c=await openingContext(tx,requested,v.openingId),{a,h,load,members}=c;if(h.version!==v.expectedVersion||h.status!=='open')throw orderError('Opening progress changed. Refresh the shared observations.',409);
 await assertNoLiveMovement(tx,a,load.id);const version=h.version+1;
 if(kind==='observe'){
  const x=observation.parse(v),m=members.find(m=>m.parcelCode===x.barcode);if(!m)throw orderError('Barcode is not an exact member of this opening',404);
  if(!x.found&&(x.damaged||x.placement!=='not-found')||x.found&&x.placement==='not-found'||x.damaged&&x.notes.length<10||x.evidenceIds.length&&!x.damaged)throw orderError('Record actual presence, placement and damage evidence consistently.',400);
  if(m.removedAt&&x.placement!=='removed-at-receiving-area')throw orderError('An explicitly removed parcel cannot be put back in the old frozen load. Use its current warehouse workflow.',409);
  if(x.placement==='removed-at-receiving-area'&&(m.warehouseId!==h.warehouseId||m.holderMembershipId||m.pendingOfferId||m.allocated))throw orderError('Only cargo currently held here without a competing handover/allocation can leave active membership.',409);
  for(const id of x.evidenceIds){const proof=await tx.$queryRaw<{id:string}[]>`SELECT id FROM "WarehouseEvidence" WHERE id=${id}::uuid AND "tenantId"=${a.tenantId}::uuid AND "companyId"=${a.companyId}::uuid AND "orderId"=${m.orderId}::uuid AND "parcelId"=${m.parcelId}::uuid AND ("actorMembershipId"=${a.companyMembershipId}::uuid OR EXISTS(SELECT 1 FROM "PackedLoadOpeningObservation" prior WHERE prior."openingId"=${h.id}::uuid AND prior."tenantId"=${a.tenantId}::uuid AND prior."companyId"=${a.companyId}::uuid AND prior."orderId"=${m.orderId}::uuid AND prior."parcelId"=${m.parcelId}::uuid AND ${id}::uuid=ANY(prior."evidenceIds")))`;if(!proof.length)throw orderError('Owned private evidence for this exact parcel required',403);}
  const id=randomUUID();await tx.$executeRaw`INSERT INTO "PackedLoadOpeningObservation"(id,"tenantId","companyId","openingId","orderId","parcelId",version,found,damaged,placement,notes,"evidenceIds","caseSetup","actorMembershipId","operationId") VALUES(${id}::uuid,${a.tenantId}::uuid,${a.companyId}::uuid,${h.id}::uuid,${m.orderId}::uuid,${m.parcelId}::uuid,${version},${x.found},${x.damaged},${x.placement},${x.notes},${x.evidenceIds}::uuid[],${JSON.stringify(x.caseSetup)}::jsonb,${a.companyMembershipId}::uuid,${v.operationId}::uuid)`;
  if(!x.found||x.damaged)await applyHandlingOpeningCases(tx,requested,id,m.orderId,randomUUID());
  if(x.found&&x.placement==='removed-at-receiving-area'&&!m.removedAt)await tx.$executeRaw`UPDATE "PackedLoadMember" SET "removedAt"=clock_timestamp(),"removedOperationId"=${v.operationId}::uuid WHERE id=${m.memberId}::uuid AND "tenantId"=${a.tenantId}::uuid AND "companyId"=${a.companyId}::uuid AND "removedAt" IS NULL`;
  await tx.$executeRaw`UPDATE "PackedLoadOpening" SET version=version+1 WHERE id=${h.id}::uuid`;
  return handlingReceipt(tx,a,'opening-observe',v,original.hash,{openingId:h.id,version,parcelCode:m.parcelCode,removed:x.placement==='removed-at-receiving-area',custodyChanged:false,holdsReleased:false},load.id);
 }
 const released=release.parse(v);const observations=await latestObservations(tx,a,h.id);
 if(members.some(m=>!m.removedAt||m.warehouseId!==h.warehouseId||m.holderMembershipId||m.pendingOfferId)||members.some(m=>!observations.some(o=>o.parcelId===m.parcelId&&o.found&&o.placement==='removed-at-receiving-area')))throw orderError('Account for and physically remove every exact member before empty-asset release. Missing contents remain unresolved.',409);
 const missing=await tx.$queryRaw<{id:string}[]>`SELECT id FROM "WarehouseIncident" WHERE "tenantId"=${a.tenantId}::uuid AND "companyId"=${a.companyId}::uuid AND "parcelId"=ANY(${members.map(m=>m.parcelId)}::uuid[]) AND kind='shortage' AND status='open' LIMIT 1`;
 if(missing.length)throw orderError('An unresolved missing-member case prevents asset release.',409);
 await tx.$executeRaw`UPDATE "PackedLoad" SET "assetReleasedAt"=clock_timestamp(),version=version+1 WHERE id=${load.id}::uuid AND "assetReleasedAt" IS NULL`;
 await tx.$executeRaw`UPDATE "PackedLoadOpening" SET status='completed',version=version+1 WHERE id=${h.id}::uuid`;
 if(released.reserveReplacement&&!load.assetId)throw orderError('No reusable physical asset is linked to this load',409);
 const replacement=released.reserveReplacement?await mutatePackedLoad(tx,requested,'create',{operationId:randomUUID(),loadId:released.reserveReplacement.loadId,expectedVersion:0,kind:load.kind,assetId:load.assetId,assetReleaseOpeningId:h.id,originWarehouseId:h.warehouseId,nextUnloadWarehouseId:released.reserveReplacement.nextUnloadWarehouseId}):null;
 return handlingReceipt(tx,a,'opening-release',v,original.hash,{openingId:h.id,version,status:'completed',assetReleased:!!load.assetId,replacement,custodyChanged:false,holdsReleased:false},load.id);
}

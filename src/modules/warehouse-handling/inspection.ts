
import {randomUUID} from 'node:crypto';
import {Prisma} from '@prisma/client';
import {z} from 'zod';
import {uuid,canonicalHash} from '../orders-core/receiving/policy';
import {orderError,type OrderActor} from '../orders-core/shared';
import {applyHandlingInspectionCases,incidentsFor} from '../orders-core/receiving/service';
import {requireHandlingActor,handlingWarehouseScope} from './access';
import {preparation,preparationContext,readPreparation} from './batch';
import {loadTrip,tripManifest} from '../linehaul-core/service';
import {handlingOriginal,handlingReceipt,type HandlingTx} from './operations';
import {findingSchema,type InspectionFinding} from './inspection-basis';
import {onwardInstalled} from './onward-context';
const identity=z.object({operationId:uuid,inspectionId:uuid,expectedVersion:z.number().int().min(0)});
const start=identity.extend({preparationId:uuid,scanId:uuid}).strict();
const observe=identity.extend({barcode:z.string().trim().min(1).max(120),found:z.boolean(),damaged:z.boolean(),placement:z.enum(['inside-load','removed-at-receiving-area','not-found']),notes:z.string().trim().max(500),evidenceIds:z.array(uuid).max(5)}).strict();
const missing=identity.extend({confirmNotFound:z.literal(true),notes:z.string().trim().min(10).max(500)}).strict();
const setup=z.object({ownerMembershipId:uuid,fallbackMembershipId:uuid,followUpAt:z.string().datetime(),reason:z.string().trim().min(10).max(500)}).strict();
const review=identity.extend({physicallyVerified:z.literal(true),declaration:z.string().trim().min(10).max(500),caseSetup:setup.nullable(),sealEvidenceIds:z.array(uuid).max(5),assetPhysicallyEmpty:z.boolean().default(false)}).strict();
type Header={id:string;preparationId:string;scanId:string;revisionId:string;version:number};
export async function inspectionContext(tx:HandlingTx,requested:OrderActor,id:string,lock=false){
 const a=await requireHandlingActor(tx,requested,'warehouse.container.inspect');
 const rows=await tx.$queryRaw<Header[]>`SELECT id,"preparationId","scanId","revisionId",version FROM "HandlingInspection" WHERE id=${uuid.parse(id)}::uuid AND "tenantId"=${a.tenantId}::uuid AND "companyId"=${a.companyId}::uuid AND "actorMembershipId"=${a.companyMembershipId}::uuid ${lock?Prisma.sql`FOR UPDATE`:Prisma.empty}`;
 if(!rows[0])throw orderError('Inspection unavailable in this current context',404);
 const h=rows[0],c=await preparation(tx,requested,h.preparationId);if(c.p.kind!=='receive')throw orderError('Warehouse receiving inspection required',403);handlingWarehouseScope(a,[c.stop.warehouseId]);
 const load=(await tx.$queryRaw<{id:string;barcode:string;kind:string;sealNumber:string|null;status:string;revisionId:string|null}[]>`SELECT l.id,l.barcode,l.kind,r."sealNumber",l.status,l."revisionId" FROM "HandlingPreparationScan" s JOIN "PackedLoadRevision" r ON r.id=s."loadRevisionId" AND r."tenantId"=s."tenantId" AND r."companyId"=s."companyId" JOIN "PackedLoad" l ON l.id=r."loadId" AND l."tenantId"=r."tenantId" AND l."companyId"=r."companyId" WHERE s.id=${h.scanId}::uuid AND s."preparationId"=${h.preparationId}::uuid AND s."removedAt" IS NULL AND r.id=${h.revisionId}::uuid`)[0];
 if(!load||load.revisionId!==h.revisionId)throw orderError('Exact current manifest revision required for inspection',409);
 const parcels=await tx.$queryRaw<{orderId:string;parcelId:string;parcelCode:string}[]>`SELECT r."orderId",r."parcelId",p."parcelCode" FROM "PackedLoadRevisionParcel" r JOIN "Parcel" p ON p.id=r."parcelId" AND p."orderId"=r."orderId" WHERE r."revisionId"=${h.revisionId}::uuid AND r."tenantId"=${a.tenantId}::uuid AND r."companyId"=${a.companyId}::uuid ORDER BY r."parcelId" LIMIT 251`;
 if(!parcels.length||parcels.length>250)throw orderError('Bounded exact manifest required',409);
 const observations=await tx.$queryRaw<(InspectionFinding&{version:number})[]>`SELECT DISTINCT ON("parcelId") id AS "observationId","orderId","parcelId",found,damaged,placement,notes,"evidenceIds",version FROM "HandlingInspectionObservation" WHERE "inspectionId"=${h.id}::uuid AND "tenantId"=${a.tenantId}::uuid AND "companyId"=${a.companyId}::uuid ORDER BY "parcelId",version DESC`;
 return{...c,h,inspectionActor:a,load,parcels,observations};
}
export async function readInspection(tx:HandlingTx,requested:OrderActor,raw:unknown){
 const q=z.object({inspectionId:uuid}).strict().parse(raw),c=await inspectionContext(tx,requested,q.inspectionId),cases=(await Promise.all([...new Set(c.parcels.map(p=>p.orderId))].map(id=>incidentsFor(tx,c.a,id)))).flat();
 const manifest=await tripManifest(tx,c.a,c.p.tripId);
 const lastReview=(await tx.$queryRaw<{id:string;version:number;sealEvidenceIds:string[];createdAt:Date}[]>`SELECT id,version,"sealEvidenceIds","createdAt" FROM "HandlingInspectionReview" WHERE "inspectionId"=${c.h.id}::uuid AND "tenantId"=${c.a.tenantId}::uuid AND "companyId"=${c.a.companyId}::uuid ORDER BY version DESC LIMIT 1`)[0]??null;
 const currentPreparation=await readPreparation(tx,requested,{preparationId:c.p.id}),unit=currentPreparation.units.find(u=>u.id===c.h.scanId);
 const scopedCases=cases.filter(i=>i.warehouseId===c.stop.warehouseId&&c.parcels.some(p=>p.parcelId===i.parcelId));
 const responsibleIds=[...new Set(scopedCases.flatMap(i=>[i.ownerMembershipId,i.fallbackMembershipId]))];
 const names=await tx.companyMembership.findMany({where:{tenantId:c.a.tenantId!,companyId:c.a.companyId!,id:{in:responsibleIds}},select:{id:true,user:{select:{name:true}}}});
 const responsibility=scopedCases.filter(i=>i.status==='open').map(i=>({id:i.id,parcelId:i.parcelId,kind:i.kind,owner:names.find(n=>n.id===i.ownerMembershipId)?.user.name??null,fallback:names.find(n=>n.id===i.fallbackMembershipId)?.user.name??null,followUpAt:i.followUpAt,firstOverdueAt:i.firstOverdueAt}));
 const receiptBlockers=currentPreparation.issues.filter(i=>!i.scanId||i.scanId===c.h.scanId).map(i=>i.message);
 const reviewed=!!unit?.inspectionReviewed&&lastReview?.version===c.h.version&&Date.now()-lastReview.createdAt.getTime()<=300000;
 const origin=(await tx.$queryRaw<{originWarehouseId:string}[]>`SELECT "originWarehouseId" FROM "PackedLoad" WHERE id=${c.load.id}::uuid AND "tenantId"=${c.a.tenantId}::uuid AND "companyId"=${c.a.companyId}::uuid`)[0]?.originWarehouseId;
 const from=c.a.warehouseIds.includes(origin)?await tx.warehouse.findFirst({where:{id:origin,tenantId:c.a.tenantId!},select:{id:true,name:true}}):null;
 return{responsibility,from,sealObservation:unit?.observation??null,eligibility:{parcels:reviewed&&!receiptBlockers.length?(unit?.eligibleParcels??0):0,reviewed,blocking:receiptBlockers},lastReview,inspection:c.h,load:{id:c.load.id,barcode:c.load.barcode,kind:c.load.kind,revisionId:c.h.revisionId,sealNumber:c.load.sealNumber},warehouse:{id:c.stop.warehouseId,name:c.stop.name},tripId:c.p.tripId,preparationId:c.p.id,parcels:c.parcels.map(p=>({...p,acceptedAtWarehouse:manifest.some(e=>e.parcelId===p.parcelId&&e.warehouseId===c.stop.warehouseId&&!e.holderMembershipId),observation:c.observations.find(o=>o.parcelId===p.parcelId)??null,incidents:cases.filter(i=>i.parcelId===p.parcelId&&i.warehouseId===c.stop.warehouseId).map(i=>({id:i.id,kind:i.kind,status:i.status,revision:i.revision,receiptAuthorized:i.authorizedRevision===i.revision}))})),totals:{expected:c.parcels.length,found:c.observations.filter(o=>o.found).length,missing:c.observations.filter(o=>!o.found).length,damaged:c.observations.filter(o=>o.damaged).length,unchecked:c.parcels.length-c.observations.length},notice:'Observed placement does not change recorded custody. Seal damage alone is not parcel damage.'};
}
async function validEvidence(tx:HandlingTx,a:OrderActor,ids:string[],members:{orderId:string;parcelId:string}[]){
 if(new Set(ids).size!==ids.length)throw orderError('Unique exact evidence identities required',400);
 for(const id of ids){const rows=await tx.$queryRaw<{orderId:string;parcelId:string}[]>`SELECT "orderId","parcelId" FROM "WarehouseEvidence" WHERE id=${id}::uuid AND "tenantId"=${a.tenantId}::uuid AND "companyId"=${a.companyId}::uuid AND "actorMembershipId"=${a.companyMembershipId}::uuid`;if(!rows[0]||!members.some(p=>p.orderId===rows[0].orderId&&p.parcelId===rows[0].parcelId))throw orderError('Owned private evidence for an exact manifest member required',403);}
}
export async function mutateInspection(tx:HandlingTx,requested:OrderActor,kind:'start'|'observe'|'missing'|'review',raw:unknown){
 if(kind==='start'){
  const v=start.parse(raw),a=await requireHandlingActor(tx,requested,'warehouse.container.inspect'),c=await preparation(tx,requested,v.preparationId);if(c.p.kind!=='receive')throw orderError('Receiving inspection required; use pre-loading repacking for outbound changes',403);handlingWarehouseScope(a,[c.stop.warehouseId]);
  const original=await handlingOriginal(tx,a,'inspection-start',v);if(original.result)return original.result;if(v.expectedVersion!==0)throw orderError('New inspection starts at version zero',409);
  const scan=(await tx.$queryRaw<{loadRevisionId:string|null}[]>`SELECT "loadRevisionId" FROM "HandlingPreparationScan" WHERE id=${v.scanId}::uuid AND "preparationId"=${v.preparationId}::uuid AND "tenantId"=${a.tenantId}::uuid AND "companyId"=${a.companyId}::uuid AND "removedAt" IS NULL`)[0];if(!scan?.loadRevisionId)throw orderError('Exact prepared container required',404);
  const existing=(await tx.$queryRaw<{id:string;version:number}[]>`SELECT id,version FROM "HandlingInspection" WHERE "preparationId"=${v.preparationId}::uuid AND "scanId"=${v.scanId}::uuid AND "actorMembershipId"=${a.companyMembershipId}::uuid`)[0];
  if(existing)return handlingReceipt(tx,a,'inspection-start',v,original.hash,{inspectionId:existing.id,version:existing.version,preparationId:v.preparationId,tripId:c.p.tripId});
  await tx.$executeRaw`INSERT INTO "HandlingInspection"(id,"tenantId","companyId","actorMembershipId","preparationId","scanId","revisionId") VALUES(${v.inspectionId}::uuid,${a.tenantId}::uuid,${a.companyId}::uuid,${a.companyMembershipId}::uuid,${v.preparationId}::uuid,${v.scanId}::uuid,${scan.loadRevisionId}::uuid)`;
  return handlingReceipt(tx,a,'inspection-start',v,original.hash,{inspectionId:v.inspectionId,version:0,preparationId:v.preparationId,tripId:c.p.tripId});
 }
 const v=({observe,missing,review}[kind]).parse(raw),hint=await inspectionContext(tx,requested,v.inspectionId),original=await handlingOriginal(tx,hint.a,'inspection-'+kind,v);if(original.result)return original.result;
 // Match canonical execution lock order: exact orders, trip, preparation, inspection, load.
 for(const id of [...new Set(hint.parcels.map(p=>p.orderId))].sort())await tx.$queryRaw`SELECT id FROM "Order" WHERE id=${id}::uuid AND "tenantId"=${hint.a.tenantId}::uuid AND "ownerOrgId"=${hint.a.companyId}::uuid FOR UPDATE`;
 await loadTrip(tx,hint.a as unknown as Parameters<typeof loadTrip>[1],hint.p.tripId,true);
 await preparation(tx,requested,hint.p.id,true);
 const c=await inspectionContext(tx,requested,v.inspectionId,true),{a,h}=c;if(h.version!==v.expectedVersion)throw orderError('Inspection changed; refresh the exact current observations',409);
 if(c.p.status!=='completed')await preparationContext(tx,requested,c.p,true);
 const version=h.version+1;
 async function append(member:{parcelId:string;orderId:string},value:{found:boolean;damaged:boolean;placement:string;notes:string;evidenceIds:string[]}){await tx.$executeRaw`INSERT INTO "HandlingInspectionObservation"(id,"tenantId","companyId","inspectionId",version,"orderId","parcelId",found,damaged,placement,notes,"evidenceIds","operationId") VALUES(${randomUUID()}::uuid,${a.tenantId}::uuid,${a.companyId}::uuid,${h.id}::uuid,${version},${member.orderId}::uuid,${member.parcelId}::uuid,${value.found},${value.damaged},${value.placement},${value.notes},${value.evidenceIds}::uuid[],${v.operationId}::uuid)`;}
 if(kind==='observe'){
  const x=observe.parse(v),member=c.parcels.find(p=>p.parcelCode===x.barcode);if(!member)throw orderError('Barcode is not an exact member of this manifest',404);
  if(!x.found&&(x.damaged||x.placement!=='not-found')||x.found&&x.placement==='not-found'||x.damaged&&x.notes.length<10||x.evidenceIds.length&&!x.damaged)throw orderError('Record actual presence, placement and a damage description; seal evidence is separate',400);
  await validEvidence(tx,a,x.evidenceIds,[member]);await append(member,x);
 }else if(kind==='missing'){
  const x=missing.parse(v);for(const p of c.parcels.filter(p=>!c.observations.some(o=>o.parcelId===p.parcelId)))await append(p,{found:false,damaged:false,placement:'not-found',notes:x.notes,evidenceIds:[]});
 }else{
  const x=review.parse(v);if(c.observations.length!==c.parcels.length)throw orderError('Explicitly check every member or confirm remaining parcels were not found',400);
  await validEvidence(tx,a,x.sealEvidenceIds,c.parcels);
  const findings=c.observations.map(({version:_,...f})=>findingSchema.parse(f)),reviewId=randomUUID(),hash=canonicalHash({inspectionId:h.id,version,findings,declaration:x.declaration});
  await tx.$executeRaw`UPDATE "HandlingInspection" SET version=version+1 WHERE id=${h.id}::uuid`;
  await tx.$executeRaw`INSERT INTO "HandlingInspectionReview"(id,"tenantId","companyId","inspectionId",version,"actorMembershipId","basisHash",findings,"caseSetup","sealEvidenceIds",declaration,"operationId") VALUES(${reviewId}::uuid,${a.tenantId}::uuid,${a.companyId}::uuid,${h.id}::uuid,${version},${a.companyMembershipId}::uuid,${hash},${JSON.stringify(findings)}::jsonb,${JSON.stringify(x.caseSetup)}::jsonb,${x.sealEvidenceIds}::uuid[],${x.declaration},${v.operationId}::uuid)`;
  for(const orderId of [...new Set(findings.filter(f=>!f.found||f.damaged).map(f=>f.orderId))].sort())await applyHandlingInspectionCases(tx,requested,reviewId,orderId,randomUUID());
  await tx.$queryRaw`SELECT id FROM "PackedLoad" WHERE id=${c.load.id}::uuid FOR UPDATE`;
  if(await onwardInstalled(tx)){
   const incompatible=await tx.$queryRaw<{id:string}[]>`SELECT id FROM "PackedLoadMovement" WHERE "loadId"=${c.load.id}::uuid AND "tenantId"=${a.tenantId}::uuid AND "companyId"=${a.companyId}::uuid AND status IN ('prepared','draft','published') AND ("tripId" IS DISTINCT FROM ${c.p.tripId}::uuid OR status<>'published')`;
   if(incompatible.length)throw orderError('Reconcile the competing onward movement before opening this load.',409);
  }
  if(c.load.status==='closed')await tx.$executeRaw`UPDATE "PackedLoad" SET status='opened',version=version+1 WHERE id=${c.load.id}::uuid AND status='closed'`;
  // Only explicitly removed, physically observed contents leave active grouping.
  const removed=findings.filter(f=>f.found&&f.placement==='removed-at-receiving-area').map(f=>f.parcelId);
  if(removed.length)await tx.$executeRaw`UPDATE "PackedLoadMember" SET "removedAt"=clock_timestamp(),"removedOperationId"=${v.operationId}::uuid WHERE "loadId"=${c.load.id}::uuid AND "parcelId"=ANY(${removed}::uuid[]) AND "removedAt" IS NULL`;
  if(x.assetPhysicallyEmpty){const manifest=await tripManifest(tx,c.a as unknown as Parameters<typeof tripManifest>[1],c.p.tripId);if(findings.some(f=>!f.found||f.placement!=='removed-at-receiving-area'||!manifest.some(m=>m.parcelId===f.parcelId&&m.warehouseId===c.stop.warehouseId&&!m.holderMembershipId)))throw orderError('Asset reuse requires every exact member accounted for and accepted, plus explicit physical emptying',409);await tx.$executeRaw`UPDATE "PackedLoad" SET "assetReleasedAt"=clock_timestamp(),version=version+1 WHERE id=${c.load.id}::uuid AND "assetReleasedAt" IS NULL`;}
  return handlingReceipt(tx,a,'inspection-review',v,original.hash,{inspectionId:h.id,reviewId,version,preparationId:c.p.id,tripId:c.p.tripId,basisHash:hash,found:findings.filter(f=>f.found).length,missing:findings.filter(f=>!f.found).length,damaged:findings.filter(f=>f.damaged).length,custodyChanged:false},c.load.id);
 }
 await tx.$executeRaw`UPDATE "HandlingInspection" SET version=version+1 WHERE id=${h.id}::uuid`;
 return handlingReceipt(tx,a,'inspection-'+kind,v,original.hash,{inspectionId:h.id,version,preparationId:c.p.id,tripId:c.p.tripId,custodyChanged:false},c.load.id);
}

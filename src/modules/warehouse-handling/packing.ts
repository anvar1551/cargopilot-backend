import {requireOnward} from './onward-context';
import {randomUUID} from "node:crypto";
import {Prisma} from "@prisma/client";
import {z} from "zod";
import {orderError,type OrderActor} from "../orders-core/shared";
import {uuid} from "../orders-core/receiving/policy";
import {evaluateRoute,routeParcelBasis,routeSelectionSchema,validateRouteSelection} from "../warehouse-connections/preview";
import {lockConnectionCatalog} from "../warehouse-connections/configuration";
import {requireHandlingActor,handlingWarehouseScope,type HandlingActor} from "./access";
import {handlingOriginal,handlingReceipt,type HandlingTx} from "./operations";
import {closureSchema,HANDLING_LIMITS,manifestHash,proposedStopOrder} from "./policy";
import {appendPackingLineage} from './onward-lineage';
const base=z.object({operationId:uuid,loadId:uuid,expectedVersion:z.number().int().min(0)});
const create=base.extend({kind:z.enum(["bag","cage","pallet"]),assetId:uuid.nullable(),assetReleaseOpeningId:uuid.optional(),originWarehouseId:uuid,nextUnloadWarehouseId:uuid}).strict();
const add=base.extend({barcode:z.string().trim().min(1).max(120),selectedRevisionIds:z.array(uuid).min(1).max(19).optional()}).strict();
const remove=base.extend({parcelId:uuid,reason:z.string().trim().min(10).max(500)}).strict();
const close=base.extend({physicallyVerified:z.literal(true),declaration:z.string().trim().min(10).max(500),closure:closureSchema}).strict();
const cancel=base.extend({physicallyEmptied:z.literal(true),reason:z.string().trim().min(10).max(500)}).strict();
const supersede=base.extend({successorId:uuid,physicallyUnpacked:z.literal(true),reason:z.string().trim().min(10).max(500)}).strict();
export type PackedLoad={id:string;tenantId:string;companyId:string;barcode:string;kind:string;assetId:string|null;originWarehouseId:string;nextUnloadWarehouseId:string;status:string;version:number;revisionId:string|null};
type Member={id:string;orderId:string;parcelId:string;routeBasis:unknown;parcelCode:string};
export async function packedLoad(tx:HandlingTx,a:HandlingActor,id:string,lock=false){
 const rows=await tx.$queryRaw<PackedLoad[]>`SELECT id,"tenantId","companyId",barcode,kind,"assetId","originWarehouseId","nextUnloadWarehouseId",status,version,"revisionId" FROM "PackedLoad" WHERE id=${id}::uuid AND "tenantId"=${a.tenantId}::uuid AND "companyId"=${a.companyId}::uuid AND "originWarehouseId"=ANY(${a.warehouseIds}::uuid[]) AND "nextUnloadWarehouseId"=ANY(${a.warehouseIds}::uuid[]) ${lock?Prisma.sql`FOR UPDATE`:Prisma.empty}`;
 const l=rows[0];if(!l)throw orderError("Container unavailable in your current scope",404);
 handlingWarehouseScope(a,[l.originWarehouseId,l.nextUnloadWarehouseId]);return l;
}
export async function packedMembers(tx:HandlingTx,a:HandlingActor,id:string){
 return tx.$queryRaw<Member[]>`SELECT m.id,m."orderId",m."parcelId",m."routeBasis",p."parcelCode" FROM "PackedLoadMember" m JOIN "Parcel" p ON p.id=m."parcelId" AND p."orderId"=m."orderId" WHERE m."loadId"=${id}::uuid AND m."tenantId"=${a.tenantId}::uuid AND m."companyId"=${a.companyId}::uuid AND m."removedAt" IS NULL ORDER BY m."parcelId" LIMIT 251`;
}
async function lockOrders(tx:HandlingTx,a:HandlingActor,ids:string[]){
 for(const id of [...new Set(ids)].sort())if(!(await tx.$queryRaw<{id:string}[]>`SELECT id FROM "Order" WHERE id=${id}::uuid AND "tenantId"=${a.tenantId}::uuid AND "ownerOrgId"=${a.companyId}::uuid AND ("assignedOrgId" IS NULL OR "assignedOrgId"=${a.companyId}::uuid) FOR UPDATE`).length)throw orderError("Exact current company shipment required",403);
}
async function assertNotCommitted(tx:HandlingTx,a:HandlingActor,members:Member[]){
 if(!members.length)return;
 const ids=members.map(m=>m.parcelId);
 const rows=await tx.$queryRaw<{blocked:boolean}[]>`SELECT EXISTS(SELECT 1 FROM "WarehouseParcelState" s JOIN "WarehouseReceiptSession" r ON r.id=s."sessionId" WHERE r."tenantId"=${a.tenantId}::uuid AND r."companyId"=${a.companyId}::uuid AND s."parcelId"=ANY(${ids}::uuid[]) AND (s."pendingOfferId" IS NOT NULL OR s."holderMembershipId" IS NOT NULL)) OR EXISTS(SELECT 1 FROM "LinehaulManifestParcel" m WHERE m."tenantId"=${a.tenantId}::uuid AND m."companyId"=${a.companyId}::uuid AND m."parcelId"=ANY(${ids}::uuid[]) AND m."publishedAt" IS NOT NULL AND m."allocationClosedAt" IS NULL AND m."removedAt" IS NULL) AS blocked`;
 if(rows[0]?.blocked)throw orderError("Reconcile pending handovers and published allocation before repacking",409);
}
/** Transaction-aware; caller owns commit and timeouts. None of these actions changes custody. */
export async function mutatePackedLoad(tx:HandlingTx,requested:OrderActor,kind:"create"|"add"|"remove"|"close"|"supersede"|"cancel",raw:unknown){
 const v=({create,add,remove,close,supersede,cancel}[kind]).parse(raw),
  a=await requireHandlingActor(tx,requested,kind==='close'?"warehouse.container.close":kind==='supersede'?"warehouse.container.inspect":"warehouse.container.pack"),
  original=await handlingOriginal(tx,a,kind,v);
 if(original.result){await packedLoad(tx,a,v.loadId);return original.result;}
 if(kind==='create'){
  const x=create.parse(v);if(x.expectedVersion!==0)throw orderError("New load starts at version zero",409);
  handlingWarehouseScope(a,[x.originWarehouseId,x.nextUnloadWarehouseId]);
  if(x.originWarehouseId===x.nextUnloadWarehouseId)throw orderError("Choose a different next unloading warehouse",400);
  if((await tx.warehouse.count({where:{tenantId:a.tenantId!,type:'warehouse',id:{in:[x.originWarehouseId,x.nextUnloadWarehouseId]}}}))!==2)throw orderError("Owned warehouse endpoints required",403);
  if(x.assetReleaseOpeningId){await requireOnward(tx);const proof=await tx.$queryRaw<{id:string}[]>`SELECT o.id FROM "PackedLoadOpening" o JOIN "PackedLoad" l ON l.id=o."loadId" AND l."tenantId"=o."tenantId" AND l."companyId"=o."companyId" WHERE o.id=${x.assetReleaseOpeningId}::uuid AND o."tenantId"=${a.tenantId}::uuid AND o."companyId"=${a.companyId}::uuid AND o."warehouseId"=${x.originWarehouseId}::uuid AND o.status='completed' AND l."assetId"=${x.assetId}::uuid AND l."assetReleasedAt" IS NOT NULL`;if(!proof.length)throw orderError('Exact completed empty-asset release at this warehouse required',409);}
  if(x.assetId){const assets=await tx.$queryRaw<{kind:string}[]>`SELECT kind FROM "HandlingAsset" WHERE id=${x.assetId}::uuid AND "tenantId"=${a.tenantId}::uuid AND "companyId"=${a.companyId}::uuid AND (${!!x.assetReleaseOpeningId} OR "managingWarehouseId"=ANY(${a.warehouseIds}::uuid[])) AND active FOR UPDATE`;if(assets[0]?.kind!==x.kind)throw orderError("Active matching handling asset required",403);}
  const barcode='CPLOAD-'+x.loadId.toUpperCase();
  await tx.$executeRaw`INSERT INTO "PackedLoad"(id,"tenantId","companyId",barcode,kind,"assetId","originWarehouseId","nextUnloadWarehouseId") VALUES(${x.loadId}::uuid,${a.tenantId}::uuid,${a.companyId}::uuid,${barcode},${x.kind},${x.assetId}::uuid,${x.originWarehouseId}::uuid,${x.nextUnloadWarehouseId}::uuid)`;
  return handlingReceipt(tx,a,kind,v,original.hash,{loadId:x.loadId,barcode,version:0,status:'open'},x.loadId);
 }
 const hint=await packedLoad(tx,a,v.loadId),before=await packedMembers(tx,a,v.loadId);
 let candidate:{id:string;orderId:string}|undefined;
 if(kind==='add'){
  const x=add.parse(v);candidate=await tx.parcel.findFirst({where:{parcelCode:x.barcode,order:{tenantId:a.tenantId!,ownerOrgId:a.companyId!,OR:[{assignedOrgId:null},{assignedOrgId:a.companyId!}]}},select:{id:true,orderId:true}})??undefined;
  if(!candidate)throw orderError("Parcel unavailable for packing in your current scope",404);
 }
 await lockConnectionCatalog(tx,{tenantId:a.tenantId!,companyId:a.companyId!});
 await lockOrders(tx,a,[...before.map(m=>m.orderId),...(candidate?[candidate.orderId]:[])]);
 if(hint.assetId)await tx.$queryRaw`SELECT id FROM "HandlingAsset" WHERE id=${hint.assetId}::uuid AND "tenantId"=${a.tenantId}::uuid AND "companyId"=${a.companyId}::uuid FOR UPDATE`;
 const l=await packedLoad(tx,a,v.loadId,true),members=await packedMembers(tx,a,l.id);
 if(l.version!==v.expectedVersion||hint.version!==l.version||members.some(m=>!before.some(b=>b.id===m.id)))throw orderError("Container changed; review its latest exact contents",409);
 if(kind==='supersede'){
  const x=supersede.parse(v);if(l.status!=='closed')throw orderError("Only a closed, unloaded load may be superseded",409);
  await assertNotCommitted(tx,a,members);
  for(const orderId of [...new Set(members.map(m=>m.orderId))]){const group=members.filter(m=>m.orderId===orderId),basis=await routeParcelBasis(tx,a,orderId,group.map(m=>m.parcelId));if(basis.length!==group.length||basis.some(p=>p.warehouseId!==l.originWarehouseId||p.holderMembershipId||p.pendingOfferId||p.reserved))throw orderError('Every member must be accounted for at this warehouse before repacking or releasing the asset',409);}
  const missing=await tx.$queryRaw<{blocked:boolean}[]>`SELECT EXISTS(SELECT 1 FROM "WarehouseIncident" WHERE "tenantId"=${a.tenantId}::uuid AND "companyId"=${a.companyId}::uuid AND "parcelId"=ANY(${members.map(m=>m.parcelId)}::uuid[]) AND kind='shortage' AND status='open') AS blocked`;if(missing[0]?.blocked)throw orderError('Missing members remain unresolved; the asset cannot be released through repacking',409);
  await tx.$executeRaw`UPDATE "PackedLoad" SET status='superseded',version=version+1,"assetReleasedAt"=clock_timestamp() WHERE id=${l.id}::uuid`;
  const barcode='CPLOAD-'+x.successorId.toUpperCase();
  await tx.$executeRaw`INSERT INTO "PackedLoad"(id,"tenantId","companyId",barcode,kind,"assetId","originWarehouseId","nextUnloadWarehouseId") VALUES(${x.successorId}::uuid,${a.tenantId}::uuid,${a.companyId}::uuid,${barcode},${l.kind},${l.assetId}::uuid,${l.originWarehouseId}::uuid,${l.nextUnloadWarehouseId}::uuid)`;
  // Old membership remains historical; repacking requires fresh physical scans.
  await tx.$executeRaw`UPDATE "PackedLoadMember" SET "removedAt"=clock_timestamp(),"removedOperationId"=${v.operationId}::uuid WHERE "loadId"=${l.id}::uuid AND "removedAt" IS NULL`;
  // successor identity is written in the same single versioned transition.
  await tx.$executeRaw`UPDATE "PackedLoad" SET "successorId"=${x.successorId}::uuid,version=version+1 WHERE id=${l.id}::uuid`;
  return handlingReceipt(tx,a,kind,v,original.hash,{loadId:l.id,version:l.version+2,status:'superseded',successorId:x.successorId,barcode},l.id);
 }
 if(l.status!=='open')throw orderError("Closed contents are frozen; use authorized inspection or pre-load repacking",409);
 if(kind==='cancel'){
  cancel.parse(v);if(members.length)throw orderError('Explicitly remove and account for every open member before cancelling the empty load',409);
  const missing=await tx.$queryRaw<{blocked:boolean}[]>`SELECT EXISTS(SELECT 1 FROM "PackedLoadMember" m JOIN "WarehouseIncident" i ON i."parcelId"=m."parcelId" AND i."tenantId"=m."tenantId" AND i."companyId"=m."companyId" WHERE m."loadId"=${l.id}::uuid AND i.kind='shortage' AND i.status='open') AS blocked`;if(missing[0]?.blocked)throw orderError('Unresolved missing contents prevent asset release',409);
  await tx.$executeRaw`UPDATE "PackedLoad" SET status='cancelled',version=version+1,"assetReleasedAt"=clock_timestamp() WHERE id=${l.id}::uuid`;
  return handlingReceipt(tx,a,kind,v,original.hash,{loadId:l.id,version:l.version+1,status:'cancelled',custodyChanged:false},l.id);
 }else if(kind==='add'){
  const x=add.parse(v),p=candidate!;
  if(members.some(m=>m.parcelId===p.id))return handlingReceipt(tx,a,kind,v,original.hash,{loadId:l.id,version:l.version,duplicate:true},l.id);
  if(members.length>=HANDLING_LIMITS.loadParcels)throw orderError("Container has reached its supported parcel limit",400);
  const other=await tx.$queryRaw<{id:string}[]>`SELECT id FROM "PackedLoadMember" WHERE "tenantId"=${a.tenantId}::uuid AND "companyId"=${a.companyId}::uuid AND "parcelId"=${p.id}::uuid AND "removedAt" IS NULL`;
  if(other.length)throw orderError("Parcel is already in another active container",409);
  const r=await evaluateRoute(tx,a,{orderId:p.orderId,parcelIds:[p.id],originWarehouseId:l.originWarehouseId,...(x.selectedRevisionIds?{selectedRevisionIds:x.selectedRevisionIds}:{})});
  if(r.status!=='available'||!('selection' in r)||!r.selection||r.operational.status!=='ready')throw orderError('Choose an eligible explicit route before packing this parcel',409);
  const chosen=r.alternatives.find(p=>JSON.stringify(p.revisionIds)===JSON.stringify(r.selection!.selectedRevisionIds));
  if(!chosen?.warehouses.slice(1).some(w=>w.id===l.nextUnloadWarehouseId))throw orderError("Different next unload; parcel was not added",409);
  const memberId=randomUUID();
  await tx.$executeRaw`INSERT INTO "PackedLoadMember"(id,"tenantId","companyId","loadId","orderId","parcelId","routeBasis","addedOperationId") VALUES(${memberId}::uuid,${a.tenantId}::uuid,${a.companyId}::uuid,${l.id}::uuid,${p.orderId}::uuid,${p.id}::uuid,${JSON.stringify(r.selection)}::jsonb,${v.operationId}::uuid)`;
  await appendPackingLineage(tx,a,{memberId,loadId:l.id,parcelId:p.id,orderId:p.orderId,operationId:v.operationId,warehouseId:l.originWarehouseId});
 }else if(kind==='remove'){
  const x=remove.parse(v);if(!members.some(m=>m.parcelId===x.parcelId))throw orderError("Exact current member required",409);
  await assertNotCommitted(tx,a,members.filter(m=>m.parcelId===x.parcelId));
  await tx.$executeRaw`UPDATE "PackedLoadMember" SET "removedAt"=clock_timestamp(),"removedOperationId"=${v.operationId}::uuid WHERE "loadId"=${l.id}::uuid AND "parcelId"=${x.parcelId}::uuid AND "removedAt" IS NULL`;
 }else{
  const x=close.parse(v);if(!members.length)throw orderError("Scan and physically verify contents before closing",400);
  const compatible=[];for(const m of members){const input=routeSelectionSchema.parse(m.routeBasis),validated=await validateRouteSelection(tx,a,input),chosen=validated.alternatives.find(path=>JSON.stringify(path.revisionIds)===JSON.stringify(input.selectedRevisionIds))!;compatible.push({...m,nextUnloadWarehouseId:l.nextUnloadWarehouseId,pathWarehouseIds:chosen.warehouses.map(w=>w.id)});}
  if(proposedStopOrder(compatible)===null)throw orderError('Choose compatible path alternatives before closing this indivisible load',409);
  const id=randomUUID(),hash=manifestHash(members);
  await tx.$executeRaw`INSERT INTO "PackedLoadRevision"(id,"tenantId","companyId","loadId","loadVersion","manifestHash","parcelCount","originWarehouseId","nextUnloadWarehouseId","closureMethod","sealNumber",declaration,"actorMembershipId","operationId") VALUES(${id}::uuid,${a.tenantId}::uuid,${a.companyId}::uuid,${l.id}::uuid,${l.version+1},${hash},${members.length},${l.originWarehouseId}::uuid,${l.nextUnloadWarehouseId}::uuid,${x.closure.closureMethod},${x.closure.sealNumber},${x.declaration},${a.companyMembershipId}::uuid,${v.operationId}::uuid)`;
  await tx.$executeRaw`INSERT INTO "PackedLoadRevisionParcel"("revisionId","loadId","tenantId","companyId","memberId","orderId","parcelId","routeBasis") SELECT ${id}::uuid,"loadId","tenantId","companyId",id,"orderId","parcelId","routeBasis" FROM "PackedLoadMember" WHERE "loadId"=${l.id}::uuid AND "removedAt" IS NULL`;
  await tx.$executeRaw`UPDATE "PackedLoad" SET status='closed',version=version+1,"revisionId"=${id}::uuid WHERE id=${l.id}::uuid`;
  return handlingReceipt(tx,a,kind,v,original.hash,{loadId:l.id,version:l.version+1,status:'closed',revisionId:id,manifestHash:hash,parcelCount:members.length},l.id);
 }
 await tx.$executeRaw`UPDATE "PackedLoad" SET version=version+1 WHERE id=${l.id}::uuid`;
 return handlingReceipt(tx,a,kind,v,original.hash,{loadId:l.id,version:l.version+1,status:'open',parcelCount:members.length+(kind==='add'?1:-1)},l.id);
}

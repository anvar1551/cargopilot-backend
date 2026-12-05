import {z} from 'zod';
import {uuid} from '../orders-core/receiving/policy';
import {orderError,type OrderActor} from '../orders-core/shared';
import type {HandlingTx} from './operations';
import {ONWARD_CONTRACT,requireOnward,onwardActor,onwardLoad,onwardMembers} from './onward-context';

export async function receivedContainers(tx:HandlingTx,requested:OrderActor,raw:unknown){
 const q=z.object({warehouseId:uuid,search:z.string().trim().max(120).default(''),after:uuid.optional(),limit:z.coerce.number().int().min(1).max(50).default(25)}).strict().parse(raw);
 const a=await onwardActor(tx,requested,q.warehouseId,'read');await requireOnward(tx);
 const rows=await tx.$queryRaw<{id:string;barcode:string;kind:string;status:string;version:number;revisionId:string;parcelCount:number;openingId:string|null;openingVersion:number|null;movementId:string|null;movementStatus:string|null;movementVersion:number|null;nextUnloadName:string|null}[]>`
 SELECT l.id,l.barcode,l.kind,l.status,l.version,l."revisionId",r."parcelCount",op.id AS "openingId",op.version AS "openingVersion",v.id AS "movementId",v.status AS "movementStatus",v.version AS "movementVersion",CASE WHEN v."nextUnloadWarehouseId"=ANY(${a.warehouseIds}::uuid[]) THEN w.name ELSE NULL END AS "nextUnloadName"
 FROM "PackedLoad" l JOIN "PackedLoadRevision" r ON r.id=l."revisionId" AND r."tenantId"=l."tenantId" AND r."companyId"=l."companyId"
 LEFT JOIN "PackedLoadOpening" op ON op."loadId"=l.id AND op."tenantId"=l."tenantId" AND op."companyId"=l."companyId" AND op."warehouseId"=${q.warehouseId}::uuid
 LEFT JOIN "PackedLoadMovement" v ON v."loadId"=l.id AND v."tenantId"=l."tenantId" AND v."companyId"=l."companyId" AND v."originWarehouseId"=${q.warehouseId}::uuid AND v.status IN ('prepared','draft','published')
 LEFT JOIN "Warehouse" w ON w.id=v."nextUnloadWarehouseId" AND w."tenantId"=l."tenantId"
 WHERE l."tenantId"=${a.tenantId}::uuid AND l."companyId"=${a.companyId}::uuid AND (${q.after??null}::uuid IS NULL OR l.id>${q.after??null}::uuid)
 AND ((op.id IS NOT NULL AND (op.status='open' OR (${q.search}<>'' AND lower(l.barcode)=lower(${q.search})))) OR EXISTS(SELECT 1 FROM "PackedLoadRevisionParcel" p JOIN "Order" o ON o.id=p."orderId" AND o."tenantId"=p."tenantId" AND o."ownerOrgId"=p."companyId"
 JOIN LATERAL(SELECT id FROM "WarehouseReceiptSession" s WHERE s."orderId"=p."orderId" AND s."tenantId"=p."tenantId" AND s."companyId"=p."companyId" ORDER BY s."createdAt" DESC,s.id DESC LIMIT 1)s ON true
 JOIN "WarehouseParcelState" ps ON ps."sessionId"=s.id AND ps."parcelId"=p."parcelId" AND ps."warehouseId"=${q.warehouseId}::uuid AND ps."holderMembershipId" IS NULL
 WHERE p."revisionId"=r.id AND p."loadId"=l.id AND p."tenantId"=l."tenantId" AND p."companyId"=l."companyId"
 AND EXISTS(SELECT 1 FROM "LinehaulPackedLoadSelection" x JOIN "LinehaulManifestParcel" m ON m."tripId"=x."tripId" AND m."tenantId"=x."tenantId" AND m."companyId"=x."companyId" JOIN "LinehaulTripStop" stop ON stop.id=m."unloadStopId" AND stop."tripId"=m."tripId" WHERE x."loadId"=l.id AND x."revisionId"=r.id AND x."tenantId"=l."tenantId" AND x."companyId"=l."companyId" AND m."parcelId"=p."parcelId" AND m."unloadedOperationId" IS NOT NULL AND stop."warehouseId"=${q.warehouseId}::uuid)))
 AND (${q.search}='' OR strpos(lower(l.barcode),lower(${q.search}))>0 OR EXISTS(SELECT 1 FROM "PackedLoadRevisionParcel" p JOIN "Parcel" parcel ON parcel.id=p."parcelId" AND parcel."orderId"=p."orderId" WHERE p."revisionId"=r.id AND p."tenantId"=l."tenantId" AND p."companyId"=l."companyId" AND strpos(lower(parcel."parcelCode"),lower(${q.search}))>0))
 ORDER BY l.id LIMIT ${q.limit+1}`;
 return{contract:ONWARD_CONTRACT,items:rows.slice(0,q.limit),nextCursor:rows.length>q.limit?rows[q.limit-1].id:null};
}
export async function receivedContainer(tx:HandlingTx,requested:OrderActor,raw:unknown){
 const q=z.object({loadId:uuid,warehouseId:uuid,after:uuid.optional(),limit:z.coerce.number().int().min(1).max(50).default(25)}).strict().parse(raw),a=await onwardActor(tx,requested,q.warehouseId,'read');await requireOnward(tx);
 const load=await onwardLoad(tx,a,q.loadId),members=await onwardMembers(tx,a,load);
 const opening=(await tx.$queryRaw<{id:string;version:number;status:string}[]>`SELECT id,version,status FROM "PackedLoadOpening" WHERE "loadId"=${load.id}::uuid AND "tenantId"=${a.tenantId}::uuid AND "companyId"=${a.companyId}::uuid AND "warehouseId"=${q.warehouseId}::uuid`)[0]??null;
 if(!opening&&!members.some(m=>m.warehouseId===q.warehouseId&&!m.holderMembershipId))throw orderError('Container unavailable at this warehouse',404);
 const revision=(await tx.$queryRaw<{closureMethod:string;sealNumber:string|null;parcelCount:number}[]>`SELECT "closureMethod","sealNumber","parcelCount" FROM "PackedLoadRevision" WHERE id=${load.revisionId}::uuid AND "tenantId"=${a.tenantId}::uuid AND "companyId"=${a.companyId}::uuid`)[0];
 const movements=await tx.$queryRaw<{id:string;status:string;version:number;tripId:string|null;originWarehouseId:string;nextUnloadWarehouseId:string}[]>`SELECT id,status,version,"tripId","originWarehouseId","nextUnloadWarehouseId" FROM "PackedLoadMovement" WHERE "loadId"=${load.id}::uuid AND "tenantId"=${a.tenantId}::uuid AND "companyId"=${a.companyId}::uuid AND "originWarehouseId"=${q.warehouseId}::uuid ORDER BY "createdAt" DESC,id DESC LIMIT 50`;
 const visibleWarehouseIds=[load.originWarehouseId,load.nextUnloadWarehouseId,...movements.flatMap(m=>[m.originWarehouseId,m.nextUnloadWarehouseId])].filter(id=>a.warehouseIds.includes(id));
 const names=await tx.warehouse.findMany({where:{tenantId:a.tenantId!,id:{in:visibleWarehouseIds}},select:{id:true,name:true}});
 const page=members.filter(m=>!q.after||m.parcelId>q.after).slice(0,q.limit+1);
 return{contract:ONWARD_CONTRACT,load:{id:load.id,barcode:load.barcode,kind:load.kind,status:load.status,version:load.version,originalPackingWarehouse:names.find(w=>w.id===load.originWarehouseId)?.name??null,originalNextUnload:names.find(w=>w.id===load.nextUnloadWarehouseId)?.name??null},revision,opening,movements:movements.map(m=>({id:m.id,status:m.status,version:m.version,tripId:a.warehouseIds.includes(m.nextUnloadWarehouseId)?m.tripId:null,originWarehouseId:m.originWarehouseId,nextUnloadWarehouseId:a.warehouseIds.includes(m.nextUnloadWarehouseId)?m.nextUnloadWarehouseId:null,nextUnloadName:names.find(w=>w.id===m.nextUnloadWarehouseId)?.name??null})),totals:{expected:members.length,atWarehouse:members.filter(m=>m.warehouseId===q.warehouseId&&!m.holderMembershipId).length,outstanding:members.filter(m=>m.pendingOfferId).length,held:members.filter(m=>m.dispatchHeld).length,removed:members.filter(m=>m.removedAt).length},items:page.slice(0,q.limit).map(m=>({parcelId:m.parcelId,orderId:m.orderId,parcelCode:m.parcelCode,atWarehouse:m.warehouseId===q.warehouseId&&!m.holderMembershipId,dispatchHeld:m.dispatchHeld,allocated:m.allocated,removed:!!m.removedAt})),nextCursor:page.length>q.limit?page[q.limit-1].parcelId:null};
}

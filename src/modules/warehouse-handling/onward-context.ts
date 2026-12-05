import {Prisma} from '@prisma/client';
import {orderError,type OrderActor} from '../orders-core/shared';
import {requireTripActor,tripWarehouseScope} from '../linehaul-core/access';
import {requireCustodyActor} from '../orders-core/domain/custody-access';
import {requireHandlingActor,handlingWarehouseScope} from './access';
import type {PackedLoad} from './packing';
import type {HandlingTx} from './operations';

export const ONWARD_CONTRACT='container-onward.v1';
export const PHYSICAL_EVIDENCE_MS=300000;
export async function onwardInstalled(tx:HandlingTx){
 return (await tx.$queryRaw<{ok:boolean}[]>`SELECT to_regclass('"PackedLoadMovement"') IS NOT NULL AS ok`)[0]?.ok===true;
}
export async function requireOnward(tx:HandlingTx){if(!await onwardInstalled(tx))throw orderError('Onward container handling is not installed. Preserve any original request.',503);}
export async function onwardActor(tx:HandlingTx,requested:OrderActor,warehouseId:string,action:'read'|'dispatch'|'inspect'){
 if(action==='inspect'||action==='read'){
  const a=await requireHandlingActor(tx,requested,action==='inspect'?'warehouse.container.inspect':'warehouse.container.read');
  handlingWarehouseScope(a,[warehouseId]);return a;
 }
 const a=await requireTripActor(tx,requested,'linehaul.trip.view');
 if(a.profile!=='linehaul-warehouse.v1')throw orderError('Current warehouse dispatch authority required',403);
 tripWarehouseScope(a,[warehouseId]);await requireCustodyActor(requested,'shipment.custody.dispatch');return a;
}
export async function onwardLoad(tx:HandlingTx,a:OrderActor,id:string,lock=false){
 if(!a.tenantId||!a.companyId)throw orderError('Current company required',403);
 const rows=await tx.$queryRaw<PackedLoad[]>`SELECT id,"tenantId","companyId",barcode,kind,"assetId","originWarehouseId","nextUnloadWarehouseId",status,version,"revisionId" FROM "PackedLoad" WHERE id=${id}::uuid AND "tenantId"=${a.tenantId}::uuid AND "companyId"=${a.companyId}::uuid ${lock?Prisma.sql`FOR UPDATE`:Prisma.empty}`;
 if(!rows[0])throw orderError('Container unavailable in this context',404);return rows[0];
}
export type OnwardMember={parcelId:string;orderId:string;parcelCode:string;memberId:string;removedAt:Date|null;warehouseId:string|null;holderMembershipId:string|null;pendingOfferId:string|null;stateVersion:number;dispatchHeld:boolean;allocated:boolean;orderStatus:string};
/** Exact frozen membership plus latest canonical custody; no new custody authority. */
export async function onwardMembers(tx:HandlingTx,a:OrderActor,load:PackedLoad):Promise<OnwardMember[]>{
 if(!load.revisionId)throw orderError('A frozen content manifest is required',409);
 return tx.$queryRaw<OnwardMember[]>`
 SELECT r."parcelId",r."orderId",p."parcelCode",r."memberId",m."removedAt",ps."warehouseId",ps."holderMembershipId",ps."pendingOfferId",COALESCE(s.version,0) AS "stateVersion",o.status::text AS "orderStatus",
 EXISTS(SELECT 1 FROM "WarehouseIncident" i WHERE i."tenantId"=r."tenantId" AND i."companyId"=r."companyId" AND i."parcelId"=r."parcelId" AND i."dispatchHold") AS "dispatchHeld",
 EXISTS(SELECT 1 FROM "LinehaulManifestParcel" x WHERE x."tenantId"=r."tenantId" AND x."companyId"=r."companyId" AND x."parcelId"=r."parcelId" AND x."publishedAt" IS NOT NULL AND x."allocationClosedAt" IS NULL AND x."unloadedOperationId" IS NULL AND x."removedAt" IS NULL) AS allocated
 FROM "PackedLoadRevisionParcel" r JOIN "PackedLoadMember" m ON m.id=r."memberId" AND m."tenantId"=r."tenantId" AND m."companyId"=r."companyId"
 JOIN "Parcel" p ON p.id=r."parcelId" AND p."orderId"=r."orderId"
 JOIN "Order" o ON o.id=r."orderId" AND o."tenantId"=r."tenantId" AND o."ownerOrgId"=r."companyId" AND (o."assignedOrgId" IS NULL OR o."assignedOrgId"=r."companyId")
 LEFT JOIN LATERAL(SELECT id,version FROM "WarehouseReceiptSession" s WHERE s."tenantId"=r."tenantId" AND s."companyId"=r."companyId" AND s."orderId"=r."orderId" ORDER BY s."createdAt" DESC,s.id DESC LIMIT 1)s ON true
 LEFT JOIN "WarehouseParcelState" ps ON ps."sessionId"=s.id AND ps."parcelId"=r."parcelId"
 WHERE r."revisionId"=${load.revisionId}::uuid AND r."loadId"=${load.id}::uuid AND r."tenantId"=${a.tenantId}::uuid AND r."companyId"=${a.companyId}::uuid ORDER BY r."parcelId"`;
}
export async function lockOnwardOrders(tx:HandlingTx,a:OrderActor,members:OnwardMember[]){
 for(const id of [...new Set(members.map(m=>m.orderId))].sort()){
  const rows=await tx.$queryRaw<{id:string}[]>`SELECT id FROM "Order" WHERE id=${id}::uuid AND "tenantId"=${a.tenantId}::uuid AND "ownerOrgId"=${a.companyId}::uuid AND ("assignedOrgId" IS NULL OR "assignedOrgId"=${a.companyId}::uuid) FOR UPDATE`;
  if(!rows.length)throw orderError('Current owned shipment required',403);
 }
}
export async function lockOnwardAsset(tx:HandlingTx,a:OrderActor,load:PackedLoad){
 if(load.assetId)await tx.$queryRaw`SELECT id FROM "HandlingAsset" WHERE id=${load.assetId}::uuid AND "tenantId"=${a.tenantId}::uuid AND "companyId"=${a.companyId}::uuid FOR UPDATE`;
}
export function assertWholeAtWarehouse(load:PackedLoad,members:OnwardMember[],warehouseId:string,{holds=true,active=true}={}){
 if(!members.length||members.length>250||members.some(m=>m.warehouseId!==warehouseId||m.holderMembershipId||m.pendingOfferId||m.allocated||(active&&!!m.removedAt)||(holds&&m.dispatchHeld)||['delivered','cancelled','returned'].includes(m.orderStatus)))
  throw orderError('Every exact member must be accounted for at this warehouse, with no competing handover/allocation or applicable hold.',409);
 if(active&&load.status!=='closed')throw orderError('The container was opened or superseded. Use its exact opening workflow.',409);
}
export async function assertNoLiveMovement(tx:HandlingTx,a:OrderActor,loadId:string,except?:string){
 const rows=await tx.$queryRaw<{id:string}[]>`SELECT id FROM "PackedLoadMovement" WHERE "tenantId"=${a.tenantId}::uuid AND "companyId"=${a.companyId}::uuid AND "loadId"=${loadId}::uuid AND status IN ('prepared','draft','published') AND (${except??null}::uuid IS NULL OR id<>${except??null}::uuid)`;
 if(rows.length)throw orderError('A container movement is already reserved. Reconcile or cancel that original movement first.',409);
}

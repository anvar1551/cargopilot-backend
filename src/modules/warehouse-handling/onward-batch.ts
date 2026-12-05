import type {OrderActor} from '../orders-core/shared';
import {orderError} from '../orders-core/shared';
import type {HandlingTx} from './operations';
import {onwardInstalled,onwardLoad} from './onward-context';

/** The assigned trip snapshot, never a guessed latest global movement, resolves a barcode. */
export async function assignedMovement(tx:HandlingTx,a:OrderActor,tripId:string,tripVersion:number,loadId:string,revisionId:string){
 if(!await onwardInstalled(tx))return null;
 const rows=await tx.$queryRaw<{id:string;originWarehouseId:string;nextUnloadWarehouseId:string;status:string;version:number}[]>`
 SELECT v.id,v."originWarehouseId",v."nextUnloadWarehouseId",v.status,v.version FROM "LinehaulPackedLoadSelection" x JOIN "PackedLoadMovement" v ON v.id=x."movementId" AND v."loadId"=x."loadId" AND v."revisionId"=x."revisionId" AND v."tenantId"=x."tenantId" AND v."companyId"=x."companyId" AND v."tripId"=x."tripId"
 WHERE x."tripId"=${tripId}::uuid AND x."tenantId"=${a.tenantId}::uuid AND x."companyId"=${a.companyId}::uuid AND x."loadId"=${loadId}::uuid AND x."revisionId"=${revisionId}::uuid
 AND x."tripVersion"=(SELECT max(s."tripVersion") FROM "LinehaulPackedLoadSelection" s WHERE s."tripId"=x."tripId" AND s."tenantId"=x."tenantId" AND s."companyId"=x."companyId" AND s."tripVersion"<=${tripVersion})`;
 if(rows.length>1)throw orderError('More than one assigned movement matches. Select the exact trip movement before scanning.',409);
 return rows[0]??null;
}
export async function tripHasOnwardMovement(tx:HandlingTx,a:OrderActor,tripId:string){
 if(!await onwardInstalled(tx))return false;
 return (await tx.$queryRaw<{ok:boolean}[]>`SELECT EXISTS(SELECT 1 FROM "PackedLoadMovement" WHERE "tripId"=${tripId}::uuid AND "tenantId"=${a.tenantId}::uuid AND "companyId"=${a.companyId}::uuid) AS ok`)[0]?.ok===true;
}
export async function lockBatchLoads(tx:HandlingTx,a:OrderActor,preparationId:string){
 const rows=await tx.$queryRaw<{id:string}[]>`SELECT DISTINCT l.id FROM "HandlingPreparationScan" s JOIN "PackedLoadRevision" r ON r.id=s."loadRevisionId" AND r."tenantId"=s."tenantId" AND r."companyId"=s."companyId" JOIN "PackedLoad" l ON l.id=r."loadId" AND l."tenantId"=r."tenantId" AND l."companyId"=r."companyId" WHERE s."preparationId"=${preparationId}::uuid AND s."tenantId"=${a.tenantId}::uuid AND s."companyId"=${a.companyId}::uuid AND s."removedAt" IS NULL ORDER BY l.id`;
 for(const r of rows)await onwardLoad(tx,a,r.id,true);
}

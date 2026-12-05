import {onwardInstalled} from '../warehouse-handling/onward-context';
import {Prisma} from '@prisma/client';
import type {TripActor} from './access';

/** Additive, minimized read model; no current packed membership is substituted for a frozen revision. */
export async function driverCargoProjection(tx:Prisma.TransactionClient,a:TripActor,tripId:string,version:number,parcelIds:string[]){
 if(a.profile!=='linehaul-driver.v1')return {};
 const installed=(await tx.$queryRaw<{ok:boolean}[]>`SELECT to_regclass('"LinehaulPackedLoadSelection"') IS NOT NULL AS ok`)[0]?.ok;
 const containers=installed&&parcelIds.length?await tx.$queryRaw<{id:string;barcode:string;kind:string;revisionId:string;parcelIds:string[]}[]>`
 SELECT l.id,l.barcode,l.kind,x."revisionId",array_agg(DISTINCT p."parcelId") AS "parcelIds"
 FROM "LinehaulPackedLoadSelection" x JOIN "PackedLoad" l ON l.id=x."loadId" AND l."tenantId"=x."tenantId" AND l."companyId"=x."companyId"
 JOIN "PackedLoadRevisionParcel" p ON p."revisionId"=x."revisionId" AND p."loadId"=x."loadId" AND p."tenantId"=x."tenantId" AND p."companyId"=x."companyId"
 WHERE x."tripId"=${tripId}::uuid AND x."tenantId"=${a.tenantId}::uuid AND x."companyId"=${a.companyId}::uuid AND p."parcelId"=ANY(${parcelIds}::uuid[]) AND x."tripVersion"=(SELECT max(y."tripVersion") FROM "LinehaulPackedLoadSelection" y WHERE y."tripId"=x."tripId" AND y."tenantId"=x."tenantId" AND y."companyId"=x."companyId" AND y."tripVersion"<=${version})
 GROUP BY l.id,l.barcode,l.kind,x."revisionId" ORDER BY l.id`:[];
 const coverage=(await tx.$queryRaw<{ok:boolean}[]>`SELECT to_regclass('"LinehaulRouteSelection"') IS NOT NULL AS ok`)[0]?.ok;
 const destinations=coverage&&parcelIds.length?await tx.$queryRaw<{orderId:string;name:string|null;warehouseId:string;shipmentStatus:string}[]>`
 SELECT r."orderId",CASE WHEN r."finalWarehouseId"=ANY(${a.warehouseIds}::uuid[]) THEN w.name ELSE NULL END AS name,r."finalWarehouseId" AS "warehouseId",ord.status AS "shipmentStatus"
 FROM "LinehaulRouteSelection" r JOIN "Warehouse" w ON w.id=r."finalWarehouseId" AND w."tenantId"=r."tenantId"
 JOIN "Order" ord ON ord.id=r."orderId" AND ord."tenantId"=r."tenantId" AND ord."ownerOrgId"=r."companyId"
 WHERE r."tripId"=${tripId}::uuid AND r."tenantId"=${a.tenantId}::uuid AND r."companyId"=${a.companyId}::uuid AND r."finalWarehouseId"=ANY(${a.warehouseIds}::uuid[])
 AND r."tripVersion"=(SELECT max(s."tripVersion") FROM "LinehaulRouteSelection" s WHERE s."tripId"=r."tripId" AND s."tenantId"=r."tenantId" AND s."companyId"=r."companyId" AND s."tripVersion"<=${version})
 AND EXISTS(SELECT 1 FROM "LinehaulManifestParcel" m WHERE m."tripId"=r."tripId" AND m."orderId"=r."orderId" AND m."tenantId"=r."tenantId" AND m."companyId"=r."companyId" AND m."removedAt" IS NULL AND m."parcelId"=ANY(${parcelIds}::uuid[]))`:[];
 const movementContext=await onwardInstalled(tx)&&containers.length?await tx.$queryRaw<{loadId:string;originalPacking:string|null;originalNextUnload:string|null;movementOrigin:string|null;movementNextUnload:string|null}[]>`SELECT l.id AS "loadId",(SELECT w.name FROM "Warehouse" w WHERE w.id=l."originWarehouseId" AND w."tenantId"=l."tenantId" AND w.id=ANY(${a.warehouseIds}::uuid[])) AS "originalPacking",(SELECT w.name FROM "Warehouse" w WHERE w.id=l."nextUnloadWarehouseId" AND w."tenantId"=l."tenantId" AND w.id=ANY(${a.warehouseIds}::uuid[])) AS "originalNextUnload",(SELECT w.name FROM "Warehouse" w WHERE w.id=m."originWarehouseId" AND w."tenantId"=l."tenantId" AND w.id=ANY(${a.warehouseIds}::uuid[])) AS "movementOrigin",(SELECT w.name FROM "Warehouse" w WHERE w.id=m."nextUnloadWarehouseId" AND w."tenantId"=l."tenantId" AND w.id=ANY(${a.warehouseIds}::uuid[])) AS "movementNextUnload" FROM "LinehaulPackedLoadSelection" x JOIN "PackedLoad" l ON l.id=x."loadId" AND l."tenantId"=x."tenantId" AND l."companyId"=x."companyId" LEFT JOIN "PackedLoadMovement" m ON m.id=x."movementId" AND m."tripId"=x."tripId" AND m."tenantId"=x."tenantId" AND m."companyId"=x."companyId" WHERE x."tripId"=${tripId}::uuid AND x."tenantId"=${a.tenantId}::uuid AND x."companyId"=${a.companyId}::uuid AND x."tripVersion"=(SELECT max(y."tripVersion") FROM "LinehaulPackedLoadSelection" y WHERE y."tripId"=x."tripId" AND y."tenantId"=x."tenantId" AND y."companyId"=x."companyId" AND y."tripVersion"<=${version})`:[];
 return {containers:containers.map(c=>{const m=movementContext.find(m=>m.loadId===c.id);return m?{...c,originalPacking:m.originalPacking,originalNextUnload:m.originalNextUnload,movementOrigin:m.movementOrigin,movementNextUnload:m.movementNextUnload}:c;}),destinations};
}

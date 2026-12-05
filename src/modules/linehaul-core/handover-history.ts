import {Prisma} from '@prisma/client';
import type {TripActor} from './access';

type RecordedEvent={id:string;operationId:string;kind:string;createdAt:Date|null;parcelId:string;parcelCode:string;warehouseName:string|null;driverName:string|null;mode:string|null};
/** Canonical parcel events only. Operation identity deduplicates retries, not quantities. */
export function projectHandoverHistory(rows:RecordedEvent[]){
 const groups=new Map<string,{key:string;kind:string;at:string|null;warehouse:string|null;driver:string|null;parcelCodes:string[];sealedParcelCodes:string[];individualParcelCodes:string[];receipt:boolean;tie:string}>();
 for(const r of [...rows].sort((a,b)=>(a.createdAt?.getTime()??Infinity)-(b.createdAt?.getTime()??Infinity)||a.id.localeCompare(b.id))){
  const key=r.operationId+':'+r.kind;
  let g=groups.get(key);if(!g){g={key,kind:r.kind,at:r.createdAt?.toISOString()??null,warehouse:r.warehouseName,driver:r.driverName,parcelCodes:[],sealedParcelCodes:[],individualParcelCodes:[],receipt:['accept-load','receipt'].includes(r.kind),tie:r.id};groups.set(key,g);}
  if(!g.parcelCodes.includes(r.parcelCode))g.parcelCodes.push(r.parcelCode);
  if(r.mode==='sealed-manifest'&&!g.sealedParcelCodes.includes(r.parcelCode))g.sealedParcelCodes.push(r.parcelCode);
  if(r.mode==='individual'&&!g.individualParcelCodes.includes(r.parcelCode))g.individualParcelCodes.push(r.parcelCode);
 }
 return [...groups.values()].map(({tie,...g})=>({...g,quantity:g.parcelCodes.length}));
}

/** Caller has freshly authorized the driver and the entire trip. Never expose snapshots or raw intent. */
export async function driverHandoverHistory(tx:Prisma.TransactionClient,a:TripActor,tripId:string,parcelIds:string[]){
 if(a.profile!=='linehaul-driver.v1'||!parcelIds.length)return undefined;
 const rows=await tx.$queryRaw<RecordedEvent[]>`
 SELECT e.id,e."operationId",e.kind,e."createdAt",e."parcelId",p."parcelCode",
 CASE WHEN o."warehouseId"=ANY(${a.warehouseIds}::uuid[]) THEN w.name ELSE NULL END AS "warehouseName",
 CASE WHEN o."warehouseId"=ANY(${a.warehouseIds}::uuid[]) AND cm.id=t."driverMembershipId" THEN u.name ELSE NULL END AS "driverName",
 (SELECT mode->>'mode' FROM jsonb_array_elements(COALESCE(e."afterState"->'evidenceModes','[]'::jsonb)) mode WHERE mode->>'parcelId'=e."parcelId"::text LIMIT 1) AS mode
 FROM "LinehaulTrip" t JOIN "LinehaulManifestParcel" m ON m."tripId"=t.id AND m."tenantId"=t."tenantId" AND m."companyId"=t."companyId" AND m."removedAt" IS NULL
 JOIN "WarehouseParcelEvent" e ON e."parcelId"=m."parcelId"
 JOIN "WarehouseReceiptSession" s ON s.id=e."sessionId" AND s."tenantId"=t."tenantId" AND s."companyId"=t."companyId" AND s."orderId"=m."orderId"
 JOIN "Parcel" p ON p.id=e."parcelId" AND p."orderId"=s."orderId"
 LEFT JOIN "WarehouseReceiptOffer" o ON o.id=COALESCE(e."beforeState"->>'pendingOfferId',e."afterState"->>'offerId')::uuid AND o."sessionId"=s.id AND o."tenantId"=s."tenantId" AND o."companyId"=s."companyId"
 LEFT JOIN "Warehouse" w ON w.id=o."warehouseId" AND w."tenantId"=s."tenantId"
 LEFT JOIN "CompanyMembership" cm ON cm.id=t."driverMembershipId" AND cm."tenantId"=t."tenantId" AND cm."companyId"=t."companyId"
 LEFT JOIN "User" u ON u.id=cm."userId"
 WHERE t.id=${tripId}::uuid AND t."tenantId"=${a.tenantId}::uuid AND t."companyId"=${a.companyId}::uuid AND t."driverMembershipId"=${a.companyMembershipId}::uuid
 AND e."parcelId"=ANY(${parcelIds}::uuid[]) AND (o."linehaulTripId"=t.id OR e."afterState"->>'tripId'=t.id::text)
 AND e.kind IN ('offer-load','accept-load','offer-unload','cancel','receipt') ORDER BY e."createdAt",e.id`;
 return projectHandoverHistory(rows);
}

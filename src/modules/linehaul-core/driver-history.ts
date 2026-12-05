import {Prisma} from '@prisma/client';
import {z} from 'zod';
import prisma from '../../config/prismaClient';
import {orderError,type OrderActor} from '../orders-core/shared';
import {canonicalHash,uuid} from '../orders-core/receiving/policy';
import {requireTripActor,tripWarehouseScope} from './access';

const date=z.string().regex(/^\d{4}-\d{2}-\d{2}$/).refine(v=>!Number.isNaN(Date.parse(v))&&new Date(v).toISOString().slice(0,10)===v);
export const driverHistoryQuery=z.object({view:z.enum(['active','history']).default('active'),search:z.string().trim().max(120).default(''),status:z.enum(['completed','cancelled']).optional(),warehouseId:uuid.optional(),from:date.optional(),to:date.optional(),timezone:z.string().max(80).default('Asia/Tashkent').refine(v=>{try{new Intl.DateTimeFormat('en',{timeZone:v});return true;}catch{return false;}}),after:z.string().max(700).optional(),limit:z.coerce.number().int().min(1).max(25).default(15)}).strict().refine(v=>!v.from||!v.to||v.from<=v.to,{message:'Date range is reversed'});

/** Separate opt-in contract; legacy planner/warehouse discovery and UUID cursors remain unchanged. */
export async function driverTripHistory(requested:OrderActor,raw:unknown){
 const p=driverHistoryQuery.parse(raw);
 return prisma.$transaction(async tx=>{
  const a=await requireTripActor(tx,requested,'linehaul.trip.view');
  if(a.profile!=='linehaul-driver.v1')throw orderError('Assigned driver history required',403);
  if(p.warehouseId)tripWarehouseScope(a,[p.warehouseId]);
  const basis=canonicalHash({...p,after:undefined,tenantId:a.tenantId,companyId:a.companyId,membershipId:a.companyMembershipId,warehouseIds:[...a.warehouseIds].sort()});
  let cursor:{at:string;id:string}|null=null;
  if(p.after){try{const c=JSON.parse(Buffer.from(p.after,'base64url').toString());if(c.basis!==basis||!z.string().datetime().safeParse(c.at).success||!uuid.safeParse(c.id).success)throw Error();cursor=c;}catch{throw orderError('History filters changed; restart this list',409);}}
  const handling=(await tx.$queryRaw<{ok:boolean}[]>`SELECT to_regclass('"LinehaulPackedLoadSelection"') IS NOT NULL AS ok`)[0]?.ok;
  const bagSearch=handling?Prisma.sql`EXISTS(SELECT 1 FROM "LinehaulPackedLoadSelection" x JOIN "PackedLoad" l ON l.id=x."loadId" AND l."tenantId"=x."tenantId" AND l."companyId"=x."companyId" WHERE x."tripId"=t.id AND x."tenantId"=t."tenantId" AND x."companyId"=t."companyId" AND x."tripVersion"=(SELECT max(y."tripVersion") FROM "LinehaulPackedLoadSelection" y WHERE y."tripId"=t.id AND y."tenantId"=t."tenantId" AND y."companyId"=t."companyId" AND y."tripVersion"<=t.version) AND strpos(lower(l.barcode),lower(${p.search}))>0)`:Prisma.sql`false`;
  const rows=await tx.$queryRaw<{id:string;reference:string;status:string;plannedDepartureAt:Date|null;departureTimezone:string;sortAt:Date;terminalAt:Date|null;parcelCount:number;stops:{id:string;name:string;arrivedAt:string|null;departedAt:string|null}[]}[]>`
   SELECT t.id,t.reference,t.status,t."plannedDepartureAt",t."departureTimezone",terminal.at AS "terminalAt",date_trunc('milliseconds',COALESCE(terminal.at,t."plannedDepartureAt",t."createdAt")) AS "sortAt",
   (SELECT count(*)::int FROM "LinehaulManifestParcel" m WHERE m."tripId"=t.id AND m."tenantId"=t."tenantId" AND m."companyId"=t."companyId" AND m."removedAt" IS NULL) AS "parcelCount",
   (SELECT jsonb_agg(jsonb_build_object('id',s.id,'name',w.name,'arrivedAt',g."arrivedAt",'departedAt',g."departedAt") ORDER BY s.sequence) FROM "LinehaulTripStop" s JOIN "Warehouse" w ON w.id=s."warehouseId" AND w."tenantId"=s."tenantId" LEFT JOIN "LinehaulStopProgress" g ON g."stopId"=s.id AND g."tripId"=t.id WHERE s."tripId"=t.id AND s."tenantId"=t."tenantId" AND s."companyId"=t."companyId" AND s."removedAt" IS NULL) AS stops
   FROM "LinehaulTrip" t LEFT JOIN LATERAL(SELECT max(e."createdAt") AS at FROM "LinehaulTripEvent" e WHERE e."tripId"=t.id AND e."tenantId"=t."tenantId" AND e."companyId"=t."companyId" AND e.kind IN ('complete','withdraw')) terminal ON true
   WHERE t."tenantId"=${a.tenantId}::uuid AND t."companyId"=${a.companyId}::uuid AND t."driverMembershipId"=${a.companyMembershipId}::uuid
   AND t.status IN (${Prisma.join(p.view==='history'?p.status?[p.status==='cancelled'?'withdrawn':'completed']:['completed','withdrawn']:['published','accepted','in_progress'])})
   AND NOT EXISTS(SELECT 1 FROM "LinehaulTripStop" s WHERE s."tripId"=t.id AND s."removedAt" IS NULL AND s."warehouseId"<>ALL(${a.warehouseIds}::uuid[]))
   AND (${p.warehouseId??null}::uuid IS NULL OR EXISTS(SELECT 1 FROM "LinehaulTripStop" s WHERE s."tripId"=t.id AND s."removedAt" IS NULL AND s."warehouseId"=${p.warehouseId??null}::uuid))
   AND (${p.from??null}::date IS NULL OR terminal.at>=(${p.from??null}::date::timestamp AT TIME ZONE ${p.timezone}))
   AND (${p.to??null}::date IS NULL OR terminal.at<((${p.to??null}::date+1)::timestamp AT TIME ZONE ${p.timezone}))
   AND (${p.search}='' OR strpos(lower(t.reference),lower(${p.search}))>0 OR EXISTS(SELECT 1 FROM "LinehaulTripStop" s JOIN "Warehouse" w ON w.id=s."warehouseId" AND w."tenantId"=s."tenantId" WHERE s."tripId"=t.id AND s."removedAt" IS NULL AND strpos(lower(w.name),lower(${p.search}))>0) OR EXISTS(SELECT 1 FROM "LinehaulManifestParcel" m JOIN "Parcel" x ON x.id=m."parcelId" AND x."orderId"=m."orderId" WHERE m."tripId"=t.id AND m."tenantId"=t."tenantId" AND m."companyId"=t."companyId" AND m."removedAt" IS NULL AND strpos(lower(x."parcelCode"),lower(${p.search}))>0) OR ${bagSearch})
   AND (${cursor?.at??null}::timestamptz IS NULL OR (date_trunc('milliseconds',COALESCE(terminal.at,t."plannedDepartureAt",t."createdAt")),t.id)<(${cursor?.at??null}::timestamptz,${cursor?.id??null}::uuid))
   ORDER BY "sortAt" DESC,t.id DESC LIMIT ${p.limit+1}`;
  const items=rows.slice(0,p.limit),last=items[items.length-1];
  return {contract:'driver-trip-history.v1',timezone:p.timezone,dateMeaning:'Completion / cancellation date',items,nextCursor:rows.length>p.limit&&last?Buffer.from(JSON.stringify({basis,at:last.sortAt.toISOString(),id:last.id})).toString('base64url'):null};
 },{maxWait:3000,timeout:15000});
}

import type {Prisma} from '@prisma/client';
import type {AccessSnapshot} from '../../identity-access/types';
import prisma from '../../../config/prismaClient';
import {acceptedDrivers} from '../../identity-access/application/driver-eligibility';
import {orderScopeFromSnapshot} from '../../identity-access/access-control';
import {requireTripActor,tripWarehouseScope,type TripActor} from '../../linehaul-core/access';
import {requireLocationActor,type LocationActor} from '../manager-access';
import {locationStore} from '../realtime-v2/runtime';
import {locationStaleMs,locationPresentationMs} from '../realtime-v2/bounds';
import type {Fence,Position} from '../realtime-v2/store';
import {parseManagerQuery,selectLocationDrivers,locationKey,orderScopeDenied,type ManagerWork} from './manager-location-projection';
import {failure} from './shift-contract';

type RosterRow={id:string;userId:string;shiftId:string|null;startedAt:Date|null;endedAt:Date|null};
export type LiveRead={control:Fence|null;position:Position|null;expiresAt?:number};
export type Admission={actor:LocationActor;rows:RosterRow[];stamp:string;asOf:string;checkedFrom:number;orderScope:Prisma.OrderWhereInput;tripActor:TripActor|null};
export type Presentation={at:string;names:Map<string,string>;work:Map<string,ManagerWork[]>;complete:boolean};
export const managerReadStats={admissions:0,presentations:0,workAdmissions:0,liveDriversRead:0,eventDriversRead:0,snapshotDriversRead:0};
const rejectUnexpected=(error:unknown)=>{if(![403,404].includes((error as {statusCode:number}).statusCode))throw error;};
const options={isolationLevel:'RepeatableRead' as const,timeout:15000};
function canonical(value:unknown):unknown{if(value instanceof Date)return value.toISOString();if(Array.isArray(value))return value.map(canonical).sort((a,b)=>JSON.stringify(a).localeCompare(JSON.stringify(b)));if(value&&typeof value==='object')return Object.fromEntries(Object.entries(value).sort(([a],[b])=>a.localeCompare(b)).map(([key,item])=>[key,canonical(item)]));return value;}


/** Fresh security/lifecycle only. No order/trip presentation is loaded here. */
export async function managerAdmission(actor:any):Promise<Admission>{
 const checkedFrom=Date.now();managerReadStats.admissions++;
 return prisma.$transaction(async tx=>{
  const a=await requireLocationActor(tx,actor,'drivers.location.view');
  if(a.driverMembershipIds.length>100)failure('LOCATION_COVERAGE_LIMIT',422);
  const accepted=await acceptedDrivers(tx,{tenantId:a.tenantId!,companyId:a.companyId!},a.driverMembershipIds,'drivers.telemetry');
  const rows=await tx.$queryRaw<RosterRow[]>`SELECT m.id,m."userId",s.id AS "shiftId",s."startedAt",s."endedAt" FROM "CompanyMembership" m LEFT JOIN "DriverTrackingShift" s ON s."membershipId"=m.id AND s."tenantId"=m."tenantId" AND s."companyId"=m."companyId" AND s."endedAt" IS NULL WHERE m."tenantId"=${a.tenantId}::uuid AND m."companyId"=${a.companyId}::uuid AND m.id=ANY(${accepted.map(d=>d.id)}::uuid[]) AND m.status='active' ORDER BY m.id LIMIT 101`;
  if(rows.length>100)failure('LOCATION_COVERAGE_LIMIT',422);
  const orderScope=orderScopeFromSnapshot(a as unknown as AccessSnapshot,a.id,'shipment.view',false);
  let tripActor:TripActor|null=null;try{tripActor=await requireTripActor(tx,a,'linehaul.trip.view');}catch(error){rejectUnexpected(error);}
  // A comparison fingerprint is never authority: all its inputs are freshly admitted.
  const stamp=JSON.stringify(canonical({viewerVersion:a.authorityVersion,profiles:a.authorizedProfiles,driverIds:a.driverMembershipIds,orderScope,trip:tripActor&&{version:tripActor.authorityVersion,grantId:tripActor.grantId,profile:tripActor.profile,warehouses:tripActor.warehouseIds},drivers:accepted.map(d=>({membership:d.id,user:d.userId,tenantMembership:d.tenantMembershipId,profile:d.profileRevision}))}));
  return {actor:a,rows,stamp,orderScope,tripActor,checkedFrom,asOf:new Date().toISOString()};
 },options);
}

const orderSelect={id:true,orderNumber:true,assignedDriverId:true,currentWarehouseId:true,status:true,updatedAt:true,custodyActions:{orderBy:{sequence:'desc' as const},take:1,select:{driverMembershipId:true,driverUserId:true,phase:true}}} as const;
function orderTypes(o:any,membership:string):('pickup'|'last-mile')[]{const c=o.custodyActions[0],types:('pickup'|'last-mile')[]=[];
 if(!o.currentWarehouseId&&['assigned','pickup_in_progress','picked_up'].includes(o.status)&&(!c||(['pickup-held','pickup-offered'].includes(c.phase)&&c.driverMembershipId===membership&&c.driverUserId===o.assignedDriverId)))types.push('pickup');
 if(c&&['last-mile-offered','last-mile'].includes(c.phase)&&c.driverMembershipId===membership&&c.driverUserId===o.assignedDriverId)types.push('last-mile');return types;
}
const orderWhere=(a:Admission):Prisma.OrderWhereInput=>({AND:[a.orderScope,{tenantId:a.actor.tenantId!,ownerOrgId:a.actor.companyId!,assignedDriverId:{in:a.rows.map(r=>r.userId)},status:{in:['assigned','pickup_in_progress','picked_up','out_for_delivery','at_warehouse']}}]});
const custodyWhere=(a:Admission)=>({tenantId:a.actor.tenantId!,companyId:a.actor.companyId!});
/** Initial/explicit/invalidation/interval presentation only. All trip details are batched. */
export async function managerPresentation(a:Admission):Promise<Presentation>{
 managerReadStats.presentations++;
 return prisma.$transaction(async tx=>{
  const names=await tx.$queryRaw<{id:string;name:string}[]>`SELECT m.id,u.name FROM "CompanyMembership" m JOIN "User" u ON u.id=m."userId" WHERE m."tenantId"=${a.actor.tenantId}::uuid AND m."companyId"=${a.actor.companyId}::uuid AND m.id=ANY(${a.rows.map(r=>r.id)}::uuid[]) AND m.status='active' ORDER BY m.id`;
  const work=new Map<string,ManagerWork[]>(),byUser=new Map(a.rows.map(r=>[r.userId,r.id]));const push=(id:string,w:ManagerWork)=>work.set(id,[...(work.get(id)??[]),w]);
  const orderAllowed=!orderScopeDenied(a.orderScope);
  if(orderAllowed){const orders=await tx.order.findMany({where:orderWhere(a),select:{...orderSelect,custodyActions:{...orderSelect.custodyActions,where:custodyWhere(a)}},orderBy:{id:'asc'},take:201});if(orders.length>200)failure('WORK_COVERAGE_LIMIT',422);
   for(const o of orders){const m=byUser.get(o.assignedDriverId!);if(!m)continue;for(const type of orderTypes(o,m))push(m,{kind:'order',type,objectId:o.id,reference:o.orderNumber,revision:o.updatedAt.toISOString(),label:type==='pickup'?'Pickup assignment':o.custodyActions[0]?.phase==='last-mile-offered'?'Offered for last mile':'Last-mile delivery'});}
  }
  if(a.tripActor){const trips=await tx.$queryRaw<{id:string;driverMembershipId:string;reference:string;version:number;vehicleId:string|null}[]>`SELECT id,"driverMembershipId",reference,version,"vehicleId" FROM "LinehaulTrip" WHERE "tenantId"=${a.actor.tenantId}::uuid AND "companyId"=${a.actor.companyId}::uuid AND "driverMembershipId"=ANY(${a.rows.map(r=>r.id)}::uuid[]) AND status IN ('published','in_progress') ORDER BY id LIMIT 101`;
   if(trips.length>100)failure('WORK_COVERAGE_LIMIT',422);
   if(trips.length){const stops=await tx.$queryRaw<{tripId:string;warehouseId:string;name:string}[]>`SELECT s."tripId",s."warehouseId",w.name FROM "LinehaulTripStop" s JOIN "Warehouse" w ON w.id=s."warehouseId" AND w."tenantId"=s."tenantId" WHERE s."tenantId"=${a.actor.tenantId}::uuid AND s."companyId"=${a.actor.companyId}::uuid AND s."tripId"=ANY(${trips.map(t=>t.id)}::uuid[]) AND s."removedAt" IS NULL ORDER BY s."tripId",s.sequence LIMIT 2001`;if(stops.length>2000)failure('WORK_COVERAGE_LIMIT',422);
    const vehicles=await tx.linehaulVehicle.findMany({where:{tenantId:a.actor.tenantId!,companyId:a.actor.companyId!,id:{in:trips.flatMap(t=>t.vehicleId?[t.vehicleId]:[])}},select:{id:true,registrationRef:true}});
    for(const trip of trips){const route=stops.filter(s=>s.tripId===trip.id);try{tripWarehouseScope(a.tripActor,route.map(s=>s.warehouseId));if(a.tripActor.profile==='linehaul-driver.v1'&&trip.driverMembershipId!==a.tripActor.companyMembershipId)failure('TRIP_NOT_AVAILABLE',403);}catch(error){rejectUnexpected(error);continue;}const vehicle=vehicles.find(v=>v.id===trip.vehicleId);push(trip.driverMembershipId,{kind:'trip',type:'linehaul',objectId:trip.id,reference:trip.reference,revision:String(trip.version),label:route.map(s=>s.name).join(' → '),...(vehicle?{vehicleLabel:vehicle.registrationRef}:{})});}
   }
  }
  return {at:new Date().toISOString(),names:new Map(names.map(r=>[r.id,r.name])),work,complete:orderAllowed&&!!a.tripActor};
 },options);
}

/** Batched current object admission for already visible work, not work presentation.
 * New assignments are discovered at the bounded presentation refresh. */
export async function managerWorkCurrent(a:Admission,p:Presentation){
 managerReadStats.workAdmissions++;
 const entries=[...p.work.entries()].flatMap(([membership,work])=>work.map(w=>({membership,w}))),orders=entries.filter(e=>e.w.kind==='order'),trips=entries.filter(e=>e.w.kind==='trip');
 if(!entries.length)return true;
 return prisma.$transaction(async tx=>{
  if(orders.length){if(orderScopeDenied(a.orderScope))return false;const rows=await tx.order.findMany({where:{AND:[orderWhere(a),{id:{in:orders.map(e=>e.w.objectId)}}]},select:{id:true,assignedDriverId:true,currentWarehouseId:true,status:true,updatedAt:true,custodyActions:{...orderSelect.custodyActions,where:custodyWhere(a)}},take:201});for(const e of orders){const r=rows.find(r=>r.id===e.w.objectId);if(!r||r.updatedAt.toISOString()!==e.w.revision||a.rows.find(d=>d.id===e.membership)?.userId!==r.assignedDriverId||!orderTypes(r,e.membership).includes(e.w.type as 'pickup'|'last-mile'))return false;}}
  if(trips.length){if(!a.tripActor)return false;const rows=await tx.$queryRaw<{id:string;version:number;driverMembershipId:string}[]>`SELECT id,version,"driverMembershipId" FROM "LinehaulTrip" WHERE "tenantId"=${a.actor.tenantId}::uuid AND "companyId"=${a.actor.companyId}::uuid AND id=ANY(${trips.map(e=>e.w.objectId)}::uuid[]) AND status IN ('published','in_progress') LIMIT 101`;for(const e of trips){const r=rows.find(r=>r.id===e.w.objectId);if(!r||String(r.version)!==e.w.revision||r.driverMembershipId!==e.membership)return false;}}
  return true;
 },options);
}

export async function managerLive(a:Admission,ids:string[],kind:'event'|'snapshot'='snapshot'){const rows=a.rows.filter(r=>ids.includes(r.id)&&r.shiftId&&!r.endedAt);managerReadStats.liveDriversRead+=rows.length;managerReadStats[kind==='event'?'eventDriversRead':'snapshotDriversRead']+=rows.length;const store=await locationStore(),values=await store.readMany(rows.map(r=>({tenantId:a.actor.tenantId!,companyId:a.actor.companyId!,membershipId:r.id})));return new Map(rows.map((r,i)=>[r.id,values[i]]));}
export async function confirmLiveShifts(a:Admission,ids:string[]){const shifts=a.rows.filter(r=>ids.includes(r.id)&&r.shiftId&&!r.endedAt);if(!shifts.length)return new Set<string>();const rows=await prisma.$queryRaw<{id:string}[]>`SELECT id FROM "DriverTrackingShift" WHERE "tenantId"=${a.actor.tenantId}::uuid AND "companyId"=${a.actor.companyId}::uuid AND id=ANY(${shifts.map(r=>r.shiftId)}::uuid[]) AND "endedAt" IS NULL`;return new Set(rows.map(r=>r.id));}
export function managerView(a:Admission,p:Presentation,live:Map<string,LiveRead>,raw:unknown){
 const now=Date.now();const drivers=a.rows.map(r=>{const current=live.get(r.id),on=!!r.shiftId&&!r.endedAt,c=on&&current?.control?.shiftId===r.shiftId?current.control:null,point=c&&current?.position?.shiftId===r.shiftId&&now<(current.expiresAt??0)?current.position:null;
  return {key:locationKey(a.actor.tenantId+':'+a.actor.companyId+':'+r.id),name:p.names.get(r.id)??'Driver',shift:on?{key:locationKey(r.shiftId+':'+(c?.generation??'unnegotiated')),startedAt:r.startedAt}:null,status:!on?'off-shift':!point?'no-location':now-Date.parse(point.observedAt)>locationStaleMs()?'stale':'recent',sequence:c?.sequence??0,sampleKey:point?locationKey(point.sampleId):null,observedAt:point?.observedAt??null,receivedAt:point?.receivedAt??null,heartbeatAt:c?.heartbeatAt??null,accuracyM:point?.accuracyM??null,position:point?{lat:point.lat,lng:point.lng}:null,vehicleType:'unknown' as const,work:p.work.get(r.id)??[],workCoverage:p.complete?'authorized':'partial-or-unavailable'};
 });return {contract:'manager-location.v1',asOf:new Date().toISOString(),presentationAsOf:p.at,presentationRefreshMs:locationPresentationMs(),delivery:'sse' as const,pollIntervalMs:15000,staleAfterMs:locationStaleMs(),contactAfterMs:90000,...selectLocationDrivers(drivers,raw),coverage:{complete:true,maximum:100,roster:'exact accepted driver scope',work:p.complete?'authorized':'partial-or-unavailable',coordinates:'authorized last-known; stale labelled',vehicleType:'not recorded by current registry'}};
}
export async function managerSnapshot(actor:any,raw:unknown){const q=parseManagerQuery(raw).query;const a=await managerAdmission(actor),p=await managerPresentation(a),live=await managerLive(a,a.rows.map(r=>r.id)),current=await managerAdmission(actor);if(current.stamp!==a.stamp)failure('LOCATION_SCOPE_CHANGED',403);return managerView(current,p,live,q);}

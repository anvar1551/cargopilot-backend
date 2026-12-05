import {locationV2} from '../realtime-v2/runtime';
import prisma from '../../../config/prismaClient';
import {requireLocationActor} from '../manager-access';
import {requireAcceptedDriver} from '../../identity-access/application/driver-eligibility';
import {buildMembershipOrderScopeWhere} from '../../identity-access/access-control';
import {requireTripActor,tripWarehouseScope} from '../../linehaul-core/access';
import {loadTrip} from '../../linehaul-core/service';
import {failure} from './shift-contract';
import {parseManagerQuery,selectLocationDrivers,locationKey as key,type ManagerWork} from './manager-location-projection';
export {managerQuery,selectLocationDrivers} from './manager-location-projection';
export type {ManagerWork} from './manager-location-projection';
import {managerSnapshot} from './manager-live-read';
const denial=(e:any)=>{if(![403,404].includes(e.statusCode))throw e;};
export function managerLocations(actor:any,raw:unknown){return locationV2()?managerSnapshot(actor,raw):legacyManagerLocations(actor,raw);}
/** Location and work grants are independent; no role label, email or order is tracking authority. */
async function legacyManagerLocations(actor:any,raw:unknown){
 const q=parseManagerQuery(raw).query;
 let admittedScope="";
 const result=await prisma.$transaction(async tx=>{
  const a=await requireLocationActor(tx,actor,'drivers.location.view');
  admittedScope=JSON.stringify([a.authorityVersion,a.driverMembershipIds]);
  const clock=(await tx.$queryRaw<any[]>`SELECT clock_timestamp() AS now`)[0].now as Date;
  const rows=await tx.$queryRaw<any[]>`SELECT m.id,m."userId",u.name,s.id AS "shiftId",s."startedAt",s."endedAt",v.sequence,v."sampleId",v."observedAt",v."receivedAt",v."heartbeatAt",v."accuracyM",v.lat,v.lng FROM "CompanyMembership" m JOIN "User" u ON u.id=m."userId" LEFT JOIN LATERAL (SELECT s.* FROM "DriverTrackingShift" s WHERE s."tenantId"=m."tenantId" AND s."companyId"=m."companyId" AND s."membershipId"=m.id ORDER BY s."startedAt" DESC,s.id DESC LIMIT 1) s ON true LEFT JOIN "DriverTrackingState" v ON v."shiftId"=s.id AND v."tenantId"=m."tenantId" AND v."companyId"=m."companyId" AND v."membershipId"=m.id WHERE m."tenantId"=${a.tenantId}::uuid AND m."companyId"=${a.companyId}::uuid AND m.id=ANY(${a.driverMembershipIds}::uuid[]) AND m.status='active' ORDER BY m.id LIMIT 101`;
  if(rows.length>100)failure('LOCATION_COVERAGE_LIMIT',422);
  const eligible=[];for(const row of rows){try{await requireAcceptedDriver(tx,{tenantId:a.tenantId!,companyId:a.companyId!},row.id,undefined,'drivers.telemetry');eligible.push(row);}catch(e){denial(e);}}
  const byMember=new Map<string,ManagerWork[]>(),byUser=new Map(eligible.map(r=>[r.userId,r.id]));let orderWork=false,tripWork=false;
  try{const scope=await buildMembershipOrderScopeWhere(actor,'shipment.view');if(scope&&scope.id!=='__no_access__'){
   const orders=await tx.order.findMany({where:{AND:[scope,{tenantId:a.tenantId!,ownerOrgId:a.companyId!,assignedDriverId:{in:[...byUser.keys()]},status:{in:['assigned','pickup_in_progress','picked_up','out_for_delivery','at_warehouse']}}]},select:{id:true,orderNumber:true,assignedDriverId:true,currentWarehouseId:true,status:true,updatedAt:true,custodyActions:{where:{tenantId:a.tenantId!,companyId:a.companyId!},orderBy:{sequence:'desc'},take:1,select:{driverMembershipId:true,driverUserId:true,phase:true}}},take:201,orderBy:{id:'asc'}});
   if(orders.length>200)failure('WORK_COVERAGE_LIMIT',422);orderWork=true;
   for(const o of orders){const membership=byUser.get(o.assignedDriverId!),c=o.custodyActions[0];if(!membership)continue;
    const pickup=!o.currentWarehouseId&&['assigned','pickup_in_progress','picked_up'].includes(o.status)&&(!c||(['pickup-held','pickup-offered'].includes(c.phase)&&c.driverMembershipId===membership&&c.driverUserId===o.assignedDriverId));
    const last=!!c&&['last-mile-offered','last-mile'].includes(c.phase)&&c.driverMembershipId===membership&&c.driverUserId===o.assignedDriverId;
    if(pickup||last){const list=byMember.get(membership)??[];list.push({kind:'order',type:pickup?'pickup':'last-mile',objectId:o.id,reference:o.orderNumber,revision:o.updatedAt.toISOString(),label:pickup?'Pickup assignment':c.phase==='last-mile-offered'?'Offered for last mile':'Last-mile delivery'});byMember.set(membership,list);}
   }
  }}catch(e){denial(e);}
  try{const tripActor=await requireTripActor(tx,actor,'linehaul.trip.view');const trips=await tx.linehaulTrip.findMany({where:{tenantId:a.tenantId!,companyId:a.companyId!,driverMembershipId:{in:eligible.map(r=>r.id)},status:{in:['published','in_progress']}},select:{id:true,driverMembershipId:true},orderBy:{id:'asc'},take:101});if(trips.length>100)failure('WORK_COVERAGE_LIMIT',422);tripWork=true;
   for(const t of trips){try{const {trip,stops}=await loadTrip(tx,tripActor,t.id);tripWarehouseScope(tripActor,stops.map(s=>s.warehouseId));const ws=await tx.warehouse.findMany({where:{tenantId:a.tenantId!,id:{in:stops.map(s=>s.warehouseId)}},select:{id:true,name:true}}),names=new Map(ws.map(w=>[w.id,w.name]));const vehicle=trip.vehicleId?await tx.linehaulVehicle.findFirst({where:{id:trip.vehicleId,tenantId:a.tenantId!,companyId:a.companyId!},select:{registrationRef:true}}):null;const list=byMember.get(t.driverMembershipId!)??[];list.push({kind:'trip',type:'linehaul',objectId:t.id,reference:trip.reference,revision:String(trip.version),label:stops.map(s=>names.get(s.warehouseId)??'Warehouse').join(' → '),...(vehicle?{vehicleLabel:vehicle.registrationRef}:{})});byMember.set(t.driverMembershipId!,list);}catch(e){denial(e);}}
  }catch(e){denial(e);}
  if(!locationV2()&&process.env.LOCATION_LEGACY_MIN_OBSERVED_AT){const minimum=Date.parse(process.env.LOCATION_LEGACY_MIN_OBSERVED_AT);if(!Number.isFinite(minimum))failure('INVALID_LOCATION_ROLLBACK_BOUNDARY',503);for(const r of eligible)if(!r.observedAt||+new Date(r.observedAt)<minimum){r.lat=null;r.lng=null;r.sampleId=null;r.observedAt=null;r.receivedAt=null;r.sequence=0;r.accuracyM=null;}}

  const drivers=eligible.map(r=>{const on=!!r.shiftId&&!r.endedAt,has=on&&r.sampleId&&r.observedAt&&r.lat!=null&&r.lng!=null;return {key:key(`${a.tenantId}:${a.companyId}:${r.id}`),name:r.name,shift:on?{key:key(String(r.shiftId)),startedAt:r.startedAt}:null,status:!on?'off-shift':!has?'no-location':+clock-+new Date(r.observedAt)>120000?'stale':'recent',sequence:on?Number(r.sequence??0):0,sampleKey:has?key(String(r.sampleId)):null,observedAt:has?r.observedAt:null,receivedAt:has?r.receivedAt:null,heartbeatAt:on?r.heartbeatAt:null,accuracyM:has?r.accuracyM:null,position:has?{lat:r.lat,lng:r.lng}:null,vehicleType:'unknown' as const,work:byMember.get(r.id)??[],workCoverage:orderWork&&tripWork?'authorized':'partial-or-unavailable'};});
  return {contract:'manager-location.v1',asOf:clock.toISOString(),delivery:'polling' as const,pollIntervalMs:15000,staleAfterMs:120000,contactAfterMs:90000,...selectLocationDrivers(drivers,q),coverage:{complete:true,maximum:100,roster:'exact accepted driver scope',work:orderWork&&tripWork?'authorized':'partial-or-unavailable',coordinates:'authorized last-known; stale labelled',vehicleType:'not recorded by current registry'}};
 },{isolationLevel:'RepeatableRead',timeout:15000});
 await prisma.$transaction(async tx=>{const a=await requireLocationActor(tx,actor,'drivers.location.view');if(JSON.stringify([a.authorityVersion,a.driverMembershipIds])!==admittedScope)failure('LOCATION_SCOPE_CHANGED',403);});
 return result;
}

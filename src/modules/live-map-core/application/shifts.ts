import {trackingSlot} from '../realtime-v2/slots';
import {locationV2,locationStore} from '../realtime-v2/runtime';
import {enqueueControl,requeueExhausted} from '../realtime-v2/control';
import { Prisma } from '@prisma/client';
import prisma from '../../../config/prismaClient';
import { loadAccessSnapshot } from '../../identity-access/access-control';
import { requireAcceptedDriver } from '../../identity-access/application/driver-eligibility';
import { requireTenantBoundOrderCompanyAuthority } from '../../orders-core/domain/company-authority';
import { bindContext, contextSchema, shiftCommand, sampleCommand, heartbeatCommand, failure, digest, validateSampleTime, TrackingContext } from './shift-contract';
type Tx=Prisma.TransactionClient;
async function identity(tx:Tx,actor:any,c:TrackingContext){
 bindContext(actor,c);
 const rows=await tx.$queryRaw<any[]>`SELECT id FROM "CompanyMembership" WHERE id=${c.companyMembershipId}::uuid AND "tenantId"=${c.tenantId}::uuid AND "companyId"=${c.companyId}::uuid AND "userId"=${c.userId}::uuid AND "tenantMembershipId"=${c.tenantMembershipId}::uuid FOR UPDATE`;
 if(!rows.length) failure('SELECTED_CONTEXT_REQUIRED',403);
}
async function admission(tx:Tx,actor:any,c:TrackingContext){
 const snapshot=await loadAccessSnapshot({...c,membershipId:c.companyMembershipId,requireFresh:true},tx);
 if(!snapshot?.permissionCodes.includes('drivers.telemetry')) failure('TRACKING_AUTHORITY_REQUIRED',403);
 await requireTenantBoundOrderCompanyAuthority(tx,actor,'drivers.telemetry');
 const d=await requireAcceptedDriver(tx,c,c.companyMembershipId,undefined,'drivers.telemetry');
 if(d.userId!==c.userId||d.tenantMembershipId!==c.tenantMembershipId) failure('TRACKING_AUTHORITY_REQUIRED',403);
}
async function receipt(tx:Tx,c:TrackingContext,p:any,kind:string){
 const rows=await tx.$queryRaw<any[]>`SELECT "bodyHash",kind,result FROM "DriverTrackingOperation" WHERE "tenantId"=${c.tenantId}::uuid AND "companyId"=${c.companyId}::uuid AND "membershipId"=${c.companyMembershipId}::uuid AND id=${p.operationId}::uuid`;
 if(rows.length){if(rows[0].kind!==kind||rows[0].bodyHash!==digest(p)) failure('ORIGINAL_REQUEST_CHANGED');return rows[0].result;}
 return null;
}
export async function changeShift(actor:any,body:unknown,kind:'start'|'end'){
 const p=shiftCommand.parse(body),c=bindContext(actor,p.context);
 return prisma.$transaction(async tx=>{
  await identity(tx,actor,c);
  const replay=await receipt(tx,c,p,kind);if(replay){if(locationV2()&&replay.transport==='redis.v2')await requeueExhausted(tx,c,p.operationId);return replay;}
  if(kind==='start'){
   if(p.consent!=='foreground.v1'||p.foregroundPermission!==true)failure('CONSENT_AND_PERMISSION_REQUIRED',400);
   await admission(tx,actor,c);
   const active=await tx.$queryRaw<any[]>`SELECT id FROM "DriverTrackingShift" WHERE "tenantId"=${c.tenantId}::uuid AND "companyId"=${c.companyId}::uuid AND "membershipId"=${c.companyMembershipId}::uuid AND "endedAt" IS NULL`;
   if(active.length)failure('SHIFT_ALREADY_ACTIVE');
   await tx.$executeRaw`INSERT INTO "DriverTrackingShift"(id,"tenantId","companyId","membershipId","tenantMembershipId","userId","deviceId","consentVersion") VALUES(${p.shiftId}::uuid,${c.tenantId}::uuid,${c.companyId}::uuid,${c.companyMembershipId}::uuid,${c.tenantMembershipId}::uuid,${c.userId}::uuid,${p.deviceId}::uuid,'foreground.v1')`;
   await tx.$executeRaw`INSERT INTO "DriverTrackingState"("shiftId","tenantId","companyId","membershipId") VALUES(${p.shiftId}::uuid,${c.tenantId}::uuid,${c.companyId}::uuid,${c.companyMembershipId}::uuid)`;
  }else{
   // Self-stop deliberately does not require the now-revocable telemetry capability.
   const ended=await tx.$queryRaw<any[]>`UPDATE "DriverTrackingShift" SET "endedAt"=COALESCE("endedAt",clock_timestamp()) WHERE id=${p.shiftId}::uuid AND "tenantId"=${c.tenantId}::uuid AND "companyId"=${c.companyId}::uuid AND "membershipId"=${c.companyMembershipId}::uuid AND "userId"=${c.userId}::uuid RETURNING id`;
   if(!ended.length)failure('SHIFT_NOT_FOUND',404);
   if(locationV2()){try{await (await locationStore()).close({tenantId:c.tenantId,companyId:c.companyId,membershipId:c.companyMembershipId},p.shiftId);}catch{/* Durable end/outbox remain authority; never acknowledge telemetry on failure. */}}
   await tx.$executeRaw`UPDATE "DriverTrackingState" SET lat=NULL,lng=NULL,"accuracyM"=NULL WHERE "shiftId"=${p.shiftId}::uuid AND "tenantId"=${c.tenantId}::uuid AND "companyId"=${c.companyId}::uuid AND "membershipId"=${c.companyMembershipId}::uuid`;
  }
  const row=(await tx.$queryRaw<any[]>`SELECT id,"startedAt","endedAt" FROM "DriverTrackingShift" WHERE id=${p.shiftId}::uuid AND "tenantId"=${c.tenantId}::uuid AND "companyId"=${c.companyId}::uuid AND "membershipId"=${c.companyMembershipId}::uuid`)[0];
  const result={contract:'driver-shift.v1',...(locationV2()?{transport:'redis.v2'}:{}),shift:{id:row.id,startedAt:row.startedAt.toISOString(),endedAt:row.endedAt?.toISOString()??null},workUnchanged:true};
  await tx.$executeRaw`INSERT INTO "DriverTrackingOperation"(id,"tenantId","companyId","membershipId","shiftId",kind,"bodyHash",result) VALUES(${p.operationId}::uuid,${c.tenantId}::uuid,${c.companyId}::uuid,${c.companyMembershipId}::uuid,${p.shiftId}::uuid,${kind},${digest(p)},${JSON.stringify(result)}::jsonb)`;
  if(locationV2())await enqueueControl(tx,c,p.operationId,p.shiftId,kind);
  return result;
 });
}
export async function currentShift(actor:any,raw:unknown){
 const c=bindContext(actor,contextSchema.parse(raw));
 return prisma.$transaction(async tx=>{
  await identity(tx,actor,c);
  const rows=await tx.$queryRaw<any[]>`SELECT s.id,s."deviceId",s."startedAt",v."sequence",v."observedAt",v."heartbeatAt" FROM "DriverTrackingShift" s JOIN "DriverTrackingState" v ON v."shiftId"=s.id WHERE s."tenantId"=${c.tenantId}::uuid AND s."companyId"=${c.companyId}::uuid AND s."membershipId"=${c.companyMembershipId}::uuid AND s."endedAt" IS NULL`;
  let admitted=true;try{await admission(tx,actor,c);}catch(e:any){if(e.statusCode!==403)throw e;admitted=false;}
  const r=rows[0];let tracking; if(locationV2()&&r&&admitted){const f=await (await locationStore()).negotiate({tenantId:c.tenantId,companyId:c.companyId,membershipId:c.companyMembershipId},r.id,r.deviceId);tracking={epoch:f.epoch,generation:f.generation};r.sequence=f.sequence;r.observedAt=f.observed?new Date(f.observed):null;r.heartbeatAt=f.heartbeatAt?new Date(f.heartbeatAt):null;}return {contract:'driver-shift.v1',...(locationV2()?{transport:'redis.v2',tracking}:{}),admitted,shift:r?{id:r.id,deviceId:r.deviceId,startedAt:r.startedAt.toISOString(),sequence:Number(r.sequence),observedAt:r.observedAt?.toISOString()??null,heartbeatAt:r.heartbeatAt?.toISOString()??null}:null};
 });
}
export async function trackingSample(actor:any,body:unknown,heartbeat=false){
 const p=heartbeat?heartbeatCommand.parse(body):sampleCommand.parse(body),c=bindContext(actor,p.context);
 const work=()=>prisma.$transaction(async tx=>{
  await identity(tx,actor,c);await admission(tx,actor,c);
  const rows=await tx.$queryRaw<any[]>`SELECT s."endedAt",s."deviceId",v."sequence",v."observedAt",v."sampleId",v."receivedAt" FROM "DriverTrackingShift" s JOIN "DriverTrackingState" v ON v."shiftId"=s.id WHERE s.id=${p.shiftId}::uuid AND s."tenantId"=${c.tenantId}::uuid AND s."companyId"=${c.companyId}::uuid AND s."membershipId"=${c.companyMembershipId}::uuid FOR UPDATE OF s,v`;
  const r=rows[0];if(!r||r.endedAt||r.deviceId!==p.deviceId)failure('SHIFT_NOT_ADMITTED');
  if(locationV2()){
   const store=await locationStore(),owner={tenantId:c.tenantId,companyId:c.companyId,membershipId:c.companyMembershipId};
   if(heartbeat){try{const ack=await store.heartbeat(owner,p.shiftId);if(ack[0]!=='accepted')failure('LOCATION_SESSION_REQUIRED',409);}catch(e:any){if(e.statusCode)throw e;failure('LOCATION_REDIS_UNAVAILABLE',503);}return {ok:true,contract:'driver-shift.v1'};}
   const v=sampleCommand.parse(p);if(!v.session)failure('LOCATION_SESSION_REQUIRED',409);
   let accepted:string[];try{accepted=await store.accept(owner,{epoch:v.session.epoch,generation:v.session.generation,shiftId:v.shiftId,sampleId:v.sampleId,sequence:v.sequence,observedAt:v.observedAt,receivedAt:new Date().toISOString(),lat:v.lat,lng:v.lng,...(v.accuracyM==null?{}:{accuracyM:v.accuracyM})});}catch{failure('LOCATION_REDIS_UNAVAILABLE',503);}
   if(['fenced','resync'].includes(accepted[0]))failure('LOCATION_SESSION_REQUIRED',409);
   if(accepted[0]==='time')failure('SAMPLE_STALE_OR_OUT_OF_ORDER',422);
   if(accepted[0]==='rate')failure('SAMPLE_RATE_LIMIT',429);
   if(accepted[0]==='older')failure('SAMPLE_DUPLICATE_OR_OLDER',409);
   if(!['accepted','duplicate'].includes(accepted[0]))failure('LOCATION_REDIS_UNAVAILABLE',503);
   return {ok:true,contract:'driver-shift.v1',sequence:v.sequence,duplicate:accepted[0]==='duplicate'};
  }
  if(heartbeat){await tx.$executeRaw`UPDATE "DriverTrackingState" SET "heartbeatAt"=clock_timestamp() WHERE "shiftId"=${p.shiftId}::uuid AND "tenantId"=${c.tenantId}::uuid AND "companyId"=${c.companyId}::uuid AND "membershipId"=${c.companyMembershipId}::uuid`;return {ok:true,contract:'driver-shift.v1'};}
  const v=sampleCommand.parse(p);
  if(v.sequence<=Number(r.sequence)||r.sampleId===v.sampleId)failure('SAMPLE_DUPLICATE_OR_OLDER');
  const now=(await tx.$queryRaw<any[]>`SELECT clock_timestamp() AS now`)[0].now;
  validateSampleTime(v.observedAt,now,r.observedAt);
  if(r.receivedAt&&now.getTime()-r.receivedAt.getTime()<1000)failure('SAMPLE_RATE_LIMIT',429);
  await tx.$executeRaw`UPDATE "DriverTrackingState" SET "sampleId"=${v.sampleId}::uuid,"sequence"=${v.sequence}::bigint,"observedAt"=${new Date(v.observedAt)},"receivedAt"=clock_timestamp(),lat=${v.lat},lng=${v.lng},"accuracyM"=${v.accuracyM??null} WHERE "shiftId"=${p.shiftId}::uuid AND "tenantId"=${c.tenantId}::uuid AND "companyId"=${c.companyId}::uuid AND "membershipId"=${c.companyMembershipId}::uuid`;
  return {ok:true,contract:'driver-shift.v1',sequence:v.sequence};
 });
 return locationV2()?trackingSlot(c,work):work();
}

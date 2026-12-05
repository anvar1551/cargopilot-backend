import {requireLocationActor} from '../manager-access';
import { randomUUID } from 'crypto';
import { z } from 'zod';
import prisma from '../../../config/prismaClient';
import { requireTenantBoundOrderCompanyAuthority,hasCompanyScope } from '../../orders-core/domain/company-authority';
import { buildOrderScopeWhere } from '../../identity-access/access-control';
import { requireTripActor } from '../../linehaul-core/access';
import { contextSchema, bindContext, failure, digest, TrackingContext } from './shift-contract';
export async function usageAuthority(actor:any){
 const c=contextSchema.parse({userId:actor?.id,tenantId:actor?.tenantId,tenantMembershipId:actor?.tenantMembershipId,companyId:actor?.companyId,companyMembershipId:actor?.companyMembershipId});
 bindContext(actor,c);const membership=await requireTenantBoundOrderCompanyAuthority(prisma,actor,'provider.usage.read');if(!hasCompanyScope(membership))failure('USAGE_COMPANY_SCOPE_REQUIRED',403);return c;
}
export async function recordAction(actor:any,id:string,kind:string,hash:string,basisHash:string|null){
 const c=contextSchema.parse({userId:actor.id,tenantId:actor.tenantId,tenantMembershipId:actor.tenantMembershipId,companyId:actor.companyId,companyMembershipId:actor.companyMembershipId});
 return prisma.$transaction(async tx=>{
  await tx.$queryRaw`SELECT pg_advisory_xact_lock(hashtextextended(${`map-usage:${c.tenantId}:${c.companyId}`},0))::text`;
  const old=await tx.$queryRaw<any[]>`SELECT "bodyHash","basisHash" FROM "MapUsageAction" WHERE "tenantId"=${c.tenantId}::uuid AND "companyId"=${c.companyId}::uuid AND "membershipId"=${c.companyMembershipId}::uuid AND id=${id}::uuid`;
  if(old.length){if(old[0].bodyHash!==hash)failure('ORIGINAL_REQUEST_CHANGED');if(old[0].basisHash!==basisHash)failure('ORIGINAL_ROUTE_BASIS_CHANGED');return false;}
  const count=await tx.$queryRaw<any[]>`SELECT count(*)::int AS n FROM "MapUsageAction" WHERE "tenantId"=${c.tenantId}::uuid AND "companyId"=${c.companyId}::uuid AND "createdAt">clock_timestamp()-interval '1 minute'`;
  if(count[0].n>=120)failure('MAP_ACTION_RATE_LIMIT',429);
  await tx.$executeRaw`INSERT INTO "MapUsageAction"(id,"tenantId","companyId","membershipId",kind,"bodyHash","basisHash") VALUES(${id}::uuid,${c.tenantId}::uuid,${c.companyId}::uuid,${c.companyMembershipId}::uuid,${kind},${hash},${basisHash})`;
  return true;
 });
}
export async function evidence(c:TrackingContext,actionId:string,executionId:string|null,kind:string,attemptId:string|null){
 await prisma.$executeRaw`INSERT INTO "MapUsageEvidence"(id,"tenantId","companyId","membershipId","actionId","executionId",kind,"attemptId") VALUES(${randomUUID()}::uuid,${c.tenantId}::uuid,${c.companyId}::uuid,${c.companyMembershipId}::uuid,${actionId}::uuid,${executionId}::uuid,${kind},${attemptId}::uuid) ON CONFLICT DO NOTHING`;
}
export async function reportMapInitialization(actor:any,body:unknown){
 const p=z.object({context:contextSchema,eventId:z.string().uuid(),contract:z.literal('provider-usage.v1'),kind:z.literal('map-initialization-report')}).strict().parse(body);
 bindContext(actor,p.context);
 try{
  await requireTenantBoundOrderCompanyAuthority(prisma,actor,'shipment.view');
  const scope=await buildOrderScopeWhere(actor,'shipment.view');if(!scope||scope.id==='__no_access__')failure('MAP_ACCESS_REQUIRED',403);
 }catch(e:any){if(e.statusCode!==403)throw e;try{await prisma.$transaction(tx=>requireTripActor(tx,actor,'linehaul.trip.view'));}catch(other:any){if(other.statusCode!==403)throw other;await prisma.$transaction(tx=>requireLocationActor(tx,actor,'drivers.location.view'));}}
 const created=await recordAction(actor,p.eventId,p.kind,digest(p),null);return {ok:true,created,evidence:'client-reported-estimate-not-billable-provider-evidence'};
}
export function utcMonth(raw:unknown){
 const month=z.string().regex(/^\d{4}-(0[1-9]|1[0-2])$/).parse(raw),start=new Date(`${month}-01T00:00:00.000Z`);
 if(!Number.isFinite(+start)||start.getUTCFullYear()<2020||start.getUTCFullYear()>2100)failure('INVALID_USAGE_MONTH',400);
 return {start,end:new Date(Date.UTC(start.getUTCFullYear(),start.getUTCMonth()+1,1))};
}
export async function monthlyUsage(actor:any,month:unknown){
 const c=await usageAuthority(actor),{start,end}=utcMonth(month);
 return prisma.$transaction(async tx=>{
  const actions=await tx.$queryRaw<any[]>`SELECT kind,count(*)::int AS count FROM "MapUsageAction" WHERE "tenantId"=${c.tenantId}::uuid AND "companyId"=${c.companyId}::uuid AND "createdAt">=${start} AND "createdAt"<${end} GROUP BY kind`;
  // Attempts are grouped by outbound-start month; later outcomes stay attributed
  // to that attempt rather than drifting into another month's denominator.
  const counts=await tx.$queryRaw<any[]>`WITH starts AS MATERIALIZED (
   SELECT e.* FROM "MapUsageEvidence" e WHERE e."tenantId"=${c.tenantId}::uuid AND e."companyId"=${c.companyId}::uuid AND e.kind='attempt-start' AND e."createdAt">=${start} AND e."createdAt"<${end}
  ) SELECT 'attempt-start' AS kind,count(*)::int AS count FROM starts
   UNION ALL SELECT COALESCE(r.kind,'attempt-unknown') AS kind,count(*)::int AS count FROM starts s LEFT JOIN "MapUsageEvidence" r ON r."attemptId"=s."attemptId" AND r."tenantId"=s."tenantId" AND r."companyId"=s."companyId" AND r.kind IN ('attempt-success','attempt-failed','attempt-unknown') GROUP BY COALESCE(r.kind,'attempt-unknown')
   UNION ALL SELECT e.kind,count(*)::int AS count FROM "MapUsageEvidence" e JOIN "MapUsageAction" a ON a.id=e."actionId" AND a."tenantId"=e."tenantId" AND a."companyId"=e."companyId" AND a."membershipId"=e."membershipId" WHERE e."tenantId"=${c.tenantId}::uuid AND e."companyId"=${c.companyId}::uuid AND e."attemptId" IS NULL AND a."createdAt">=${start} AND a."createdAt"<${end} GROUP BY e.kind`;
  const unknown=await tx.$queryRaw<any[]>`SELECT count(*)::int AS count FROM "MapUsageEvidence" e WHERE e."tenantId"=${c.tenantId}::uuid AND e."companyId"=${c.companyId}::uuid AND e.kind='attempt-start' AND e."createdAt">=${start} AND e."createdAt"<${end} AND NOT EXISTS(SELECT 1 FROM "MapUsageEvidence" r WHERE r."attemptId"=e."attemptId" AND r."tenantId"=e."tenantId" AND r."companyId"=e."companyId" AND r.kind IN ('attempt-success','attempt-failed'))`;
  return {contract:'provider-usage.v1',timezone:'UTC',start:start.toISOString(),endExclusive:end.toISOString(),asOf:new Date().toISOString(),actions,attemptsAndResults:counts,unknownOrUnreconciledAttempts:unknown[0].count,providerBillableUsage:null,billable:false,resultCacheEnabled:false};
 },{isolationLevel:'RepeatableRead'});
}

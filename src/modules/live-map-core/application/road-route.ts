import { randomUUID } from 'crypto';
import { z } from 'zod';
import prisma from '../../../config/prismaClient';
import { requireAuthorizedOrder } from '../../orders-core/domain/order-access';
import { requireTripActor } from '../../linehaul-core/access';
import { loadTrip } from '../../linehaul-core/service';
import { bindContext, contextSchema, digest, failure } from './shift-contract';
import { recordAction, evidence } from './usage';
export const roadRequest=z.object({contract:z.literal('road-route.v1'),context:contextSchema,operationId:z.string().uuid(),kind:z.enum(['order','trip']),objectId:z.string().uuid(),expectedRevision:z.string().min(1).max(100).optional(),profile:z.literal('mapbox/driving')}).strict();
type Point={lat:number;lng:number};
export type RouteBasis={revision:string;stops:Point[]};
export type RoadResult={geometry:{type:'LineString';coordinates:number[][]};distanceM:number;estimatedDrivingSeconds:number;legs:{distanceM:number;estimatedDrivingSeconds:number}[]};
export function validStops(points:Point[]){
 if(points.length<2||points.length>20)failure('ROUTE_STOP_LIMIT',422);
 for(const p of points)if(p.lat==null||p.lng==null||!Number.isFinite(p.lat)||!Number.isFinite(p.lng)||Math.abs(p.lat)>90||Math.abs(p.lng)>180)failure('ROUTE_COORDINATES_REQUIRED',422);
 return points;
}
export async function authorizedRouteBasis(actor:any,p:z.infer<typeof roadRequest>):Promise<RouteBasis>{
 bindContext(actor,p.context);
 if(p.kind==='order'){
  const admitted=await requireAuthorizedOrder(actor,p.objectId,'shipment.view');
  if(admitted.ownerOrgId!==p.context.companyId)failure('ROUTE_NOT_AVAILABLE',403);
  const o=await prisma.order.findFirst({where:{id:p.objectId,tenantId:p.context.tenantId,ownerOrgId:p.context.companyId},select:{pickupLat:true,pickupLng:true,dropoffLat:true,dropoffLng:true,updatedAt:true}});
  if(!o)failure('ROUTE_NOT_AVAILABLE',404);
  return {revision:o.updatedAt.toISOString(),stops:validStops([{lat:o.pickupLat!,lng:o.pickupLng!},{lat:o.dropoffLat!,lng:o.dropoffLng!}])};
 }
 return prisma.$transaction(async tx=>{
  const a=await requireTripActor(tx,actor,'linehaul.trip.view');
  const {trip,stops}=await loadTrip(tx,a,p.objectId);
  // A warehouse-only view must not expose a hidden route through road geometry.
  if(stops.some(s=>!a.warehouseIds.includes(s.warehouseId)))failure('FULL_ROUTE_SCOPE_REQUIRED',403);
  const ws=await tx.warehouse.findMany({where:{tenantId:p.context.tenantId,id:{in:stops.map(s=>s.warehouseId)}},select:{id:true,latitude:true,longitude:true}});
  const byId=new Map(ws.map(w=>[w.id,w]));
  return {revision:String(trip.version),stops:validStops(stops.map(s=>({lat:byId.get(s.warehouseId)?.latitude!,lng:byId.get(s.warehouseId)?.longitude!})))};
 });
}
/** Fixed provider origin/profile: callers cannot supply URLs, coordinates or tokens. No result persistence/cache. */
export async function mapboxDirections(points:Point[],signal:AbortSignal):Promise<RoadResult>{
 const token=process.env.MAPBOX_DIRECTIONS_TOKEN?.trim();
 if(!token||process.env.MAPBOX_DIRECTIONS_ENABLED!=='true')failure('DIRECTIONS_NOT_CONFIGURED',503);
 const coordinates=validStops(points).map(p=>`${p.lng},${p.lat}`).join(';');
 const url=new URL(`https://api.mapbox.com/directions/v5/mapbox/driving/${coordinates}`);
 url.search=new URLSearchParams({access_token:token,geometries:'geojson',overview:'full',steps:'false',alternatives:'false'}).toString();
 const response=await fetch(url,{signal,redirect:'error'});
 if(!response.ok)throw Object.assign(new Error('PROVIDER_HTTP'),{status:response.status,retryable:response.status===429||response.status>=500});
 if(Number(response.headers.get('content-length')??0)>2_000_000)failure('PROVIDER_RESPONSE_TOO_LARGE',502);
 if(!response.body)failure('PROVIDER_RESPONSE_INVALID',502);
 const reader=response.body.getReader();let size=0;const chunks:Uint8Array[]=[];
 for(;;){const r=await reader.read();if(r.done)break;size+=r.value.length;if(size>2_000_000){await reader.cancel();failure('PROVIDER_RESPONSE_TOO_LARGE',502);}chunks.push(r.value);}
 const data=JSON.parse(Buffer.concat(chunks).toString('utf8'));
 if(data.code==='NoRoute')failure('ROAD_ROUTE_NOT_FOUND',422);
 const routeSchema=z.object({distance:z.number().finite().nonnegative(),duration:z.number().finite().nonnegative(),geometry:z.object({type:z.literal('LineString'),coordinates:z.array(z.tuple([z.number().min(-180).max(180),z.number().min(-90).max(90)])).min(2).max(100000)}),legs:z.array(z.object({distance:z.number().finite().nonnegative(),duration:z.number().finite().nonnegative()})).length(points.length-1)});
 const r=routeSchema.parse(data.routes?.[0]);
 return {geometry:r.geometry,distanceM:r.distance,estimatedDrivingSeconds:r.duration,legs:r.legs.map(l=>({distanceM:l.distance,estimatedDrivingSeconds:l.duration}))};
}
const flights=new Map<string,Promise<RoadResult>>();
export async function roadRequestOutcome(actor:any,raw:unknown){
 const p=z.object({context:contextSchema,operationId:z.string().uuid()}).strict().parse(raw),c=bindContext(actor,p.context);
 const rows=await prisma.$queryRaw<any[]>`SELECT a."createdAt",EXISTS(SELECT 1 FROM "RoadRouteExecution" x WHERE x."tenantId"=a."tenantId" AND x."companyId"=a."companyId" AND x."membershipId"=a."membershipId" AND x."actionId"=a.id AND x."finishedAt" IS NULL) AS pending,ARRAY(SELECT e.kind FROM "MapUsageEvidence" e WHERE e."tenantId"=a."tenantId" AND e."companyId"=a."companyId" AND e."membershipId"=a."membershipId" AND e."actionId"=a.id ORDER BY e."createdAt",e.id) AS outcomes FROM "MapUsageAction" a WHERE a."tenantId"=${c.tenantId}::uuid AND a."companyId"=${c.companyId}::uuid AND a."membershipId"=${c.companyMembershipId}::uuid AND a.id=${p.operationId}::uuid AND a.kind='route-request'`;
 const r=rows[0];if(!r)failure('ROUTE_REQUEST_NOT_FOUND',404);
 return {contract:'road-route.v1',state:r.pending?'pending-or-uncertain':r.outcomes.includes('route-success')||r.outcomes.includes('reused-inflight')?'calculated-result-not-retained':r.outcomes.includes('route-failed')?'failed':'not-attempted',attempts:r.outcomes.filter((k:string)=>k==='attempt-start').length,automaticProviderReplay:false};
}
export async function requestRoadRoute(actor:any,body:unknown,provider=mapboxDirections){
 const p=roadRequest.parse(body),c=bindContext(actor,p.context);
 const basis=await authorizedRouteBasis(actor,p);if(p.expectedRevision!==undefined&&p.expectedRevision!==basis.revision)failure('ROUTE_CHANGED_REVIEW_REQUIRED',409);const hash=digest({kind:p.kind,id:p.objectId,profile:p.profile,basis});
 if(provider===mapboxDirections&&(!process.env.MAPBOX_DIRECTIONS_TOKEN?.trim()||process.env.MAPBOX_DIRECTIONS_ENABLED!=='true'))failure('DIRECTIONS_NOT_CONFIGURED',503);
 const fresh=await recordAction(actor,p.operationId,'route-request',digest(p),hash);
 const key=`${c.tenantId}:${c.companyId}:${hash}`;
 let work=flights.get(key),reused=!!work;
 if(!fresh&&!work){
  const previous=await prisma.$queryRaw<any[]>`SELECT id FROM "RoadRouteExecution" WHERE "tenantId"=${c.tenantId}::uuid AND "companyId"=${c.companyId}::uuid AND "membershipId"=${c.companyMembershipId}::uuid AND "actionId"=${p.operationId}::uuid UNION ALL SELECT id FROM "MapUsageEvidence" WHERE "tenantId"=${c.tenantId}::uuid AND "companyId"=${c.companyId}::uuid AND "membershipId"=${c.companyMembershipId}::uuid AND "actionId"=${p.operationId}::uuid`;
  if(previous.length)failure('ORIGINAL_ROUTE_OUTCOME_REQUIRES_REVIEW',409);
 }
 if(!work){
  if(flights.size>=8||[...flights.keys()].filter(k=>k.startsWith(`${c.tenantId}:${c.companyId}:`)).length>=2)failure('ROUTING_BUSY',429);
  // Claim before network. Crash after claim remains unknown; unchanged replay never silently sends again.
  const executionId=randomUUID();
  const claimed=await prisma.$transaction(async tx=>{
   await tx.$queryRaw`SELECT pg_advisory_xact_lock(hashtextextended(${`routing-company:${c.tenantId}:${c.companyId}`},0))::text`;
   // Only an explicit logical request reaches this claim. Original executions
   // remain historical/unknown; expiration does not authorize replay of their ID.
   await tx.$executeRaw`UPDATE "RoadRouteExecution" SET "finishedAt"=clock_timestamp() WHERE "tenantId"=${c.tenantId}::uuid AND "companyId"=${c.companyId}::uuid AND "finishedAt" IS NULL AND "createdAt"<clock_timestamp()-interval '30 seconds'`;
   const live=await tx.$queryRaw<any[]>`SELECT id FROM "RoadRouteExecution" WHERE "tenantId"=${c.tenantId}::uuid AND "companyId"=${c.companyId}::uuid AND "basisHash"=${hash} AND "finishedAt" IS NULL`;
   if(live.length)return false;
   const active=await tx.$queryRaw<any[]>`SELECT count(*)::int AS n FROM "RoadRouteExecution" WHERE "tenantId"=${c.tenantId}::uuid AND "companyId"=${c.companyId}::uuid AND "finishedAt" IS NULL`;
   if(active[0].n>=2)failure('ROUTING_BUSY',429);
   await tx.$executeRaw`INSERT INTO "RoadRouteExecution"(id,"tenantId","companyId","basisHash","actionId","membershipId") VALUES(${executionId}::uuid,${c.tenantId}::uuid,${c.companyId}::uuid,${hash},${p.operationId}::uuid,${c.companyMembershipId}::uuid)`;
   return true;
  });
  if(!claimed){work=flights.get(key);if(!work)failure('ROUTE_EXECUTION_PENDING_OR_UNCERTAIN',409);reused=true;}else{
  work=(async()=>{
   try{
    for(let attempt=0;attempt<2;attempt++){
     // Fresh auth and identical stop basis immediately before each external attempt.
     if(digest(await authorizedRouteBasis(actor,p))!==digest(basis))failure('ROUTE_CHANGED_REVIEW_REQUIRED');
     const checkStarted=performance.now();
     const liveClaim=await prisma.$queryRaw<any[]>`SELECT id,extract(epoch FROM ("createdAt"+interval '20 seconds'-clock_timestamp()))*1000 AS "remainingMs" FROM "RoadRouteExecution" WHERE id=${executionId}::uuid AND "tenantId"=${c.tenantId}::uuid AND "companyId"=${c.companyId}::uuid AND "finishedAt" IS NULL AND "createdAt">clock_timestamp()-interval '20 seconds'`;
     if(!liveClaim.length)failure('ROUTE_EXECUTION_EXPIRED');
     const attemptId=randomUUID();await evidence(c,p.operationId,executionId,'attempt-start',attemptId);
     try{
      const remaining=Math.floor(Number(liveClaim[0].remainingMs)-(performance.now()-checkStarted));
      if(remaining<=0)throw Object.assign(new Error('Dispatch deadline expired'),{name:'TimeoutError'});
      const result=await provider(basis.stops,AbortSignal.timeout(Math.min(6000,remaining)));
      await evidence(c,p.operationId,executionId,'attempt-success',attemptId);return result;
     }catch(e:any){
      await evidence(c,p.operationId,executionId,e.name==='TimeoutError'||e.name==='AbortError'||!e.status?'attempt-unknown':'attempt-failed',attemptId);
      if(attempt===0&&e.retryable){await new Promise(resolve=>setTimeout(resolve,300));continue;}
      failure(e.code==='ROAD_ROUTE_NOT_FOUND'?'ROAD_ROUTE_NOT_FOUND':'ROAD_ROUTING_UNAVAILABLE',502);
     }
    }
    failure('ROAD_ROUTING_UNAVAILABLE',502);
   }finally{await prisma.$executeRaw`UPDATE "RoadRouteExecution" SET "finishedAt"=COALESCE("finishedAt",clock_timestamp()) WHERE id=${executionId}::uuid AND "tenantId"=${c.tenantId}::uuid AND "companyId"=${c.companyId}::uuid`;}
  })();
  flights.set(key,work);
  void work.finally(()=>{if(flights.get(key)===work)flights.delete(key);}).catch(()=>{});
  }
 }
 try{
  const result=await work;
  if(digest(await authorizedRouteBasis(actor,p))!==digest(basis))failure('ROUTE_CHANGED_REVIEW_REQUIRED');
  await evidence(c,p.operationId,null,reused?'reused-inflight':'route-success',null);
  return {contract:'road-route.v1',...result,stops:basis.stops,revision:basis.revision,provider:'mapbox',profile:p.profile,calculatedAt:new Date().toISOString(),reuse:reused?'inflight':'none',freshness:'calculated-on-demand',semantics:'planned-road-route-not-travel-history-or-truck-safe-navigation',storage:'no-provider-result-cache'};
 }catch(e){await evidence(c,p.operationId,null,'route-failed',null);throw e;}
}

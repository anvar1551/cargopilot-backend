import type {FastifyPluginAsync,FastifyReply} from "fastify";
import {ZodError} from "zod";
import type {Prisma} from "@prisma/client";
import prisma from "../../config/prismaClient";
import {fastifyAuth} from "../identity-access/transport/fastify-auth";
import {createAbuseRateLimiter,type AbuseRateLimiter} from "../../shared/http/abuseRateLimit";
import {connectionAccess,connectionList,connectionHistory,connectionOperation} from "./read";
import {saveConnection,reviewConnection,publishConnection} from "./configuration";
import {previewRoute,validateRouteSelection} from "./preview";
import {requireTripActor} from "../linehaul-core/access";
export const connectionTransaction=<T>(work:(tx:Prisma.TransactionClient)=>Promise<T>)=>prisma.$transaction(async tx=>{
 await tx.$executeRawUnsafe("SET LOCAL statement_timeout='10s'");await tx.$executeRawUnsafe("SET LOCAL lock_timeout='3s'");return work(tx);
},{maxWait:3000,timeout:15000});
export function connectionFailure(reply:FastifyReply,e:unknown){
 if(e instanceof ZodError)return reply.code(400).send({code:"CONNECTION_INVALID",error:"Check the connection fields and original request.",requestId:reply.request.id});
 const status=(e as {statusCode?:number})?.statusCode;if(status&&status>=400&&status<500)return reply.code(status).send({code:"CONNECTION_REJECTED",error:(e as Error).message,requestId:reply.request.id});
 return reply.code(503).send({code:"CONNECTION_UNAVAILABLE",error:"Warehouse connections are unavailable. Preserve any pending request and check its outcome. This is not a no-route result.",requestId:reply.request.id});
}
const routes:FastifyPluginAsync<{rateLimiter?:AbuseRateLimiter}>=async(app,options)=>{
 const limiter=options.rateLimiter??createAbuseRateLimiter();
 for(const [path,handler] of Object.entries({access:connectionAccess,list:connectionList,history:connectionHistory,operation:connectionOperation}))app.get('/'+path,{preHandler:fastifyAuth()},async(req,reply)=>{
  reply.header('Cache-Control','no-store');try{return await connectionTransaction<unknown>(async tx=>handler(tx,req.user!,req.query));}catch(e){return connectionFailure(reply,e);}
 });
 for(const [path,handler] of Object.entries({save:saveConnection,review:reviewConnection,publish:publishConnection}))app.post('/'+path,{preHandler:fastifyAuth(),bodyLimit:16000},async(req,reply)=>{
  reply.header('Cache-Control','no-store');try{const a=req.user!;if(!a.tenantId||!a.companyId||!a.membershipId)return reply.code(403).send({error:"Selected membership required"});
   const limit=await limiter.consume({purpose:'warehouse-connection-'+path,identity:`${a.tenantId}:${a.companyId}:${a.membershipId}`,limit:30,windowMs:60000});if(!limit.allowed)return reply.code(429).header('Retry-After',Math.ceil(limit.resetAfterMs/1000)).send({code:"CONNECTION_RATE_LIMIT",error:"Connection request limit reached; preserve the original request."});
   const result=await connectionTransaction(tx=>handler(tx,a,req.body));return{...result,operationId:(req.body as {operationId?:string})?.operationId};
  }catch(e){return connectionFailure(reply,e);}
 });
};
export default routes;

/** Mounted under linehaul; preview and continue validation perform no writes. */
export const routePreviewRoutes:FastifyPluginAsync<{rateLimiter?:AbuseRateLimiter}>=async(app,options)=>{
 const limiter=options.rateLimiter??createAbuseRateLimiter();
 for(const path of ['route-preview','route-preview/validate'])app.post('/'+path,{preHandler:fastifyAuth(),bodyLimit:32000},async(req,reply)=>{
  reply.header('Cache-Control','no-store');try{const a=req.user!;if(!a.tenantId||!a.companyId||!a.membershipId)return reply.code(403).send({error:"Selected membership required"});
   for(const [identity,limit] of [[`${a.tenantId}:${a.companyId}:${a.membershipId}`,30],[`${a.tenantId}:${a.companyId}`,120]] as const){const r=await limiter.consume({purpose:'warehouse-route-preview',identity,limit,windowMs:60000});if(!r.allowed)return reply.code(429).header('Retry-After',Math.ceil(r.resetAfterMs/1000)).send({code:"PREVIEW_RATE_LIMIT",error:"Route preview limit reached. Try again shortly."});}
   return await connectionTransaction(async tx=>{if(path==='route-preview')return previewRoute(tx,a,req.body);const result=await validateRouteSelection(tx,await requireTripActor(tx,a,'linehaul.trip.plan'),req.body);const {_internal,...visible}=result;return visible;});
  }catch(e){return connectionFailure(reply,e);}
 });
};

import {reviewOfferCancellation,confirmOfferCancellation} from './cancellation';
import {mutateMovement,continuationOptions} from './onward-movement';
import {readOpening,mutateOpening} from './onward-opening';
import {receivedContainers,receivedContainer} from './onward-read';
import type {FastifyPluginAsync,FastifyReply} from "fastify";
import {ZodError} from "zod";
import prisma from "../../config/prismaClient";
import {fastifyAuth} from "../identity-access/transport/fastify-auth";
import {createAbuseRateLimiter,type AbuseRateLimiter} from "../../shared/http/abuseRateLimit";
import {mutatePackedLoad} from "./packing";
import {handlingAccess,handlingLoadList,handlingLoadDetail,handlingLoadLabel,handlingOperation} from "./read";
import {bulkPlanningGroups,createBulkSelection,bulkSelectionItems,reviseBulkSelection,draftBulkPartition} from "./bulk-planning";
import {mutateHandlingAccess} from "./provisioning";
import {handlingAssets,saveHandlingAsset} from "./assets";
import {readInspection,mutateInspection} from "./inspection";
import {readPreparation,mutatePreparation,confirmPreparation,batchOperation} from "./batch";
import type {HandlingTx} from "./operations";
export const handlingTransaction=<T>(work:(tx:HandlingTx)=>Promise<T>,snapshot=false)=>prisma.$transaction(async tx=>{await tx.$executeRawUnsafe("SET LOCAL statement_timeout='12s'");await tx.$executeRawUnsafe("SET LOCAL lock_timeout='3s'");return work(tx);},{maxWait:3000,timeout:15000,...(snapshot?{isolationLevel:'RepeatableRead' as const}:{})});
function failure(reply:FastifyReply,e:unknown){
 if(e instanceof ZodError)return reply.code(400).send({code:'HANDLING_INVALID',error:'Check the handling fields and preserve any original pending request.',requestId:reply.request.id});
 const status=(e as {statusCode?:number}).statusCode;
 if(status&&status>=400&&status<500)return reply.code(status).send({code:'HANDLING_REJECTED',error:(e as Error).message,requestId:reply.request.id});
 if((e as {code?:string}).code==='P2002')return reply.code(409).send({code:'HANDLING_CONFLICT',error:'Packing or allocation changed concurrently. Reconcile the original operation before changing it.',requestId:reply.request.id});
 return reply.code(503).send({code:'HANDLING_UNAVAILABLE',error:'Container handling is unavailable. Preserve preparation and check the original outcome. This is not an empty queue.',requestId:reply.request.id});
}
const routes:FastifyPluginAsync<{rateLimiter?:AbuseRateLimiter}>=async(app,options)=>{
 const limiter=options.rateLimiter??createAbuseRateLimiter();
 app.addHook('preHandler',fastifyAuth());
 app.addHook('preHandler',async(req,reply)=>{
  const a=req.user;if(!a?.tenantId||!a.companyId||!a.membershipId)return reply.code(403).send({error:'Selected membership required'});
  const expensive=req.url.includes('/bulk/groups')||req.url.includes('/bulk/select');
  for(const [identity,limit] of [[`${a.tenantId}:${a.companyId}:${a.membershipId}`,expensive?30:600],[`${a.tenantId}:${a.companyId}`,expensive?120:3000]] as const){
   const r=await limiter.consume({purpose:expensive?'handling-discovery':'handling-work',identity,limit,windowMs:60000});
   if(!r.allowed)return reply.code(429).header('Retry-After',Math.ceil(r.resetAfterMs/1000)).send({code:'HANDLING_RATE_LIMIT',error:'Handling request limit reached. Preserve any original request and wait before retrying.'});
  }
 });
 for(const [path,read] of Object.entries({access:handlingAccess,loads:handlingLoadList,load:handlingLoadDetail,'load-label':handlingLoadLabel,assets:handlingAssets,operation:handlingOperation,'bulk/selection':bulkSelectionItems,'batch/preparation':readPreparation,'batch/operation':batchOperation,inspection:readInspection}))app.get('/'+path,{},async(req,reply)=>{reply.header('Cache-Control','no-store');try{return await handlingTransaction<unknown>(tx=>read(tx,req.user!,req.query),path==='batch/preparation');}catch(e){return failure(reply,e);}});
 for(const [path,read] of Object.entries({'onward/options':continuationOptions,'onward/received':receivedContainers,'onward/load':receivedContainer,'onward/opening':readOpening}))app.get('/'+path,{},async(req,reply)=>{reply.header('Cache-Control','no-store');try{return await handlingTransaction<unknown>(tx=>read(tx,req.user!,req.query),true);}catch(e){return failure(reply,e);}});
 for(const kind of ['review','prepare','cancel'] as const)app.post('/onward/movement/'+kind,{bodyLimit:64000},async(req,reply)=>{reply.header('Cache-Control','no-store');try{const result=await handlingTransaction(tx=>mutateMovement(tx,req.user!,kind,req.body));return{operationId:(req.body as {operationId:string}).operationId,result};}catch(e){return failure(reply,e);}});
 for(const kind of ['start','observe','release'] as const)app.post('/onward/opening/'+kind,{bodyLimit:16000},async(req,reply)=>{reply.header('Cache-Control','no-store');try{const result=await handlingTransaction(tx=>mutateOpening(tx,req.user!,kind,req.body));return{operationId:(req.body as {operationId:string}).operationId,result};}catch(e){return failure(reply,e);}});
 app.post('/bulk/groups',{bodyLimit:128000},async(req,reply)=>{reply.header('Cache-Control','no-store');try{return await handlingTransaction(tx=>bulkPlanningGroups(tx,req.user!,req.body));}catch(e){return failure(reply,e);}});
 for(const kind of ['create','add','remove','close','supersede','cancel'] as const)app.post('/loads/'+kind,{bodyLimit:16000},async(req,reply)=>{
  reply.header('Cache-Control','no-store');try{const a=req.user!;if(!a.tenantId||!a.companyId||!a.membershipId)return reply.code(403).send({error:'Selected membership required'});
   const r=await limiter.consume({purpose:'handling-'+kind,identity:`${a.tenantId}:${a.companyId}:${a.membershipId}`,limit:kind==='add'?300:60,windowMs:60000});if(!r.allowed)return reply.code(429).header('Retry-After',Math.ceil(r.resetAfterMs/1000)).send({error:'Scan/action rate limit reached. Preserve the original request.'});
   const result=await handlingTransaction(tx=>mutatePackedLoad(tx,a,kind,req.body));return{operationId:(req.body as {operationId:string}).operationId,result};
  }catch(e){return failure(reply,e);}
 });
 for(const [path,mutate] of Object.entries({select:createBulkSelection,revise:reviseBulkSelection,draft:draftBulkPartition}))app.post('/bulk/'+path,{bodyLimit:128000},async(req,reply)=>{reply.header('Cache-Control','no-store');try{const result=await handlingTransaction<unknown>(tx=>mutate(tx,req.user!,req.body));return{operationId:(req.body as {operationId:string}).operationId,result};}catch(e){return failure(reply,e);}});
 app.post('/access-actions',{bodyLimit:16000},async(req,reply)=>{reply.header('Cache-Control','no-store');try{return await mutateHandlingAccess(prisma,req.user!,req.body);}catch(e){return failure(reply,e);}});
 app.post('/assets/save',{bodyLimit:16000},async(req,reply)=>{reply.header('Cache-Control','no-store');try{const result=await handlingTransaction(tx=>saveHandlingAsset(tx,req.user!,req.body));return{operationId:(req.body as {operationId:string}).operationId,result};}catch(e){return failure(reply,e);}});
 for(const kind of ['create','scan','remove','save','review','cancel'] as const)app.post('/batch/'+kind,{bodyLimit:64000},async(req,reply)=>{reply.header('Cache-Control','no-store');try{const result=await handlingTransaction(tx=>mutatePreparation(tx,req.user!,kind,req.body));return{operationId:(req.body as {operationId:string}).operationId,result};}catch(e){return failure(reply,e);}});
 for(const kind of ['start','observe','missing','review'] as const)app.post('/inspection/'+kind,{bodyLimit:16000},async(req,reply)=>{reply.header('Cache-Control','no-store');try{const result=await handlingTransaction(tx=>mutateInspection(tx,req.user!,kind,req.body));return{operationId:(req.body as {operationId:string}).operationId,result};}catch(e){return failure(reply,e);}});
 for(const [kind,mutate] of Object.entries({'cancel-review':reviewOfferCancellation,'cancel-confirm':confirmOfferCancellation}))app.post('/batch/'+kind,{bodyLimit:16000},async(req,reply)=>{reply.header('Cache-Control','no-store');try{const result=await handlingTransaction(tx=>mutate(tx,req.user!,req.body));return{operationId:(req.body as {operationId:string}).operationId,result};}catch(e){return failure(reply,e);}});
 app.post('/batch/confirm',{bodyLimit:16000},async(req,reply)=>{reply.header('Cache-Control','no-store');try{const result=await handlingTransaction(tx=>confirmPreparation(tx,req.user!,req.body));return{operationId:(req.body as {operationId:string}).operationId,result};}catch(e){return failure(reply,e);}});
};
export default routes;

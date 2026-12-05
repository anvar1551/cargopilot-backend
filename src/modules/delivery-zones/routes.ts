import type {FastifyPluginAsync,FastifyReply} from "fastify";
import {ZodError} from "zod";
import prisma from "../../config/prismaClient";
import {fastifyAuth} from "../identity-access/transport/fastify-auth";
import {CoverageGeometryError} from "./geometry";
import {coverageWorkspace,testCoverage,validateCoverageDraft,coverageReviewItems,coverageHistory,coverageOperation} from "./read";
import {saveCoverageDraft} from "./drafts";
import {reviewCoverage,publishCoverage} from "./publication";
import {createAbuseRateLimiter,type AbuseRateLimiter} from "../../shared/http/abuseRateLimit";
import {readOrderCoverage} from "./order-read";
import type {CoverageTx} from "./drafts";
const coverageTransaction=<T>(work:(tx:CoverageTx)=>Promise<T>)=>prisma.$transaction(async tx=>{
 await tx.$executeRawUnsafe("SET LOCAL statement_timeout='10s'");
 await tx.$executeRawUnsafe("SET LOCAL lock_timeout='3s'");
 return work(tx);
},{maxWait:3000,timeout:15000});
const routes:FastifyPluginAsync<{rateLimiter?:AbuseRateLimiter}>=async (app,options)=>{
 const limiter=options.rateLimiter??createAbuseRateLimiter();
 const mutations={save:saveCoverageDraft,review:reviewCoverage,publish:publishCoverage,test:testCoverage,validate:validateCoverageDraft};
 app.get("/",{preHandler:fastifyAuth()},async(req,reply)=>{
  reply.header("Cache-Control","no-store");
  try{return await coverageTransaction(tx=>coverageWorkspace(tx,req.user!));}catch(e){return failure(reply,e);}
 });
 for(const [path,handler] of Object.entries({"review-items":coverageReviewItems,history:coverageHistory,operation:coverageOperation,"order-decision":readOrderCoverage}))app.get(`/${path}`,{preHandler:fastifyAuth()},async(req,reply)=>{
  reply.header("Cache-Control","no-store");
  try{return await coverageTransaction<Record<string,unknown>>(async tx=>await handler(tx,req.user!,req.query));}catch(e){return failure(reply,e);}
 });
 for(const [path,handler] of Object.entries(mutations))app.post(`/${path}`,{preHandler:fastifyAuth(),bodyLimit:300000},async(req,reply)=>{
  reply.header("Cache-Control","no-store");
  try{
   const actor=req.user!,context=`${actor.tenantId}:${actor.companyId}`,heavy=path==="review"||path==="publish";
   if(!actor.tenantId||!actor.companyId||!actor.membershipId)return reply.code(403).send({error:"Selected company membership required"});
   for(const [identity,limit] of [[`${context}:${actor.membershipId}`,heavy?10:60],[context,heavy?30:180]] as const){
    const decision=await limiter.consume({purpose:`delivery-coverage-${heavy?"review":"edit"}`,identity,limit,windowMs:60000});
    if(!decision.allowed)return reply.header("Retry-After",Math.ceil(decision.resetAfterMs/1000)).code(429).send({error:"Coverage request limit reached. Preserve the request and retry shortly.",code:"COVERAGE_RATE_LIMITED"});
   }
   const result=await coverageTransaction<Record<string,unknown>>(async tx=>await handler(tx,actor,req.body));return {...result,operationId:(req.body as {operationId?:string})?.operationId};
  }catch(e){return failure(reply,e);}
 });
};
function failure(reply:FastifyReply,error:unknown){
 if(error instanceof ZodError)return reply.code(400).send({error:"Check the coverage fields and request identity.",code:"COVERAGE_INVALID",requestId:reply.request.id});
 if(error instanceof CoverageGeometryError)return reply.code(400).send({error:error.message,code:"COVERAGE_GEOMETRY_INVALID",requestId:reply.request.id});
 const status=(error as {statusCode?:number})?.statusCode;
 if(status&&status>=400&&status<500)return reply.code(status).send({error:(error as Error).message,code:"COVERAGE_REJECTED",requestId:reply.request.id});
 return reply.code(503).send({error:"Delivery coverage is unavailable. Retry or contact support; this is not an outside-coverage result.",code:"COVERAGE_UNAVAILABLE",requestId:reply.request.id});
}
export default routes;

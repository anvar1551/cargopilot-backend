import {locationV2} from '../realtime-v2/runtime';
import {locationStream,closeLocationStreams} from '../realtime-v2/gateway';
import type { FastifyPluginAsync } from 'fastify';
import {requireLocationActor} from '../manager-access';
import {managerLocations} from '../application/manager-locations';
import {mutateLocationAccess} from '../manager-provisioning';
import prisma from '../../../config/prismaClient';
import { ZodError } from 'zod';
import { fastifyAuth } from '../../identity-access/transport/fastify-auth';
import { changeShift,currentShift,trackingSample } from '../application/shifts';
import { requestRoadRoute,roadRequestOutcome } from '../application/road-route';
import { monthlyUsage,reportMapInitialization } from '../application/usage';
/** Authentication without a telemetry permission gate is intentional: self-stop after revocation. */
const routes:FastifyPluginAsync=async app=>{
 const call=(work:(req:any)=>Promise<unknown>)=>async(req:any,reply:any)=>{
  reply.header('Cache-Control','no-store');
  try{return await work(req);}catch(e:any){
   const status=e instanceof ZodError?400:[400,403,404,409,422,429,502,503].includes(e.statusCode)?e.statusCode:503;
   const code=e instanceof ZodError?'INVALID_TRACKING_CONTRACT':typeof e.code==='string'&&/^[A-Z_]{5,60}$/.test(e.code)?e.code:'LIVE_MAP_FOUNDATION_UNAVAILABLE';
   return reply.code(status).send({code,error:status===503?'Tracking or routing service unavailable':code,correlationId:req.id});
  }
 };
 const auth={preHandler:fastifyAuth(),bodyLimit:4096};
 app.addHook('preClose',async()=>{closeLocationStreams();});
 app.get('/manager/stream',auth,async(req,reply)=>{try{return await locationStream(req,reply);}catch(e:any){return reply.code(e instanceof ZodError?400:[400,403,404,429,503].includes(e.statusCode)?e.statusCode:503).send({code:'LOCATION_STREAM_UNAVAILABLE'});}});
 app.get('/manager/access',auth,call(req=>prisma.$transaction(async tx=>{await requireLocationActor(tx,req.user,'drivers.location.view');return {contract:'manager-location-access.v1',capabilities:['drivers.location.view'],delivery:locationV2()?'sse':'polling'};})));
 app.get('/manager/snapshot',auth,call(req=>managerLocations(req.user,req.query)));
 app.post('/manager/access-actions',{...auth,bodyLimit:16384},call(req=>mutateLocationAccess(prisma,req.user,req.body)));
 app.get('/shifts/current',auth,call(req=>{if(locationV2()&&String(req.query.protocol)!=='2')throw Object.assign(Error('Tracking client update required'),{statusCode:409,code:'LOCATION_CLIENT_UPGRADE_REQUIRED'});let c;try{c=JSON.parse(String(req.query.context??''));}catch{throw Object.assign(Error(),{statusCode:400});}return currentShift(req.user,c);}));
 app.post('/shifts/start',auth,call(req=>changeShift(req.user,req.body,'start')));
 app.post('/shifts/end',auth,call(req=>changeShift(req.user,req.body,'end')));
 app.post('/shifts/sample',auth,call(req=>trackingSample(req.user,req.body)));
 app.post('/shifts/heartbeat',auth,call(req=>trackingSample(req.user,req.body,true)));
 app.post('/road-route',auth,call(req=>requestRoadRoute(req.user,req.body)));
 app.get('/road-route/outcome',auth,call(req=>{let context;try{context=JSON.parse(String(req.query.context??''));}catch{throw Object.assign(Error(),{statusCode:400});}return roadRequestOutcome(req.user,{context,operationId:req.query.operationId});}));
 app.post('/usage/map-initialization',auth,call(req=>reportMapInitialization(req.user,req.body)));
 app.get('/usage/month',auth,call(req=>monthlyUsage(req.user,req.query.month)));
};
export default routes;

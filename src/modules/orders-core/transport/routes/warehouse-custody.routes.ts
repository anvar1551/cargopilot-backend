import { readReceivingScan, readReceivingReceipt } from "../../read/receiving-scan";
import parcelReceivingRoutes from '../../receiving/routes';
import type { FastifyPluginAsync } from "fastify";
import { fastifyAuth } from "../../../identity-access/transport/fastify-auth";
import { executeWarehouseCustody, readWarehouseCustody } from "../../operations/warehouse-custody";
import { sendError, emitMutationInvalidation } from "../shared";
import prisma from "../../../../config/prismaClient";
import { emitPersistedDriverNotification } from "../../../realtime-core/realtimeHub";
import { listCustodyWork } from "../../read/custody-work";
import { readCustodyOptions } from "../../read/custody-options";
import { readDriverWork, readPickupDestinations } from "../../read/driver-work";
import { readParcelOfferOutcome } from '../../read/offer-outcome';

const routes: FastifyPluginAsync = async fastify => {
  await fastify.register(parcelReceivingRoutes);
  fastify.get("/receiving-scan",{preHandler:fastifyAuth()},async(req,reply)=>{reply.header("Cache-Control","no-store");try{return await readReceivingScan(req.user!,req.query);}catch(error){return sendError(reply,error);}});
  fastify.get<{Params:{id:string;operationId:string}}>("/:id/receiving-receipt/:operationId",{preHandler:fastifyAuth()},async(req,reply)=>{reply.header("Cache-Control","no-store");try{return await readReceivingReceipt(req.user!,req.params.id,req.params.operationId);}catch(error){return sendError(reply,error);}});
  fastify.get<{Params:{id:string;offerId:string}}>('/:id/custody-offer/:offerId',{preHandler:fastifyAuth()},async(req,reply)=>{reply.header('Cache-Control','no-store');try{return await readParcelOfferOutcome(req.user!,req.params.id,req.params.offerId);}catch(error){return sendError(reply,error);}});
  fastify.get<{Params:{id:string}}>("/:id/driver-work", {preHandler:fastifyAuth()}, async (request,reply) => {
    reply.header("Cache-Control","no-store");
    try{return await readDriverWork(request.user!,request.params.id);}catch(error){return sendError(reply,error);}
  });
  fastify.get<{Params:{id:string}}>("/:id/pickup-destinations", {preHandler:fastifyAuth()}, async (request,reply) => {
    reply.header("Cache-Control","no-store");
    try{return await readPickupDestinations(request.user!,request.params.id,request.query);}catch(error){return sendError(reply,error);}
  });
  fastify.get("/custody-work", { preHandler: fastifyAuth() }, async (request, reply) => {
    reply.header("Cache-Control","no-store");
    try { return await listCustodyWork(request.user!, request.query); } catch (error) { return sendError(reply, error); }
  });
  fastify.get<{Params:{id:string}}>("/:id/custody", {preHandler:fastifyAuth()}, async (request,reply) => {
    reply.header("Cache-Control","no-store");
    try{return await readWarehouseCustody(request.user!,request.params.id);}catch(error){return sendError(reply,error);}
  });
  fastify.get<{Params:{id:string}}>("/:id/custody-options", {preHandler:fastifyAuth()}, async (request,reply) => {
    reply.header("Cache-Control","no-store");
    try{return await readCustodyOptions(request.user!,request.params.id,request.query);}catch(error){return sendError(reply,error);}
  });
  fastify.post<{Params:{id:string}}>("/:id/custody", {preHandler:fastifyAuth()}, async (request,reply) => {
    try{
      const result=await executeWarehouseCustody(request.user!,request.params.id,request.body);
      const receipt=result as {trackingId?:string};
      if(receipt.trackingId){
        const notification=await prisma.userNotification.findFirst({where:{dispatchTrackingId:receipt.trackingId,orderId:request.params.id,
          tenantId:request.user!.tenantId!,companyId:request.user!.companyId!},select:{id:true}});
        if(notification) void emitPersistedDriverNotification(notification.id).catch(()=>undefined);
      }
      await emitMutationInvalidation("order_mutation");
      return result;
    }catch(error){return sendError(reply,error);}
  });
};
export default routes;

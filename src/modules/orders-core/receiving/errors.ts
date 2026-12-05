import type {FastifyReply} from "fastify";
import {ZodError} from "zod";
import {sendError} from "../transport/shared";
export function receivingError(reply:FastifyReply,error:unknown) {
  if(error instanceof ZodError)return reply.code(400).send({error:"Invalid receiving request"});
  const status=(error as {statusCode?:number})?.statusCode;
  if(typeof status==='number'&&status>=400&&status<500)return sendError(reply,error);
  return reply.code(503).send({error:"Warehouse incident service is temporarily unavailable. Retry or contact support.",code:"WAREHOUSE_RECEIVING_UNAVAILABLE",requestId:reply.request.id});
}

import { z } from 'zod';
import { createHash } from 'crypto';
export const contextSchema = z.object({userId:z.string().uuid(),tenantId:z.string().uuid(),tenantMembershipId:z.string().uuid(),companyId:z.string().uuid(),companyMembershipId:z.string().uuid()}).strict();
export const shiftCommand = z.object({contract:z.literal('driver-shift.v1'),context:contextSchema,operationId:z.string().uuid(),shiftId:z.string().uuid(),deviceId:z.string().uuid(),consent:z.literal('foreground.v1').optional(),foregroundPermission:z.literal(true).optional()}).strict();
export const sampleCommand = z.object({contract:z.literal('driver-shift.v1'),context:contextSchema,shiftId:z.string().uuid(),deviceId:z.string().uuid(),session:z.object({epoch:z.string().uuid(),generation:z.string().uuid()}).strict().optional(),sampleId:z.string().uuid(),sequence:z.number().int().positive().max(Number.MAX_SAFE_INTEGER),observedAt:z.string().datetime(),lat:z.number().finite().min(-90).max(90),lng:z.number().finite().min(-180).max(180),accuracyM:z.number().finite().min(0).max(5000).optional()}).strict();
export const heartbeatCommand = z.object({contract:z.literal('driver-shift.v1'),context:contextSchema,shiftId:z.string().uuid(),deviceId:z.string().uuid()}).strict();
export type TrackingContext = z.infer<typeof contextSchema>;
export function failure(code:string,statusCode=409):never {throw Object.assign(new Error(code),{code,statusCode});}
export function digest(value:unknown){return createHash('sha256').update(JSON.stringify(value)).digest('hex');}
export function bindContext(actor:any,context:TrackingContext){
 if(!actor || actor.membershipId!==actor.companyMembershipId || Object.entries(context).some(([k,v])=>v!== (k==='userId'?actor.id:actor[k]))) failure('SELECTED_CONTEXT_REQUIRED',403);
 return context;
}
export function validateSampleTime(observedAt:string,now:Date,lastObservedAt?:Date|null){
 const time=Date.parse(observedAt);
 if(time>now.getTime()+15_000) failure('SAMPLE_FUTURE',422);
 if(time<now.getTime()-120_000) failure('SAMPLE_STALE',422);
 if(lastObservedAt && time<=lastObservedAt.getTime()) failure('SAMPLE_OUT_OF_ORDER',409);
}

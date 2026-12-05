import {z} from "zod";
import type {Prisma} from "@prisma/client";
import {uuid} from "../orders-core/receiving/policy";
import {orderError,type OrderActor} from "../orders-core/shared";
const child=z.object({operationId:uuid,orderId:uuid,kind:z.enum(['offer-load','accept-load','offer-unload','receive','cancel']),parcelIds:z.array(uuid).min(1).max(100),presentParcelIds:z.array(uuid).min(1).max(100).optional()}).passthrough();
const unit=z.object({tripId:uuid,stopId:uuid,children:z.array(child).min(1).max(100)}).passthrough();
/** Unit rows become visible outside the transaction only with all canonical child
 * receipts committed. A guessed/prepared operation ID grants no bypass. */
export async function assertHandlingExecution(tx:Prisma.TransactionClient,a:OrderActor,args:{operationId:string;orderId:string;kind:string;parcelIds:string[];tripId?:string;stopId?:string}){
 const installed=(await tx.$queryRaw<{ok:boolean}[]>`SELECT to_regclass('"HandlingExecutionUnit"') IS NOT NULL AS ok`)[0]?.ok;
 if(!installed)return false;
 const rows=await tx.$queryRaw<{intent:unknown}[]>`SELECT intent FROM "HandlingExecutionUnit" WHERE "tenantId"=${a.tenantId}::uuid AND "companyId"=${a.companyId}::uuid AND "actorMembershipId"=${a.companyMembershipId}::uuid AND intent->'children' @> ${JSON.stringify([{operationId:args.operationId}])}::jsonb LIMIT 2`;
 if(!rows.length)return false;if(rows.length!==1)throw orderError('Ambiguous original handling execution',409);
 const intent=unit.parse(rows[0].intent),c=intent.children.find(c=>c.operationId===args.operationId);
 if(!c||c.orderId!==args.orderId||c.kind!==args.kind||JSON.stringify([...c.parcelIds].sort())!==JSON.stringify([...args.parcelIds].sort())||args.tripId&&intent.tripId!==args.tripId||args.stopId&&intent.stopId!==args.stopId)throw orderError('Handling execution does not authorize this exact child action',403);
 return true;
}
export async function handlingReceiptEvidence(tx:Prisma.TransactionClient,a:OrderActor,args:{id:string;operationId:string;orderId:string;warehouseId:string;sessionVersion:number;parcelIds:string[]}){
 if(!await assertHandlingExecution(tx,a,{...args,kind:'receive'}))throw orderError('Exact authorized batch receipt required',403);
 const rows=await tx.$queryRaw<{parcelModes:unknown}[]>`SELECT "parcelModes" FROM "HandlingReceiptEvidence" WHERE id=${args.id}::uuid AND "tenantId"=${a.tenantId}::uuid AND "companyId"=${a.companyId}::uuid AND "actorMembershipId"=${a.companyMembershipId}::uuid AND "orderId"=${args.orderId}::uuid AND "warehouseId"=${args.warehouseId}::uuid AND "sessionVersion"=${args.sessionVersion} AND "consumedBy" IS NULL AND "createdAt">clock_timestamp()-interval '5 minutes' FOR UPDATE`;
 if(!rows[0])throw orderError('Fresh exact batch evidence required; review physical presence again',409);
 const modes=z.array(z.object({parcelId:uuid,mode:z.enum(['individual','sealed-manifest']),revisionId:uuid.nullable()})).min(1).max(100).parse(rows[0].parcelModes);
 const units=await tx.$queryRaw<{intent:unknown}[]>`SELECT u.intent FROM "HandlingReceiptEvidence" e JOIN "HandlingExecutionUnit" u ON u.id=e."unitId" AND u."tenantId"=e."tenantId" AND u."companyId"=e."companyId" WHERE e.id=${args.id}::uuid`;
 const expected=unit.parse(units[0]?.intent).children.find(c=>c.operationId===args.operationId);if(!expected)throw orderError('Exact receipt evidence unit required',403);
 if(new Set(modes.map(p=>p.parcelId)).size!==modes.length||JSON.stringify(modes.map(p=>p.parcelId).sort())!==JSON.stringify([...(expected.presentParcelIds??args.parcelIds)].sort())||args.parcelIds.some(id=>!modes.some(m=>m.parcelId===id)))throw orderError('Receipt evidence must cover exactly these unique parcels',409);
 return{parcelIds:modes.map(p=>p.parcelId),modes};
}

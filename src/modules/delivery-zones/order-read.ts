import {z} from "zod";
import {requireExplicitlyScopedOrder} from "../orders-core/domain/order-access";
import {orderError,type OrderActor} from "../orders-core/shared";
import type {CoverageTx} from "./drafts";

/** An order-view permission is required independently of zone administration. */
export async function readOrderCoverage(tx:CoverageTx,actor:OrderActor,query:unknown){
 const {orderId}=z.object({orderId:z.uuid()}).strict().parse(query);
 const order=await requireExplicitlyScopedOrder(actor,orderId,"shipment.view");
 if(order.ownerOrgId!==actor.companyId)throw orderError("Order coverage unavailable",404);
 const installed=await tx.$queryRaw<{installed:boolean}[]>`SELECT to_regclass('"OrderDeliveryCoverageDecision"') IS NOT NULL AS installed`;
 if(!installed[0]?.installed)return {installed:false,decision:null};
 const rows=await tx.$queryRaw<{id:string;generation:number;result:unknown;createdAt:Date;stale:boolean}[]>`
 SELECT d.id,d.generation,d.result,d."createdAt",
 (d.basis IS DISTINCT FROM jsonb_build_object('longitude',o."dropoffLng",'latitude',o."dropoffLat",'serviceType',COALESCE(o."serviceType"::text,''))) AS stale
 FROM "OrderDeliveryCoverageDecision" d JOIN "Order" o ON o.id=d."orderId" AND o."tenantId"=d."tenantId" AND o."ownerOrgId"=d."companyId"
 WHERE d."orderId"=${orderId}::uuid AND d."tenantId"=${actor.tenantId}::uuid AND d."companyId"=${actor.companyId}::uuid`;
 return {installed:true,decision:rows[0]??null};
}

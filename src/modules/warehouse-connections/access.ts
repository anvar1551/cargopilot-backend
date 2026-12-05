import type {Prisma} from "@prisma/client";
import {requireTenantBoundOrderCompanyAuthority} from "../orders-core/domain/company-authority";
import {orderError,type OrderActor} from "../orders-core/shared";
import type {NetworkScope} from "./contracts";
export type ConnectionActor=NetworkScope&{membershipId:string;warehouseIds:string[]};
export async function requireConnectionInstalled(tx:Prisma.TransactionClient){const r=await tx.$queryRaw<{ok:boolean}[]>`SELECT to_regclass('"WarehouseConnectionRevision"') IS NOT NULL AND to_regclass('"LinehaulRouteSelectionEdge"') IS NOT NULL AS ok`;if(!r[0]?.ok)throw orderError("Warehouse connection installation is unavailable",503);}
export async function connectionActor(tx:Prisma.TransactionClient,actor:OrderActor,permission:string):Promise<ConnectionActor>{
 if(!actor.companyMembershipId||!actor.tenantId||!actor.companyId)throw orderError("Selected company membership required",403);
 await tx.$queryRaw`SELECT id FROM "CompanyMembership" WHERE id=${actor.companyMembershipId}::uuid AND "tenantId"=${actor.tenantId}::uuid AND "companyId"=${actor.companyId}::uuid FOR SHARE`;
 const m=await requireTenantBoundOrderCompanyAuthority(tx,actor,permission),ids=[...new Set(m.scopes.filter(s=>s.scopeType==="warehouse").map(s=>s.scopeRefId))].sort();
 if(!ids.length||ids.length>20)throw orderError("Explicit supported warehouse scope required",403);
 await requireConnectionInstalled(tx);return{tenantId:actor.tenantId,companyId:actor.companyId,membershipId:actor.companyMembershipId,warehouseIds:ids};
}
export async function connectionEndpoints(tx:Prisma.TransactionClient,a:ConnectionActor,ids:string[]){
 if(ids.some(id=>!a.warehouseIds.includes(id)))throw orderError("Connection endpoints are unavailable in your scope",403);
 if(await tx.warehouse.count({where:{tenantId:a.tenantId,id:{in:[...new Set(ids)]},type:"warehouse"}})!==new Set(ids).size)throw orderError("Connection endpoints are unavailable in your scope",403);
}

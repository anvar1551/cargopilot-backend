import type {Prisma} from "@prisma/client";
import {z} from "zod";
import {requireTenantBoundOrderCompanyAuthority} from "../orders-core/domain/company-authority";
import {orderError,type OrderActor} from "../orders-core/shared";
import {connectionActor} from "./access";
import {connectionPageSchema,connectionDraft,authorizeConnectionReceipt} from "./configuration";
import {NETWORK_LIMITS} from "./contracts";
type Tx=Prisma.TransactionClient;
export async function connectionAccess(tx:Tx,actor:OrderActor){
 const a=await connectionActor(tx,actor,"warehouseConnection.read"),capabilities={edit:false,publish:false};
 for(const kind of ["edit","publish"] as const)try{await requireTenantBoundOrderCompanyAuthority(tx,actor,`warehouseConnection.${kind}`);capabilities[kind]=true;}catch(e){if((e as {statusCode?:number}).statusCode!==403)throw e;}
 const warehouses=await tx.warehouse.findMany({where:{tenantId:a.tenantId,id:{in:a.warehouseIds},type:"warehouse"},select:{id:true,name:true},orderBy:[{name:"asc"},{id:"asc"}]});
 return{warehouses,capabilities,services:[{value:"DOOR_TO_DOOR",label:"Door-to-door"},{value:"POINT_TO_DOOR",label:"Point-to-door"}],limits:NETWORK_LIMITS,notice:"Network diagram · Not a road route"};
}
export async function connectionList(tx:Tx,actor:OrderActor,raw:unknown){
 const a=await connectionActor(tx,actor,"warehouseConnection.read"),v=connectionPageSchema.parse(raw);
 // Never expose active or draft endpoints that fall outside the current scope.
 const rows=await tx.$queryRaw<Record<string,unknown>[]>`
 SELECT c.id,c."activeRevisionId",r.action AS "activeAction",r."fromWarehouseId" AS "activeFromWarehouseId",r."toWarehouseId" AS "activeToWarehouseId",r."serviceTypes" AS "activeServiceTypes",r."transportMode" AS "activeTransportMode",d.version,d."baseRevisionId",d.action,d."fromWarehouseId",d."toWarehouseId",d."serviceTypes",d."transportMode",d.reason,f.name AS "fromName",t.name AS "toName",af.name AS "activeFromName",atw.name AS "activeToName"
 FROM "WarehouseConnection" c JOIN "WarehouseConnectionDraft" d ON d."connectionId"=c.id AND d."tenantId"=c."tenantId" AND d."companyId"=c."companyId"
 JOIN "Warehouse" f ON f.id=d."fromWarehouseId" AND f."tenantId"=c."tenantId" JOIN "Warehouse" t ON t.id=d."toWarehouseId" AND t."tenantId"=c."tenantId"
 LEFT JOIN "WarehouseConnectionRevision" r ON r.id=c."activeRevisionId" AND r."connectionId"=c.id AND r."tenantId"=c."tenantId" AND r."companyId"=c."companyId"
 LEFT JOIN "Warehouse" af ON af.id=r."fromWarehouseId" AND af."tenantId"=c."tenantId" LEFT JOIN "Warehouse" atw ON atw.id=r."toWarehouseId" AND atw."tenantId"=c."tenantId"
 WHERE c."tenantId"=${a.tenantId}::uuid AND c."companyId"=${a.companyId}::uuid AND d."fromWarehouseId"=ANY(${a.warehouseIds}::uuid[]) AND d."toWarehouseId"=ANY(${a.warehouseIds}::uuid[])
 AND (r.id IS NULL OR (r."fromWarehouseId"=ANY(${a.warehouseIds}::uuid[]) AND r."toWarehouseId"=ANY(${a.warehouseIds}::uuid[])))
 AND (${v.after??null}::uuid IS NULL OR c.id>${v.after??null}::uuid) AND (${v.connectionId??null}::uuid IS NULL OR c.id=${v.connectionId??null}::uuid)
 AND (${v.view}='all' OR (${v.view}='active' AND r.action='publish') OR (${v.view}='retired' AND r.action='retire') OR (${v.view}='draft' AND (r.id IS NULL OR d.action IS DISTINCT FROM r.action OR d."fromWarehouseId" IS DISTINCT FROM r."fromWarehouseId" OR d."toWarehouseId" IS DISTINCT FROM r."toWarehouseId" OR d."serviceTypes" IS DISTINCT FROM r."serviceTypes")))
 AND (${v.search??null}::text IS NULL OR strpos(lower(f.name||' '||t.name),lower(${v.search??null}::text))>0) ORDER BY c.id LIMIT 21`;
 return{items:rows.slice(0,20),next:rows.length>20?rows[19].id:null};
}
export async function connectionHistory(tx:Tx,actor:OrderActor,raw:unknown){
 const a=await connectionActor(tx,actor,"warehouseConnection.read"),v=z.object({connectionId:z.uuid(),before:z.coerce.number().int().positive().optional()}).strict().parse(raw);await connectionDraft(tx,a,v.connectionId);
 const rows=await tx.$queryRaw<Record<string,unknown>[]>`SELECT id,generation,action,"fromWarehouseId","toWarehouseId","serviceTypes","transportMode",reason,"createdAt" FROM "WarehouseConnectionRevision" WHERE "tenantId"=${a.tenantId}::uuid AND "companyId"=${a.companyId}::uuid AND "connectionId"=${v.connectionId}::uuid AND "fromWarehouseId"=ANY(${a.warehouseIds}::uuid[]) AND "toWarehouseId"=ANY(${a.warehouseIds}::uuid[]) AND (${v.before??null}::integer IS NULL OR generation<${v.before??null}::integer) ORDER BY generation DESC LIMIT 21`;
 return{items:rows.slice(0,20),next:rows.length>20?rows[19].generation:null};
}
export async function connectionOperation(tx:Tx,actor:OrderActor,raw:unknown){
 const a=await connectionActor(tx,actor,"warehouseConnection.read"),v=z.object({operationId:z.uuid()}).strict().parse(raw),r=(await tx.$queryRaw<{kind:string;result:{connectionId?:string;candidate?:{connectionId:string}}}[]>`SELECT kind,result FROM "WarehouseConnectionOperation" WHERE id=${v.operationId}::uuid AND "tenantId"=${a.tenantId}::uuid AND "companyId"=${a.companyId}::uuid AND "actorMembershipId"=${a.membershipId}::uuid`)[0];
 if(!r)throw orderError("Original connection receipt unavailable; preserve the request for reconciliation",404);
 await authorizeConnectionReceipt(tx,a,r.result);return{operationId:v.operationId,kind:r.kind,result:r.result};
}

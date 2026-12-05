import {randomUUID} from "node:crypto";
import type {Prisma} from "@prisma/client";
import {canonicalHash} from "../orders-core/receiving/policy";
import {orderError,type OrderActor} from "../orders-core/shared";
export type HandlingTx=Prisma.TransactionClient;
export async function handlingOriginal(tx:HandlingTx,a:OrderActor,kind:string,input:{operationId:string}) {
 const hash=canonicalHash({contract:"warehouse-handling.v1",kind,input});
 await tx.$queryRaw`SELECT pg_advisory_xact_lock(hashtextextended(${`handling-operation:${a.tenantId}:${input.operationId}`},0))::text`;
 const rows=await tx.$queryRaw<{kind:string;actorMembershipId:string;intentHash:string;result:Prisma.JsonValue}[]>`SELECT kind,"actorMembershipId","intentHash",result FROM "HandlingOperation" WHERE id=${input.operationId}::uuid AND "tenantId"=${a.tenantId}::uuid AND "companyId"=${a.companyId}::uuid`;
 if(rows[0]&&(rows[0].kind!==kind||rows[0].actorMembershipId!==a.companyMembershipId||rows[0].intentHash!==hash))throw orderError("Original handling operation content or actor differs",409);
 return {hash,result:rows[0]?.result??null};
}
export async function handlingReceipt(tx:HandlingTx,a:OrderActor,kind:string,input:{operationId:string},hash:string,result:unknown,loadId:string|null=null) {
 const receipt={...(result as Record<string,unknown>),operationId:input.operationId};
 await tx.$executeRaw`INSERT INTO "HandlingOperation"(id,"tenantId","companyId","actorMembershipId",kind,"intentHash",intent,result) VALUES(${input.operationId}::uuid,${a.tenantId}::uuid,${a.companyId}::uuid,${a.companyMembershipId}::uuid,${kind},${hash},${JSON.stringify(input)}::jsonb,${JSON.stringify(receipt)}::jsonb)`;
 await tx.$executeRaw`INSERT INTO "HandlingEvent"(id,"tenantId","companyId","loadId","operationId","actorMembershipId",kind,content) VALUES(${randomUUID()}::uuid,${a.tenantId}::uuid,${a.companyId}::uuid,${loadId}::uuid,${input.operationId}::uuid,${a.companyMembershipId}::uuid,${kind},${JSON.stringify(receipt)}::jsonb)`;
 return receipt;
}

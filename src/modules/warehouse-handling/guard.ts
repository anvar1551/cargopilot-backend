import type {Prisma} from "@prisma/client";
import {orderError,type OrderActor} from "../orders-core/shared";
/** Schema-first and receipt-safe: callers invoke after an original receipt lookup. */
export async function assertNoLegacyPackedMutation(tx:Prisma.TransactionClient,a:Pick<OrderActor,'tenantId'|'companyId'>,orderId:string,parcelIds?:string[]){
 if(!a.tenantId||!a.companyId)throw orderError('Selected company scope required',403);
 const installed=(await tx.$queryRaw<{ok:boolean}[]>`SELECT to_regclass('"PackedLoadMember"') IS NOT NULL AS ok`)[0]?.ok;
 if(!installed)return;
 const rows=await tx.$queryRaw<{blocked:boolean}[]>`SELECT EXISTS(SELECT 1 FROM "PackedLoadMember" m WHERE m."tenantId"=${a.tenantId}::uuid AND m."companyId"=${a.companyId}::uuid AND m."orderId"=${orderId}::uuid AND m."removedAt" IS NULL AND (${parcelIds??null}::uuid[] IS NULL OR m."parcelId"=ANY(${parcelIds??[]}::uuid[]))) AS blocked`;
 if(rows[0]?.blocked)throw orderError('This cargo belongs to an active container. Use compatible container handling; loose or whole-order changes cannot bypass its manifest.',409);
}

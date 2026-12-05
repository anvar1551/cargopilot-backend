import { randomUUID } from "crypto";
import type { Prisma } from "@prisma/client";
import { orderError, type OrderActor } from "../orders-core/shared";
import { requireCoverageActor, requireServingWarehouse, type CoverageActor } from "./access";
import { coverageHash, saveCoverageSchema } from "./contracts";
import { normalizeCoverageGeometry, type SpatialQuery } from "./geometry";

export type CoverageTx = Prisma.TransactionClient;
export const spatialQuery=(tx:CoverageTx):SpatialQuery => async <T extends Record<string,unknown>>(sql:string,values:unknown[])=>tx.$queryRawUnsafe<T[]>(sql,...values);
export async function lockCoverageCatalog(tx:CoverageTx,a:CoverageActor) {
  await tx.$queryRaw`SELECT pg_advisory_xact_lock(hashtextextended(${`coverage-catalog:${a.tenantId}:${a.companyId}`},0))::text`;
  await tx.$executeRaw`INSERT INTO "DeliveryCoverageCatalog"("tenantId","companyId") VALUES(${a.tenantId}::uuid,${a.companyId}::uuid) ON CONFLICT DO NOTHING`;
  const rows=await tx.$queryRaw<{generation:number}[]>`SELECT generation FROM "DeliveryCoverageCatalog" WHERE "tenantId"=${a.tenantId}::uuid AND "companyId"=${a.companyId}::uuid FOR UPDATE`;
  return rows[0].generation;
}
export async function coverageReceipt(tx:CoverageTx,a:CoverageActor,id:string,kind:string,hash:string) {
  await tx.$queryRaw`SELECT pg_advisory_xact_lock(hashtextextended(${`delivery-coverage:${id}`},0))::text`;
  const rows=await tx.$queryRaw<{tenantId:string;companyId:string;actorMembershipId:string;kind:string;intentHash:string;result:unknown}[]>`SELECT "tenantId","companyId","actorMembershipId",kind,"intentHash",result FROM "DeliveryCoverageOperation" WHERE id=${id}::uuid`;
  const prior=rows[0];
  if(!prior) return null;
  if(prior.tenantId!==a.tenantId||prior.companyId!==a.companyId||prior.actorMembershipId!==a.membershipId||prior.kind!==kind||prior.intentHash!==hash) throw orderError("Operation identity already belongs to a different request",409);
  return {result:prior.result,replayed:true};
}
export async function storeCoverageReceipt(tx:CoverageTx,a:CoverageActor,id:string,kind:string,hash:string,result:unknown) {
  await tx.$executeRaw`INSERT INTO "DeliveryCoverageOperation"(id,"tenantId","companyId","actorMembershipId",kind,"intentHash",result) VALUES(${id}::uuid,${a.tenantId}::uuid,${a.companyId}::uuid,${a.membershipId}::uuid,${kind},${hash},${JSON.stringify(result)}::jsonb)`;
}
export async function coverageEvent(tx:CoverageTx,a:CoverageActor,zoneId:string,operationId:string,kind:string,content:unknown) {
  await tx.$executeRaw`INSERT INTO "DeliveryCoverageEvent"(id,"tenantId","companyId","zoneId","operationId","actorMembershipId",kind,content) VALUES(${randomUUID()}::uuid,${a.tenantId}::uuid,${a.companyId}::uuid,${zoneId}::uuid,${operationId}::uuid,${a.membershipId}::uuid,${kind},${JSON.stringify(content)}::jsonb)`;
}
export type ZoneDraft={zoneId:string;version:number;baseRevisionId:string|null;action:"publish"|"retire";name:string;warehouseId:string;serviceTypes:string[];boundary:unknown;reason:string};
export async function getDraft(tx:CoverageTx,a:CoverageActor,id:string) {
  const rows=await tx.$queryRaw<ZoneDraft[]>`SELECT "zoneId",version,"baseRevisionId",action,name,"warehouseId","serviceTypes",boundary,reason FROM "DeliveryZoneDraft" WHERE "tenantId"=${a.tenantId}::uuid AND "companyId"=${a.companyId}::uuid AND "zoneId"=${id}::uuid`;
  if(!rows[0]) throw orderError("Delivery zone draft not found",404);
  return rows[0];
}

/** Caller supplies the transaction; an error rolls back draft, receipt and audit together. */
export async function saveCoverageDraft(tx:CoverageTx,actor:OrderActor,body:unknown) {
  const a=await requireCoverageActor(tx,actor,"deliveryZone.edit");
  const input=saveCoverageSchema.parse(body);
  const boundary=normalizeCoverageGeometry(input.boundary,true);
  const normalized={...input,serviceTypes:[...input.serviceTypes].sort(),boundary};
  const hash=coverageHash("save",normalized);
  const replay=await coverageReceipt(tx,a,input.operationId,"save",hash);
  if(replay) return replay;
  await requireServingWarehouse(tx,a,input.warehouseId);
  await lockCoverageCatalog(tx,a);
  const zones=await tx.$queryRaw<{activeRevisionId:string|null}[]>`SELECT "activeRevisionId" FROM "DeliveryZone" WHERE "tenantId"=${a.tenantId}::uuid AND "companyId"=${a.companyId}::uuid AND id=${input.zoneId}::uuid FOR UPDATE`;
  if(!zones.length) {
    if(input.expectedVersion!==0||input.baseRevisionId!==null||input.action!=="publish") throw orderError("Draft context changed; reload before saving",409);
    const count=await tx.$queryRaw<{count:number}[]>`SELECT count(*)::int AS count FROM "DeliveryZone" WHERE "tenantId"=${a.tenantId}::uuid AND "companyId"=${a.companyId}::uuid`;
    if(count[0].count>=500) throw orderError("Current tested limit is 500 zones per company",422);
    const inserted=await tx.$queryRaw<{id:string}[]>`INSERT INTO "DeliveryZone"(id,"tenantId","companyId") VALUES(${input.zoneId}::uuid,${a.tenantId}::uuid,${a.companyId}::uuid) ON CONFLICT(id) DO NOTHING RETURNING id`;
    if(!inserted.length)throw orderError("Delivery zone unavailable",404);
  } else {
    const prior=await getDraft(tx,a,input.zoneId);
    await requireServingWarehouse(tx,a,prior.warehouseId);
    if(prior.version!==input.expectedVersion||zones[0].activeRevisionId!==input.baseRevisionId) throw orderError("Draft or published coverage changed; reload before saving",409);
    if(input.action==="retire"&&!zones[0].activeRevisionId) throw orderError("Only published coverage can be retired",409);
  }
  const version=input.expectedVersion+1;
  await tx.$executeRaw`INSERT INTO "DeliveryZoneDraft"("zoneId","tenantId","companyId",version,"baseRevisionId",action,name,"warehouseId","serviceTypes",boundary,reason,"actorMembershipId") VALUES(${input.zoneId}::uuid,${a.tenantId}::uuid,${a.companyId}::uuid,${version},${input.baseRevisionId}::uuid,${input.action},${input.name},${input.warehouseId}::uuid,${normalized.serviceTypes}::text[],${JSON.stringify(boundary)}::jsonb,${input.reason},${a.membershipId}::uuid) ON CONFLICT("zoneId") DO UPDATE SET version=EXCLUDED.version,"baseRevisionId"=EXCLUDED."baseRevisionId",action=EXCLUDED.action,name=EXCLUDED.name,"warehouseId"=EXCLUDED."warehouseId","serviceTypes"=EXCLUDED."serviceTypes",boundary=EXCLUDED.boundary,reason=EXCLUDED.reason,"actorMembershipId"=EXCLUDED."actorMembershipId","updatedAt"=clock_timestamp()`;
  const result={zoneId:input.zoneId,version,baseRevisionId:input.baseRevisionId,boundary};
  await storeCoverageReceipt(tx,a,input.operationId,"save",hash,result);
  await coverageEvent(tx,a,input.zoneId,input.operationId,"saved",{version,action:input.action});
  return {result,replayed:false};
}

import { randomUUID } from "crypto";
import type { Prisma } from "@prisma/client";
import type { CreationRequest } from "../orders-core/domain/creation-request";
import { matchDeliveryCoverage } from "./spatial-repository";
import { spatialQuery } from "./drafts";

/** Called only after fresh order creation authority and before its durable receipt. */
export async function recordCreationCoverage(tx:Prisma.TransactionClient,request:CreationRequest,order:{id:string;dropoffLng:number|null;dropoffLat:number|null;serviceType:string|null}) {
  // Never retrofit coverage onto saved legacy intents or committed receipt replays.
  if(request.normalizationVersion!==3) return;
  // Serialize even an empty catalog against first publication. Both paths use this key.
  await tx.$queryRaw`SELECT pg_advisory_xact_lock(hashtextextended(${`coverage-catalog:${request.tenantId}:${request.companyId}`},0))::text`;
  const basis={longitude:order.dropoffLng,latitude:order.dropoffLat,serviceType:order.serviceType??""};
  const result=await matchDeliveryCoverage(spatialQuery(tx),request,basis);
  await tx.$executeRaw`INSERT INTO "OrderDeliveryCoverageDecision"(id,"tenantId","companyId","orderId","policyVersion",generation,basis,result) VALUES(${randomUUID()}::uuid,${request.tenantId}::uuid,${request.companyId}::uuid,${order.id}::uuid,1,${result.generation},${JSON.stringify(basis)}::jsonb,${JSON.stringify(result)}::jsonb)`;
}

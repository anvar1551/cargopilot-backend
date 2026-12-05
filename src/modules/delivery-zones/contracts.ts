import { createHash } from "crypto";
import { z } from "zod";
import { COVERAGE_SERVICES } from "./geometry";

export const coverageScopeSchema = z.object({tenantId:z.uuid(),companyId:z.uuid()}).strict();
export type CoverageScope = z.infer<typeof coverageScopeSchema>;
export const saveCoverageSchema = z.object({
  operationId:z.uuid(), zoneId:z.uuid(), expectedVersion:z.number().int().min(0),
  baseRevisionId:z.uuid().nullable(), action:z.enum(["publish","retire"]),
  name:z.string().trim().min(1).max(100), warehouseId:z.uuid(),
  serviceTypes:z.array(z.enum(COVERAGE_SERVICES)).min(1).max(2).refine(v=>new Set(v).size===v.length,"Choose each service only once"),
  boundary:z.unknown(), reason:z.string().trim().max(1000),
}).strict().refine(v=>v.action!=="retire"||v.reason.length>0,"Explain why this zone is being retired.");
export const reviewCoverageSchema = z.object({operationId:z.uuid(),zoneId:z.uuid(),expectedVersion:z.number().int().positive()}).strict();
export const publishCoverageSchema = z.object({operationId:z.uuid(),reviewId:z.uuid(),basisHash:z.string().regex(/^[a-f0-9]{64}$/)}).strict();

export type CoverageMatch = {
  status:"matched"|"outside_coverage"|"conflict"|"missing_location"|"unsupported_service"|"not_configured";
  generation:number;
  matches:Array<{zoneId:string;revisionId:string;name:string;warehouseId:string}>;
  transportPath:{status:"not_evaluated"};
  dispatchEligibility:{status:"not_evaluated"};
};
export function coverageResult(status:CoverageMatch["status"],generation:number,matches:CoverageMatch["matches"]=[]):CoverageMatch {
  return {status,generation,matches,transportPath:{status:"not_evaluated"},dispatchEligibility:{status:"not_evaluated"}};
}

function canonical(value:unknown):string {
  if(value===null||typeof value!=="object") return JSON.stringify(value);
  if(Array.isArray(value)) return `[${value.map(canonical).join(",")}]`;
  return `{${Object.keys(value).sort().map(key=>`${JSON.stringify(key)}:${canonical((value as Record<string,unknown>)[key])}`).join(",")}}`;
}
/** Versioned envelope keeps receipt identities independent of object-key ordering. */
export function coverageHash(kind:string,value:unknown):string {
  return createHash("sha256").update(canonical({contract:"delivery-coverage.v1",kind,value})).digest("hex");
}

import type { Prisma } from "@prisma/client";
import { requireTenantBoundOrderCompanyAuthority } from "../orders-core/domain/company-authority";
import { orderError, type OrderActor } from "../orders-core/shared";
import { coverageScopeSchema } from "./contracts";

export {DELIVERY_ZONE_PROFILES} from "../identity-access/application/delivery-zone-profiles";
export type CoverageActor = {tenantId:string;companyId:string;membershipId:string;warehouseIds:string[]};
export async function requireCoverageActor(tx:Prisma.TransactionClient,actor:OrderActor,permission:string):Promise<CoverageActor> {
  if(!actor?.companyMembershipId) throw orderError("Selected membership required",403);
  // Parse only the context fields: the complete actor has additional trusted fields.
  const context=coverageScopeSchema.safeParse({tenantId:actor.tenantId,companyId:actor.companyId});
  if(!context.success) throw orderError("Selected company context required",403);
  await tx.$queryRaw`SELECT id FROM "CompanyMembership" WHERE id=${actor.companyMembershipId}::uuid AND "tenantId"=${context.data.tenantId}::uuid AND "companyId"=${context.data.companyId}::uuid FOR SHARE`;
  const membership=await requireTenantBoundOrderCompanyAuthority(tx,actor,permission);
  const warehouseIds=[...new Set(membership.scopes.filter(s=>s.scopeType==="warehouse").map(s=>s.scopeRefId))].sort();
  if(!warehouseIds.length) throw orderError("Explicit delivery-zone warehouse scope required",403);
  const installed=await tx.$queryRaw<{installed:boolean}[]>`SELECT to_regclass('"DeliveryZoneRevision"') IS NOT NULL AND to_regclass('"DeliveryCoverageOperation"') IS NOT NULL AS installed`;
  if(!installed[0]?.installed) throw orderError("Delivery coverage installation is unavailable",503);
  return {...context.data,membershipId:actor.companyMembershipId,warehouseIds};
}
export async function requireServingWarehouse(tx:Prisma.TransactionClient,actor:CoverageActor,id:string) {
  if(!actor.warehouseIds.includes(id)) throw orderError("Serving warehouse is outside your authorized scope",403);
  const warehouse=await tx.warehouse.findFirst({where:{id,tenantId:actor.tenantId,type:"warehouse"},select:{id:true}});
  if(!warehouse) throw orderError("Serving warehouse is unavailable",403);
}

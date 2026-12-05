import { Prisma } from "@prisma/client";
import { orderError } from "../shared";
import type { OrderActor } from "../shared";

/** Operational status only, after the caller authorized the work/detail read. */
export async function warehouseHoldSummary(tx: Prisma.TransactionClient, actor: OrderActor, orderIds: string[], warehouseIds: string[]) {
  const scopes = new Set(actor.scopes?.filter(s => s.scopeType === "warehouse").map(s => s.scopeRefId));
  const warehouses = [...new Set(warehouseIds)].filter(id => scopes.has(id));
  if (!actor.tenantId || !actor.companyId || !actor.companyMembershipId || !orderIds.length || !warehouses.length) return [];
  const rows = await tx.$queryRaw<{orderId:string; incidentId:string; warehouseId:string; parcelCode:string; kind:string}[]>`
    SELECT i."orderId", i.id AS "incidentId", i."warehouseId", p."parcelCode", i.kind
    FROM "WarehouseIncident" i JOIN "Parcel" p ON p.id=i."parcelId" AND p."orderId"=i."orderId"
    WHERE i."tenantId"=${actor.tenantId}::uuid AND i."companyId"=${actor.companyId}::uuid
      AND i."orderId" IN (${Prisma.join(orderIds.map(id=>Prisma.sql`${id}::uuid`))})
      AND i."warehouseId" IN (${Prisma.join(warehouses.map(id=>Prisma.sql`${id}::uuid`))})
      AND i."dispatchHold"
    ORDER BY i."orderId", i.id LIMIT 5001`;
  if(rows.length>5000)throw orderError("Incident status unavailable: scoped result limit exceeded",503);
  return rows;
}

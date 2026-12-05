import type { Prisma } from "@prisma/client";
import { loadCustodySource } from "../orders-core/domain/custody-access";
import { orderError, type OrderActor } from "../orders-core/shared";
/** No adoption or repair of ambiguous legacy custody. Publication requires canonical parcel provenance. */
export async function requireInitialWarehouseProvenance(
  tx: Prisma.TransactionClient,
  a: OrderActor,
  orderId: string,
  warehouseId: string,
) {
  const s = await loadCustodySource(tx, a, orderId);
  if (
    !(await tx.order.findFirst({
      where: {
        id: orderId,
        tenantId: a.tenantId!,
        ownerOrgId: a.companyId!,
        OR: [{ assignedOrgId: null }, { assignedOrgId: a.companyId! }],
      },
      select: { id: true },
    }))
  )
    throw orderError("Current company order assignment required", 403);
  if (
    s.latest?.phase !== "warehouse" ||
    s.latest.warehouseId !== warehouseId ||
    s.order.status !== "at_warehouse" ||
    s.order.currentWarehouseId !== warehouseId
  )
    throw orderError(
      "Complete canonical warehouse receipt is required before the first planned journey",
      409,
    );
  const parcels = await tx.parcel.findMany({
      where: { orderId },
      select: { id: true },
      take: 101,
    }),
    links = await tx.orderCustodyParcel.findMany({
      where: { actionId: s.latest.id, orderId },
      select: { parcelId: true },
    });
  if (
    !parcels.length ||
    parcels.length > 100 ||
    parcels
      .map((p) => p.id)
      .sort()
      .join() !==
      links
        .map((p) => p.parcelId)
        .sort()
        .join()
  )
    throw orderError(
      "Canonical expected parcel identities are incomplete; no legacy repair is performed",
      409,
    );
  const blocked = await tx.$queryRaw<
    { blocked: boolean }[]
  >`SELECT EXISTS(SELECT 1 FROM "WarehouseIncident" WHERE "tenantId"=${a.tenantId}::uuid AND "companyId"=${a.companyId}::uuid AND "orderId"=${orderId}::uuid AND "dispatchHold") OR EXISTS(SELECT 1 FROM "WarehouseReceiptSession" WHERE "tenantId"=${a.tenantId}::uuid AND "companyId"=${a.companyId}::uuid AND "orderId"=${orderId}::uuid AND NOT completed AND NOT linehaul) AS blocked`;
  if (blocked[0]?.blocked)
    throw orderError(
      "Initial shipment is held or intake is incomplete; review its cases before planning",
      409,
    );
}

import type { Prisma } from "@prisma/client";
import { orderError, type OrderActor } from "../orders-core/shared";
import { requireTripActor, tripWarehouseScope } from "./access";
import { loadTrip } from "./service";
import { uuid } from "../orders-core/receiving/policy";
export type TripReportContext = {
  tripId: string;
  stopId: string;
  parcelId: string;
};
/** A reporting-only projection. Never pass this projection into intake, dispatch or review. */
export async function tripReporter(
  tx: Prisma.TransactionClient,
  requested: OrderActor,
  orderId: string,
  c: TripReportContext,
) {
  const a = await requireTripActor(tx, requested, "warehouse.incident.report"),
    { trip, stops } = await loadTrip(tx, a, uuid.parse(c.tripId)),
    stop = stops.find((s) => s.id === uuid.parse(c.stopId));
  if (
    a.profile !== "linehaul-driver.v1" ||
    trip.driverMembershipId !== a.companyMembershipId ||
    !stop?.arrivedAt ||
    stop.departedAt ||
    stops.find((s) => !s.departedAt)?.id !== stop.id ||
    trip.status !== "in_progress"
  )
    throw orderError("Exact arrived current trip driver required", 403);
  tripWarehouseScope(a, [stop.warehouseId]);
  const held = await tx.$queryRaw<
    { id: string }[]
  >`SELECT m.id FROM "LinehaulManifestParcel" m JOIN "WarehouseParcelState" p ON p."currentManifestParcelId"=m.id AND p."parcelId"=m."parcelId" AND p."orderId"=m."orderId" WHERE m."tripId"=${trip.id}::uuid AND m."orderId"=${uuid.parse(orderId)}::uuid AND m."parcelId"=${uuid.parse(c.parcelId)}::uuid AND m."tenantId"=${a.tenantId}::uuid AND m."companyId"=${a.companyId}::uuid AND m."loadedOperationId" IS NOT NULL AND m."unloadedOperationId" IS NULL AND p."holderMembershipId"=${a.companyMembershipId}::uuid AND p."warehouseId" IS NULL`;
  if (held.length !== 1)
    throw orderError(
      "Only exact current driver-held manifest cargo may be reported",
      403,
    );
  return {
    ...a,
    permissionCodes: ["warehouse.incident.report"],
    scopes: [{ scopeType: "warehouse" as const, scopeRefId: stop.warehouseId }],
  };
}

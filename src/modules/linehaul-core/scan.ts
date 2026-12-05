import prisma from "../../config/prismaClient";
import { z } from "zod";
import { orderError, type OrderActor } from "../orders-core/shared";
import { uuid } from "../orders-core/receiving/policy";
import { requireTripActor, tripWarehouseScope } from "./access";
import { loadTrip, tripManifest } from "./service";
const query = z
  .object({
    stopId: uuid,
    kind: z.enum(["unload", "collect"]),
    barcode: z.string().trim().min(1).max(120),
  })
  .strict();
/** Authorized exact-manifest lookup, independent of loaded list pages. Never creates a scan or custody event. */
export async function resolveTripScan(
  requested: OrderActor,
  tripId: string,
  raw: unknown,
) {
  const q = query.parse(raw);
  return prisma.$transaction(async (tx) => {
    const a = await requireTripActor(tx, requested, "linehaul.trip.view"),
      { trip, stops } = await loadTrip(tx, a, tripId),
      stop = stops.find((s) => s.id === q.stopId);
    if (!stop) throw orderError("Stop unavailable in this trip", 404);
    tripWarehouseScope(a, [stop.warehouseId]);
    const items = (await tripManifest(tx, a, tripId)).filter(
        (e) =>
          (q.kind === "unload" ? e.unloadStopId : e.loadStopId) === stop.id,
      ),
      exact = items.find((e) => e.parcelCode === q.barcode),
      order = items.filter((e) => e.orderNumber === q.barcode);
    const only =
      order.length === 1 &&
      order[0].pieceTotal === 1 &&
      order[0].pieceNo === 1 &&
      order[0].parcelCode === q.barcode + "-1/1"
        ? order[0]
        : null;
    const entry = exact ?? only;
    if (!entry) {
      if (order.length)
        return {
          problem: "scan-each-parcel",
          message:
            "Scan each parcel’s barcode. An order reference cannot confirm a multi-parcel set.",
          expected: order.length,
        };
      return {
        problem: "unavailable",
        message: "No eligible parcel at this trip stop matches that barcode.",
      };
    }
    if (trip.status !== "in_progress" || !stop.arrivedAt || stop.departedAt)
      return {
        problem: "unavailable",
        message:
          "Record arrival at the current stop before preparing this handover.",
      };
    return {
      parcelId: entry.parcelId,
      parcelCode: entry.parcelCode,
      orderId: entry.orderId,
      orderNumber: entry.orderNumber,
      alreadyAccepted:
        q.kind === "unload"
          ? !!entry.unloadedOperationId
          : !!entry.loadedOperationId,
    };
  });
}

import { z } from "zod";
import { orderError } from "../orders-core/shared";

export const linehaulLimitsSchema = z
  .object({
    stops: z.number().int().min(2).max(20),
    orders: z.number().int().min(1).max(25),
    parcels: z.number().int().min(1).max(250),
  })
  .strict();
export type TripLimits = z.infer<typeof linehaulLimitsSchema>;
/** Tested engineering bounds, not advertised vehicle/commercial capacity. */
export function configuredTripLimits(
  env: NodeJS.ProcessEnv = process.env,
): TripLimits {
  const value = (key: string, fallback: number) =>
    env[key] === undefined ? fallback : Number(env[key]);
  return linehaulLimitsSchema.parse({
    stops: value("CARGOPILOT_LINEHAUL_MAX_STOPS", 20),
    orders: value("CARGOPILOT_LINEHAUL_MAX_ORDERS", 25),
    parcels: value("CARGOPILOT_LINEHAUL_MAX_PARCELS", 250),
  });
}
export type TripParcel = {
  id: string;
  parcelId: string;
  orderId: string;
  loadSequence: number;
  unloadSequence: number;
  unloadWarehouseId: string;
  holderMembershipId: string | null;
  warehouseId: string | null;
  pendingOfferId: string | null;
  dispatchHeld: boolean;
  unloadConfirmed?: boolean;
  loadConfirmed?: boolean;
};
export function validateRoute(
  stops: string[],
  entries: {
    parcelId: string;
    orderId: string;
    loadSequence: number;
    unloadSequence: number;
  }[],
  limits: TripLimits,
) {
  linehaulLimitsSchema.parse(limits);
  if (stops.length < 2 || stops.length > limits.stops)
    throw orderError(
      `Choose 2–${limits.stops} warehouse stops (current tested limit)`,
      400,
    );
  if (
    entries.length > limits.parcels ||
    new Set(entries.map((e) => e.orderId)).size > limits.orders
  )
    throw orderError(
      `Current tested trip limit: ${limits.orders} orders and ${limits.parcels} parcels`,
      400,
    );
  const seen = new Set<string>();
  for (const e of entries) {
    if (seen.has(e.parcelId))
      throw orderError("A parcel can appear only once on this truck trip", 409);
    seen.add(e.parcelId);
    if (
      !Number.isInteger(e.loadSequence) ||
      !Number.isInteger(e.unloadSequence) ||
      e.loadSequence < 1 ||
      e.unloadSequence > stops.length ||
      e.loadSequence >= e.unloadSequence
    )
      throw orderError("Each parcel must load before its unloading stop", 400);
  }
}
/** Gates inspect present responsibility, never every historical incident on a manifest. */
export function stopBlockers(
  parcels: TripParcel[],
  sequence: number,
  driverMembershipId: string,
  warehouseId: string,
  executionIssues: boolean,
) {
  const blockers: { parcelId?: string; reason: string }[] = [];
  if (executionIssues)
    blockers.push({
      reason:
        "An unresolved trip-execution issue requires authorized recovery; recovery is unavailable in this batch",
    });
  for (const p of parcels) {
    if (p.loadSequence > sequence) continue;
    if (p.unloadSequence <= sequence) {
      if (!p.unloadConfirmed)
        blockers.push({
          parcelId: p.parcelId,
          reason: "Required warehouse acceptance is outstanding",
        });
      // A correctly accepted unloading parcel is no longer truck cargo. Its independent damage hold persists.
      continue;
    }
    if (
      !p.loadConfirmed ||
      p.holderMembershipId !== driverMembershipId ||
      p.warehouseId ||
      p.pendingOfferId
    )
      blockers.push({
        parcelId: p.parcelId,
        reason:
          p.loadSequence === sequence
            ? "Required driver acceptance is outstanding"
            : "Continuing parcel responsibility does not match this driver",
      });
    else if (p.dispatchHeld)
      blockers.push({
        parcelId: p.parcelId,
        reason: "Cargo remaining with the driver has an active hold",
      });
  }
  return blockers;
}
export function completionBlockers(
  parcels: TripParcel[],
  lastSequence: number,
  driverMembershipId: string,
  arrived: boolean,
  executionIssues: boolean,
) {
  return [
    ...(!arrived ? [{ reason: "Final-stop arrival must be recorded" }] : []),
    ...stopBlockers(
      parcels,
      lastSequence,
      driverMembershipId,
      "",
      executionIssues,
    ),
  ];
}
export function validateDepartureTime(instant: string, timezone: string) {
  if (
    !/Z$|[+-]\d\d:\d\d$/.test(instant) ||
    !Number.isFinite(Date.parse(instant))
  )
    throw orderError("Choose an explicit departure instant and timezone", 400);
  try {
    new Intl.DateTimeFormat("en", { timeZone: timezone }).format(
      new Date(instant),
    );
  } catch {
    throw orderError("A valid named departure timezone is required", 400);
  }
  if (!timezone.includes("/") && timezone !== "UTC")
    throw orderError("Choose a named departure timezone", 400);
}

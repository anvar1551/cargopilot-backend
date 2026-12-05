import { collectChange } from '../freshness-core/capture';
import {assertNoLegacyPackedMutation} from "../warehouse-handling/guard";
import {assertHandlingExecution} from "../warehouse-handling/execution-authority";
import { randomUUID } from "crypto";
import { Prisma } from "@prisma/client";
import { z } from "zod";
import prisma from "../../config/prismaClient";
import { orderError, type OrderActor } from "../orders-core/shared";
import { canonicalHash, uuid, exactIds } from "../orders-core/receiving/policy";
import {
  requireCustodyActor,
  loadCustodySource,
} from "../orders-core/domain/custody-access";
import { requireTripActor, tripWarehouseScope, type TripActor } from "./access";
import {
  loadTrip,
  tripManifest,
  tripStops,
  tripEvent,
  unresolvedTripIssue,
} from "./service";
type Tx = Prisma.TransactionClient;
const body = z
  .object({
    operationId: uuid,
    expectedVersion: z.number().int().min(0),
    expectedTripVersion: z.number().int().min(0),
    parcelIds: exactIds,
    offerId: uuid.optional(),
  })
  .strict();
async function lockOrder(tx: Tx, a: TripActor, orderId: string) {
  const rows = await tx.$queryRaw<
    { id: string }[]
  >`SELECT id FROM "Order" WHERE id=${orderId}::uuid AND "tenantId"=${a.tenantId}::uuid AND "ownerOrgId"=${a.companyId}::uuid AND ("assignedOrgId" IS NULL OR "assignedOrgId"=${a.companyId}::uuid) FOR UPDATE`;
  if (!rows.length) throw orderError("Owned current order required", 403);
}
async function outboundSession(tx: Tx, a: TripActor, orderId: string) {
  const rows = await tx.$queryRaw<
    { id: string; version: number; completed: boolean; linehaul: boolean }[]
  >`SELECT id,version,completed,linehaul FROM "WarehouseReceiptSession" WHERE "orderId"=${orderId}::uuid AND "tenantId"=${a.tenantId}::uuid AND "companyId"=${a.companyId}::uuid ORDER BY completed,"createdAt" DESC,id DESC LIMIT 1`;
  if (rows[0] && !rows[0].completed) {
    if (!rows[0].linehaul)
      throw orderError(
        "Finish the current incoming receipt and its holds before loading",
        409,
      );
    return rows[0];
  }
  const source = await loadCustodySource(tx, a, orderId),
    parcels = await tx.parcel.findMany({
      where: { orderId },
      select: { id: true },
      take: 101,
    });
  if (
    source.latest?.phase !== "warehouse" ||
    source.order.status !== "at_warehouse" ||
    !source.order.currentWarehouseId ||
    source.order.currentWarehouseId !== source.latest.warehouseId ||
    !parcels.length ||
    parcels.length > 100
  )
    throw orderError(
      "Proven canonical warehouse custody is required; legacy custody is not repaired",
      409,
    );
  const links = await tx.orderCustodyParcel.findMany({
    where: { actionId: source.latest.id, orderId },
    select: { parcelId: true },
  });
  if (
    links
      .map((p) => p.parcelId)
      .sort()
      .join() !==
    parcels
      .map((p) => p.id)
      .sort()
      .join()
  )
    throw orderError(
      "Canonical warehouse parcel membership is incomplete",
      409,
    );
  const id = randomUUID();
  await tx.$executeRaw`INSERT INTO "WarehouseReceiptSession"(id,"tenantId","companyId","orderId","sourceEventId",linehaul) VALUES(${id}::uuid,${a.tenantId}::uuid,${a.companyId}::uuid,${orderId}::uuid,${source.latest.id}::uuid,true)`;
  for (const p of parcels)
    await tx.$executeRaw`INSERT INTO "WarehouseParcelState"("sessionId","parcelId","orderId","warehouseId") VALUES(${id}::uuid,${p.id}::uuid,${orderId}::uuid,${source.order.currentWarehouseId}::uuid)`;
  return { id, version: 0, linehaul: true, completed: false };
}
export async function mutateTripCargo(requested: OrderActor, tripId: string, stopId: string, orderId: string, kind: "offer-load" | "accept-load" | "offer-unload" | "cancel", raw: unknown) {
 return prisma.$transaction(tx=>mutateTripCargoInTransaction(tx,requested,tripId,stopId,orderId,kind,raw),{maxWait:3000,timeout:15000});
}
export async function mutateTripCargoInTransaction(
  tx: Tx,
  requested: OrderActor,
  tripId: string,
  stopId: string,
  orderId: string,
  kind: "offer-load" | "accept-load" | "offer-unload" | "cancel",
  raw: unknown,
) {
  uuid.parse(tripId);
  uuid.parse(stopId);
  uuid.parse(orderId);
  const v = body.parse(raw),
    hash = canonicalHash({ tripId, stopId, orderId, kind, v });

      const a = await requireTripActor(
        tx,
        requested,
        kind === "offer-load" || kind === "cancel"
          ? "linehaul.trip.view"
          : "linehaul.trip.progress",
      );
      if (
        kind === "offer-load" ||
        (kind === "cancel" && a.profile === "linehaul-warehouse.v1")
      ) {
        if (a.profile !== "linehaul-warehouse.v1")
          throw orderError(
            "Scoped warehouse offering membership required",
            403,
          );
        await requireCustodyActor(requested, "shipment.custody.dispatch");
      } else if (a.profile !== "linehaul-driver.v1")
        throw orderError("Exact assigned driver required", 403);
      await tx.$queryRaw`SELECT pg_advisory_xact_lock(hashtextextended(${`warehouse-receiving:${a.tenantId}:${v.operationId}`},0))::text`;
      await lockOrder(tx, a, orderId);
      const { trip, stops } = await loadTrip(tx, a, tripId, true),
        stop = stops.find((s) => s.id === stopId),
        current = stops.find((s) => !s.departedAt);
      if (!stop) throw orderError("Exact stop required", 404);
      tripWarehouseScope(a, [stop.warehouseId]);
      const prior = await tx.$queryRaw<
        {
          actorMembershipId: string;
          intentHash: string;
          result: Prisma.JsonValue;
        }[]
      >`SELECT "actorMembershipId","intentHash",result FROM "WarehouseOperation" WHERE "operationId"=${v.operationId}::uuid AND "tenantId"=${a.tenantId}::uuid AND "companyId"=${a.companyId}::uuid AND "orderId"=${orderId}::uuid`;
      if (prior[0]) {
        if (
          prior[0].actorMembershipId !== a.companyMembershipId ||
          prior[0].intentHash !== hash
        )
          throw orderError("Original parcel operation conflict", 409);
        return prior[0].result;
      }
      if (!await assertHandlingExecution(tx,a,{operationId:v.operationId,orderId,kind,parcelIds:v.parcelIds,tripId,stopId}))
        await assertNoLegacyPackedMutation(tx,a,orderId,v.parcelIds);
      if (
        !["accepted", "in_progress"].includes(trip.status) ||
        !stop.arrivedAt ||
        current?.id !== stop.id ||
        trip.version !== v.expectedTripVersion
      )
        throw orderError(
          "Arrived current stop and current trip version required",
          409,
        );
      if (kind === "offer-load") {
        const { tripDriver } = await import("./service");
        await tripDriver(
          tx,
          a,
          trip.driverMembershipId!,
          stops.map((s) => s.warehouseId),
        );
      }
      const s = await outboundSession(tx, a, orderId);
      if (s.version !== v.expectedVersion)
        throw orderError(
          "Parcel custody changed; refresh the exact original work",
          409,
        );
      const entries = (await tripManifest(tx, a, tripId)).filter(
        (e) => e.orderId === orderId && v.parcelIds.includes(e.parcelId),
      );
      if (entries.length !== v.parcelIds.length)
        throw orderError("Exact manifest parcel membership required", 403);
      const states = await tx.$queryRaw<
        {
          parcelId: string;
          warehouseId: string | null;
          holderMembershipId: string | null;
          pendingOfferId: string | null;
          currentManifestParcelId: string | null;
        }[]
      >`SELECT "parcelId","warehouseId","holderMembershipId","pendingOfferId","currentManifestParcelId" FROM "WarehouseParcelState" WHERE "sessionId"=${s.id}::uuid AND "parcelId" IN (${Prisma.join(v.parcelIds.map((id) => Prisma.sql`${id}::uuid`))}) FOR UPDATE`;
      if (states.length !== entries.length)
        throw orderError("Authoritative parcel custody unavailable", 409);
      const incoming = kind === "offer-unload";
      let offerId: string | null = null;
      if (kind === "cancel") {
        if (!v.offerId || states.some((p) => p.pendingOfferId !== v.offerId))
          throw orderError("Exact pending offer required", 409);
        const offer = await tx.$queryRaw<
          { offeringMembershipId: string; kind: string }[]
        >`SELECT "offeringMembershipId",kind FROM "WarehouseReceiptOffer" WHERE id=${v.offerId}::uuid AND "sessionId"=${s.id}::uuid AND "linehaulTripId"=${tripId}::uuid AND "linehaulStopId"=${stopId}::uuid`;
        if (offer[0]?.offeringMembershipId !== a.companyMembershipId)
          throw orderError("Only the offering holder can cancel", 403);
        if (
          states.some((p) =>
            offer[0].kind === "driver"
              ? p.holderMembershipId !== null ||
                p.warehouseId !== stop.warehouseId
              : p.holderMembershipId !== a.companyMembershipId,
          )
        )
          throw orderError(
            "Offering holder no longer holds these parcels",
            409,
          );
        for (const p of states)
          await tx.$executeRaw`UPDATE "WarehouseParcelState" SET "pendingOfferId"=NULL WHERE "sessionId"=${s.id}::uuid AND "parcelId"=${p.parcelId}::uuid`;
      } else if (kind === "accept-load") {
        if (
          !v.offerId ||
          entries.some(
            (e) =>
              e.loadStopId !== stopId || e.loadedOperationId || e.dispatchHeld,
          ) ||
          states.some(
            (p) =>
              p.pendingOfferId !== v.offerId ||
              p.warehouseId !== stop.warehouseId ||
              p.holderMembershipId,
          )
        )
          throw orderError("Eligible exact warehouse offer required", 409);
        const offer = await tx.$queryRaw<
          { id: string }[]
        >`SELECT id FROM "WarehouseReceiptOffer" WHERE id=${v.offerId}::uuid AND "sessionId"=${s.id}::uuid AND kind='driver' AND "driverMembershipId"=${a.companyMembershipId}::uuid AND "linehaulTripId"=${tripId}::uuid AND "linehaulStopId"=${stopId}::uuid`;
        if (!offer.length)
          throw orderError("Offer is not addressed to this exact driver", 403);
        if (await unresolvedTripIssue(tx, a, tripId))
          throw orderError(
            "Resolve the trip-execution issue through authorized recovery before loading",
            409,
          );
        for (const e of entries) {
          await tx.$executeRaw`UPDATE "WarehouseParcelState" SET "holderMembershipId"=${a.companyMembershipId}::uuid,"warehouseId"=NULL,"pendingOfferId"=NULL,"currentLegId"=${e.orderLegId}::uuid,"currentManifestParcelId"=${e.id}::uuid WHERE "sessionId"=${s.id}::uuid AND "parcelId"=${e.parcelId}::uuid`;
          await tx.$executeRaw`UPDATE "LinehaulManifestParcel" SET "loadedOperationId"=${v.operationId}::uuid WHERE id=${e.id}::uuid`;
        }
      } else {
        if (states.some((p) => p.pendingOfferId))
          throw orderError(
            "Cancel or reconcile the original pending offer first",
            409,
          );
        if (incoming) {
          if (
            entries.some(
              (e) =>
                e.unloadStopId !== stopId ||
                !e.loadedOperationId ||
                e.unloadedOperationId,
            ) ||
            states.some(
              (p) =>
                p.holderMembershipId !== a.companyMembershipId ||
                p.warehouseId ||
                !entries.some((e) => e.id === p.currentManifestParcelId),
            )
          )
            throw orderError(
              "Only this driver’s exact unloading parcels may be offered here",
              403,
            );
        } else if (
          entries.some(
            (e) =>
              e.loadStopId !== stopId || e.loadedOperationId || e.dispatchHeld,
          ) ||
          states.some(
            (p) => p.warehouseId !== stop.warehouseId || p.holderMembershipId,
          )
        )
          throw orderError(
            "Eligible confirmed warehouse custody required",
            409,
          );
        if (!incoming && (await unresolvedTripIssue(tx, a, tripId)))
          throw orderError("Trip execution issue blocks loading", 409);
        // One existing canonical offer per order/leg; caller explicitly selects that leg's exact parcel set.
        if (new Set(entries.map((e) => e.orderLegId)).size !== 1)
          throw orderError("Offer one shipment leg group at a time", 400);
        offerId = randomUUID();
        await tx.$executeRaw`INSERT INTO "WarehouseReceiptOffer"(id,"sessionId","tenantId","companyId","orderId","offeringMembershipId","warehouseId",kind,"driverMembershipId","linehaulTripId","linehaulStopId","linehaulLegId") VALUES(${offerId}::uuid,${s.id}::uuid,${a.tenantId}::uuid,${a.companyId}::uuid,${orderId}::uuid,${a.companyMembershipId}::uuid,${stop.warehouseId}::uuid,${incoming ? "warehouse" : "driver"},${incoming ? null : trip.driverMembershipId}::uuid,${tripId}::uuid,${stopId}::uuid,${entries[0].orderLegId}::uuid)`;
        for (const e of entries) {
          await tx.$executeRaw`INSERT INTO "WarehouseReceiptOfferParcel"("offerId","sessionId","parcelId","manifestParcelId") VALUES(${offerId}::uuid,${s.id}::uuid,${e.parcelId}::uuid,${e.id}::uuid)`;
          await tx.$executeRaw`UPDATE "WarehouseParcelState" SET "pendingOfferId"=${offerId}::uuid WHERE "sessionId"=${s.id}::uuid AND "parcelId"=${e.parcelId}::uuid`;
        }
      }
      for (const p of states)
        await tx.$executeRaw`INSERT INTO "WarehouseParcelEvent"(id,"sessionId","parcelId","operationId",kind,"beforeState","afterState") VALUES(${randomUUID()}::uuid,${s.id}::uuid,${p.parcelId}::uuid,${v.operationId}::uuid,${kind},${JSON.stringify(p)}::jsonb,${JSON.stringify({ tripId, stopId, offerId, kind })}::jsonb)`;
      await tx.$executeRaw`UPDATE "WarehouseReceiptSession" SET version=version+1 WHERE id=${s.id}::uuid`;
      const result = {
        operationId: v.operationId,
        orderId,
        tripId,
        stopId,
        kind,
        offerId,
        version: s.version + 1,
      };
      await tx.$executeRaw`INSERT INTO "WarehouseOperation"("operationId","tenantId","companyId","orderId","actorMembershipId","intentHash",intent,kind,result) VALUES(${v.operationId}::uuid,${a.tenantId}::uuid,${a.companyId}::uuid,${orderId}::uuid,${a.companyMembershipId}::uuid,${hash},${JSON.stringify({ tripId, stopId, kind, v })}::jsonb,${kind},${JSON.stringify(result)}::jsonb)`;
      collectChange(tx, { kind: 'warehouse', operationId: v.operationId });
      await tripEvent(tx, a, tripId, v.operationId, kind, {
        stopId,
        orderId,
        parcelIds: v.parcelIds,
        offerId,
      });
      return result;

}
/** Called inside canonical receiving, after its order lock and before any receipt writes. */
export async function validateTripReceipt(
  tx: Tx,
  a: OrderActor,
  sessionId: string,
  warehouseId: string,
  parcelIds: string[],
  reason?: string,
) {
  const rows = await tx.$queryRaw<
    {
      tripId: string;
      stopId: string;
      manifestId: string;
      legId: string;
      parcelId: string;
      holderMembershipId: string;
      driverMembershipId: string;
      status: string;
      arrivedAt: Date | null;
      departedAt: Date | null;
    }[]
  >`SELECT o."linehaulTripId" AS "tripId",o."linehaulStopId" AS "stopId",m.id AS "manifestId",m."orderLegId" AS "legId",p."parcelId",p."holderMembershipId",t."driverMembershipId",t.status,g."arrivedAt",g."departedAt" FROM "WarehouseParcelState" p JOIN "WarehouseReceiptOffer" o ON o.id=p."pendingOfferId" AND o."sessionId"=p."sessionId" JOIN "WarehouseReceiptOfferParcel" op ON op."offerId"=o.id AND op."parcelId"=p."parcelId" JOIN "LinehaulManifestParcel" m ON m.id=op."manifestParcelId" AND m."parcelId"=p."parcelId" AND m."orderId"=p."orderId" AND m."unloadStopId"=o."linehaulStopId" JOIN "LinehaulTrip" t ON t.id=o."linehaulTripId" AND t."tenantId"=o."tenantId" AND t."companyId"=o."companyId" LEFT JOIN "LinehaulStopProgress" g ON g."stopId"=o."linehaulStopId" WHERE p."sessionId"=${sessionId}::uuid AND p."parcelId" IN (${Prisma.join(parcelIds.map((id) => Prisma.sql`${id}::uuid`))}) AND o.kind='warehouse' AND o."warehouseId"=${warehouseId}::uuid AND o."tenantId"=${a.tenantId}::uuid AND o."companyId"=${a.companyId}::uuid AND m."loadedOperationId" IS NOT NULL AND m."unloadedOperationId" IS NULL`;
  if (rows.length !== parcelIds.length)
    throw orderError("Exact active trip unloading offers required", 409);
  for (const tripId of [...new Set(rows.map((r) => r.tripId))].sort())
    await tx.$queryRaw`SELECT id FROM "LinehaulTrip" WHERE id=${tripId}::uuid FOR UPDATE`;
  for (const r of rows) {
    if (
      !["accepted", "in_progress"].includes(r.status) ||
      !r.arrivedAt ||
      r.departedAt ||
      r.holderMembershipId !== r.driverMembershipId
    )
      throw orderError("Arrived exact trip driver handover required", 409);
    const member = await tx.companyMembership.findFirst({
      where: {
        id: r.holderMembershipId,
        tenantId: a.tenantId!,
        companyId: a.companyId!,
      },
      select: {
        status: true,
        driverEligibility: { select: { enabled: true, driverType: true } },
      },
    });
    if (!member || member.driverEligibility?.driverType !== "linehaul")
      throw orderError("Recorded linehaul holder identity unavailable", 409);
    if (
      (member.status !== "active" || !member.driverEligibility.enabled) &&
      !reason
    )
      throw orderError(
        "Recorded outgoing driver is unavailable; an explicit receipt reason is required",
        400,
      );
  }
  return rows;
}
export async function confirmTripReceipt(
  tx: Tx,
  operationId: string,
  rows: Awaited<ReturnType<typeof validateTripReceipt>>,
) {
  for (const r of rows)
    await tx.$executeRaw`UPDATE "LinehaulManifestParcel" SET "unloadedOperationId"=${operationId}::uuid WHERE id=${r.manifestId}::uuid AND "unloadedOperationId" IS NULL`;
  for (const legId of [...new Set(rows.map((r) => r.legId))]) {
    const pending = await tx.$queryRaw<
      { pending: boolean }[]
    >`SELECT EXISTS(SELECT 1 FROM "LinehaulManifestParcel" WHERE "orderLegId"=${legId}::uuid AND "publishedAt" IS NOT NULL AND "allocationClosedAt" IS NULL AND "unloadedOperationId" IS NULL) AS pending`;
    if (!pending[0]?.pending)
      await tx.orderLeg.updateMany({
        where: {
          id: legId,
          planningSource: "internal_trip",
          carrierProviderId: null,
          carrierBookingStatus: "not_requested",
        },
        data: { status: "completed", actualArrivalAt: new Date() },
      });
  }
}

import {tripCustodyBasis} from './custody-basis';
import { collectChange } from '../freshness-core/capture';
import {driverCargoProjection} from './driver-cargo';
import {driverHandoverHistory} from './handover-history';
import {transitionTripMovements} from '../warehouse-handling/onward-planning';
import {requireOnward,onwardInstalled} from '../warehouse-handling/onward-context';
import {lockConnectionCatalog} from "../warehouse-connections/configuration";
import {preparePackedPlanning,storePackedPlanning,validatePackedPublication} from "../warehouse-handling/planner";
import {routeSelectionSchema} from "../warehouse-connections/preview";
import {prepareDraftRoutes,storeDraftRoutes,validatePublishedRoutes,lockRoutePublication,readRouteSelections,routeSelectionInstalled} from "../warehouse-connections/planner";
import { requireInitialWarehouseProvenance } from "./origin";
import { randomUUID } from "crypto";
import { Prisma } from "@prisma/client";
import { z } from "zod";
import prisma from "../../config/prismaClient";
import { orderError, type OrderActor } from "../orders-core/shared";
import { canonicalHash, uuid } from "../orders-core/receiving/policy";
import { requireAcceptedDriver } from "../identity-access/application/driver-eligibility";
import { requireTripActor, tripWarehouseScope, type TripActor } from "./access";
import {
  configuredTripLimits,
  validateRoute,
  validateDepartureTime,
  stopBlockers,
  completionBlockers,
  type TripLimits,
  type TripParcel,
} from "./policy";
type Tx = Prisma.TransactionClient;
export type Trip = {
  id: string;
  tenantId: string;
  companyId: string;
  reference: string;
  status: string;
  version: number;
  routeMode: string;
  driverMembershipId: string | null;
  vehicleId: string | null;
  plannedDepartureAt: Date | null;
  departureTimezone: string;
  limits: TripLimits;
};
export type Stop = {
  id: string;
  sequence: number;
  warehouseId: string;
  name: string;
  location: string;
  arrivedAt: Date | null;
  departedAt: Date | null;
};
const entry = z
  .object({
    orderId: uuid,
    parcelId: uuid,
    loadSequence: z.number().int(),
    unloadSequence: z.number().int(),
    legId: uuid.nullable().default(null),
    predecessorEdgeId: uuid.nullable().default(null),
  })
  .strict();
const draft = z
  .object({
    operationId: uuid,
    expectedVersion: z.number().int().min(0),
    routeMode: z.enum(["direct", "multiple"]),
    warehouseIds: z.array(uuid).min(2).max(20),
    driverMembershipId: uuid.nullable(),
    vehicleId: uuid.nullable(),
    plannedDepartureAt: z.string().datetime({ offset: true }).nullable(),
    departureTimezone: z.string().min(1).max(80),
    entries: z.array(entry).max(250),
  })
  .strict();
const routedDraft=draft.extend({contract:z.literal("linehaul-route-draft.v1"),routeSelections:z.array(routeSelectionSchema).max(25)});
const onwardDraft=draft.extend({contract:z.literal('linehaul-onward-draft.v1'),routeSelections:z.array(routeSelectionSchema).max(25),movementSelections:z.array(z.object({movementId:uuid,expectedVersion:z.number().int().min(0)}).strict()).max(250).refine(v=>new Set(v.map(m=>m.movementId)).size===v.length)});
const mutation = z
  .object({
    operationId: uuid,
    expectedVersion: z.number().int().min(0),
    stopId: uuid.optional(),
    note: z.string().trim().min(10).max(1000).optional(),
  })
  .strict();
const transaction = { maxWait: 3000, timeout: 15000 };
export async function loadTrip(tx: Tx, a: TripActor, id: string, lock = false) {
  const rows = lock
    ? await tx.$queryRaw<
        Trip[]
      >`SELECT id,"tenantId","companyId",reference,status,version,"routeMode","driverMembershipId","vehicleId","plannedDepartureAt","departureTimezone",limits FROM "LinehaulTrip" WHERE id=${uuid.parse(id)}::uuid AND "tenantId"=${a.tenantId}::uuid AND "companyId"=${a.companyId}::uuid FOR UPDATE`
    : await tx.$queryRaw<
        Trip[]
      >`SELECT id,"tenantId","companyId",reference,status,version,"routeMode","driverMembershipId","vehicleId","plannedDepartureAt","departureTimezone",limits FROM "LinehaulTrip" WHERE id=${uuid.parse(id)}::uuid AND "tenantId"=${a.tenantId}::uuid AND "companyId"=${a.companyId}::uuid`;
  const trip = rows[0];
  if (!trip) throw orderError("Trip not found in this selected context", 404);
  const stops = await tripStops(tx, a, id);
  if (a.profile === "linehaul-driver.v1") {
    if (
      trip.driverMembershipId !== a.companyMembershipId ||
      trip.status === "draft"
    )
      throw orderError("Exact assigned driver trip required", 403);
    tripWarehouseScope(
      a,
      stops.map((s) => s.warehouseId),
    );
  } else if (a.profile === "linehaul-warehouse.v1") {
    if (
      !stops.some((s) => a.warehouseIds.includes(s.warehouseId)) ||
      trip.status === "draft"
    )
      throw orderError("Exact assigned warehouse stop required", 403);
  } else
    tripWarehouseScope(
      a,
      stops.map((s) => s.warehouseId),
    );
  return { trip, stops };
}
export async function tripStops(tx: Tx, a: TripActor, id: string) {
  return tx.$queryRaw<
    Stop[]
  >`SELECT s.id,s.sequence,s."warehouseId",w.name,w.location,p."arrivedAt",p."departedAt" FROM "LinehaulTripStop" s JOIN "Warehouse" w ON w.id=s."warehouseId" AND w."tenantId"=s."tenantId" LEFT JOIN "LinehaulStopProgress" p ON p."stopId"=s.id AND p."tripId"=s."tripId" WHERE s."tripId"=${id}::uuid AND s."tenantId"=${a.tenantId}::uuid AND s."companyId"=${a.companyId}::uuid AND s."removedAt" IS NULL ORDER BY s.sequence`;
}
export async function tripManifest(tx: Tx, a: TripActor, id: string) {
  return tx.$queryRaw<
    (TripParcel & {
      orderNumber: string;
      parcelCode: string;
      pieceNo: number;
      pieceTotal: number;
      loadStopId: string;
      unloadStopId: string;
      journeyEdgeId: string | null;
      predecessorEdgeId: string | null;
      orderLegId: string | null;
      loadedOperationId: string | null;
      unloadedOperationId: string | null;
      sessionVersion: number;
    })[]
  >`
 SELECT m.id,m."orderId",m."parcelId",m."loadStopId",m."unloadStopId",m."journeyEdgeId",m."predecessorEdgeId",m."orderLegId",m."loadedOperationId",m."unloadedOperationId",o."orderNumber",p."parcelCode",p."pieceNo",p."pieceTotal",l.sequence AS "loadSequence",u.sequence AS "unloadSequence",u."warehouseId" AS "unloadWarehouseId",
 CASE WHEN s.linehaul AND NOT s.completed THEN s.version ELSE 0 END AS "sessionVersion",
 CASE WHEN ps."parcelId" IS NOT NULL THEN ps."holderMembershipId" ELSE NULL END AS "holderMembershipId",
 CASE WHEN ps."parcelId" IS NOT NULL THEN ps."warehouseId" WHEN o.status='at_warehouse' THEN o."currentWarehouseId" ELSE NULL END AS "warehouseId",CASE WHEN po."linehaulTripId"=m."tripId" THEN ps."pendingOfferId" ELSE NULL END AS "pendingOfferId",
 EXISTS(SELECT 1 FROM "WarehouseIncident" i WHERE i."tenantId"=m."tenantId" AND i."companyId"=m."companyId" AND i."orderId"=m."orderId" AND i."parcelId"=m."parcelId" AND i."dispatchHold") AS "dispatchHeld"
 FROM "LinehaulManifestParcel" m JOIN "Order" o ON o.id=m."orderId" AND o."tenantId"=m."tenantId" AND o."ownerOrgId"=m."companyId" JOIN "Parcel" p ON p.id=m."parcelId" AND p."orderId"=o.id
 JOIN "LinehaulTripStop" l ON l.id=m."loadStopId" AND l."tripId"=m."tripId" JOIN "LinehaulTripStop" u ON u.id=m."unloadStopId" AND u."tripId"=m."tripId"
 LEFT JOIN LATERAL(SELECT s.id,s.linehaul,s.completed,s.version FROM "WarehouseReceiptSession" s WHERE s."orderId"=o.id AND s."tenantId"=m."tenantId" AND s."companyId"=m."companyId" ORDER BY s."createdAt" DESC,s.id DESC LIMIT 1) s ON true
 LEFT JOIN "WarehouseParcelState" ps ON ps."sessionId"=s.id AND ps."parcelId"=m."parcelId"
 LEFT JOIN "WarehouseReceiptOffer" po ON po.id=ps."pendingOfferId" AND po."sessionId"=ps."sessionId"
 WHERE m."tripId"=${id}::uuid AND m."tenantId"=${a.tenantId}::uuid AND m."companyId"=${a.companyId}::uuid AND m."removedAt" IS NULL ORDER BY o."orderNumber",p."pieceNo"`;
}
export async function unresolvedTripIssue(tx: Tx, a: TripActor, id: string) {
  const r = await tx.$queryRaw<
    { blocked: boolean }[]
  >`SELECT EXISTS(SELECT 1 FROM "LinehaulTripEvent" WHERE "tripId"=${id}::uuid AND "tenantId"=${a.tenantId}::uuid AND "companyId"=${a.companyId}::uuid AND kind='execution-issue') AS blocked`;
  return r[0]?.blocked === true;
}
export async function tripDriver(
  tx: Tx,
  a: TripActor,
  memberId: string,
  warehouses: string[],
) {
  if (
    !(await tx.companyMembership.findFirst({
      where: { id: memberId, tenantId: a.tenantId!, companyId: a.companyId! },
      select: { id: true },
    }))
  )
    throw orderError("Selected company driver required", 403);
  const d = await requireAcceptedDriver(
    tx,
    { tenantId: a.tenantId!, companyId: a.companyId! },
    memberId,
    "linehaul",
    "shipment.custody.transport-accept",
  );
  const cap = await requireTripActor(
    tx,
    {
      id: d.userId,
      tenantId: a.tenantId,
      companyId: a.companyId,
      tenantMembershipId: d.tenantMembershipId,
      companyMembershipId: d.id,
      membershipId: d.id,
    },
    "linehaul.trip.progress",
  );
  tripWarehouseScope(cap, warehouses);
  return d;
}
async function receipt(
  tx: Tx,
  a: TripActor,
  operationId: string,
  kind: string,
  hash: string,
) {
  const rows = await tx.$queryRaw<
    {
      actorMembershipId: string;
      kind: string;
      intentHash: string;
      result: Prisma.JsonValue;
    }[]
  >`SELECT "actorMembershipId",kind,"intentHash",result FROM "LinehaulTripOperation" WHERE id=${operationId}::uuid AND "tenantId"=${a.tenantId}::uuid AND "companyId"=${a.companyId}::uuid`;
  if (
    rows[0] &&
    (rows[0].actorMembershipId !== a.companyMembershipId ||
      rows[0].kind !== kind ||
      rows[0].intentHash !== hash)
  )
    throw orderError(
      "Original operation identity has different content or context",
      409,
    );
  return rows[0]?.result;
}
export async function tripEvent(
  tx: Tx,
  a: TripActor,
  tripId: string,
  operationId: string,
  kind: string,
  content: object,
) {
  await tx.$executeRaw`INSERT INTO "LinehaulTripEvent"(id,"tenantId","companyId","tripId","operationId","actorMembershipId",kind,content) VALUES(${randomUUID()}::uuid,${a.tenantId}::uuid,${a.companyId}::uuid,${tripId}::uuid,${operationId}::uuid,${a.companyMembershipId}::uuid,${kind},${JSON.stringify(content)}::jsonb)`;
}
async function saveReceipt(
  tx: Tx,
  a: TripActor,
  tripId: string | null,
  operationId: string,
  kind: string,
  hash: string,
  result: object,
) {
  await tx.$executeRaw`INSERT INTO "LinehaulTripOperation"(id,"tenantId","companyId","tripId","actorMembershipId",kind,"intentHash",result) VALUES(${operationId}::uuid,${a.tenantId}::uuid,${a.companyId}::uuid,${tripId}::uuid,${a.companyMembershipId}::uuid,${kind},${hash},${JSON.stringify(result)}::jsonb)`;
  collectChange(tx, { kind: 'trip', operationId });
}
async function operationLock(tx: Tx, a: TripActor, id: string) {
  await tx.$queryRaw`SELECT pg_advisory_xact_lock(hashtextextended(${`linehaul-operation:${a.tenantId}:${id}`},0))::text`;
}
export async function saveTripDraft(requested: OrderActor, tripId: string, raw: unknown, create = false) {
  return prisma.$transaction(tx => saveTripDraftInTransaction(tx, requested, tripId, raw, create), transaction);
}
export async function saveTripDraftInTransaction(
  tx: Tx,
  requested: OrderActor,
  tripId: string,
  raw: unknown,
  create = false,
) {
  uuid.parse(tripId);
  const v = (raw!==null&&typeof raw==='object'&&'contract' in raw ? raw.contract==='linehaul-onward-draft.v1'?onwardDraft:routedDraft : draft).parse(raw),
    hash = canonicalHash({ tripId, create, v }),
    kind = create ? "create" : "draft";

    const a = await requireTripActor(tx, requested, "linehaul.trip.plan");
    if (a.profile !== "linehaul-planner.v1")
      throw orderError("Planner access required", 403);
    await operationLock(tx, a, v.operationId);
    tripWarehouseScope(a, v.warehouseIds);
    const retry = await receipt(tx, a, v.operationId, kind, hash);
    if (retry) return retry;
    if('movementSelections' in v)await requireOnward(tx);
    if(await routeSelectionInstalled(tx)) await lockConnectionCatalog(tx,{tenantId:a.tenantId!,companyId:a.companyId!});
    const previousEntries=create?[]:await tripManifest(tx,a,tripId);
    for(const orderId of [...new Set([...v.entries,...previousEntries].map(e=>e.orderId))].sort())
      await tx.$queryRaw`SELECT id FROM "Order" WHERE id=${orderId}::uuid AND "tenantId"=${a.tenantId}::uuid AND "ownerOrgId"=${a.companyId}::uuid FOR UPDATE`;
    const limits = create
      ? configuredTripLimits()
      : (await loadTrip(tx, a, tripId, true)).trip.limits;
    validateRoute(v.warehouseIds, v.entries, limits);
    if (v.routeMode === "direct" && v.warehouseIds.length !== 2)
      throw orderError("A direct trip has exactly two stops", 400);
    if (v.plannedDepartureAt)
      validateDepartureTime(v.plannedDepartureAt, v.departureTimezone);
    if (
      (await tx.warehouse.count({
        where: {
          tenantId: a.tenantId!,
          id: { in: [...new Set(v.warehouseIds)] },
        },
      })) !== new Set(v.warehouseIds).size
    )
      throw orderError("Owned planned warehouses required", 403);
    if (v.driverMembershipId)
      await tripDriver(tx, a, v.driverMembershipId, v.warehouseIds);
    if (
      v.vehicleId &&
      !(await tx.$queryRaw<
        { id: string }[]
      >`SELECT id FROM "LinehaulVehicle" WHERE id=${v.vehicleId}::uuid AND "tenantId"=${a.tenantId}::uuid AND "companyId"=${a.companyId}::uuid AND active FOR SHARE`.then(
        (r) => r.length,
      ))
    )
      throw orderError("Eligible active company vehicle required", 403);
    const routes=await prepareDraftRoutes(tx,a,tripId,v.expectedVersion,v.warehouseIds,v.entries,"routeSelections" in v?routeSelectionSchema.array().max(25).parse(v.routeSelections):null);
    const packed=await preparePackedPlanning(tx,a,v.entries,v.warehouseIds,routes.flatMap(r=>r.input.parcelIds),'movementSelections' in v?{tripId,selections:onwardDraft.shape.movementSelections.parse(v.movementSelections),routes:routes.map(r=>r.input)}:undefined);
    let reference: string;
    if (create) {
      if (v.expectedVersion !== 0)
        throw orderError("New draft version must be zero", 409);
      const n = await tx.$queryRaw<
        { nextValue: number }[]
      >`INSERT INTO "LinehaulNumberCounter"(id,"tenantId","companyId","nextValue") VALUES(${randomUUID()}::uuid,${a.tenantId}::uuid,${a.companyId}::uuid,2) ON CONFLICT("tenantId","companyId") DO UPDATE SET "nextValue"="LinehaulNumberCounter"."nextValue"+1 RETURNING "nextValue"`;
      reference = "LH-" + String(n[0].nextValue - 1).padStart(6, "0");
      await tx.$executeRaw`INSERT INTO "LinehaulTrip"(id,"tenantId","companyId",reference,"routeMode","driverMembershipId","vehicleId","plannedDepartureAt","departureTimezone",limits) VALUES(${tripId}::uuid,${a.tenantId}::uuid,${a.companyId}::uuid,${reference},${v.routeMode},${v.driverMembershipId}::uuid,${v.vehicleId}::uuid,${v.plannedDepartureAt ? new Date(v.plannedDepartureAt) : null},${v.departureTimezone},${JSON.stringify(limits)}::jsonb)`;
    } else {
      const { trip } = await loadTrip(tx, a, tripId, true);
      reference = trip.reference;
      if (trip.status !== "draft" || trip.version !== v.expectedVersion)
        throw orderError(
          "Draft changed or was published; refresh the original plan",
          409,
        );
      await tx.$executeRaw`UPDATE "LinehaulManifestParcel" SET "removedAt"=clock_timestamp() WHERE "tripId"=${tripId}::uuid AND "removedAt" IS NULL`;
      await tx.$executeRaw`UPDATE "LinehaulTripStop" SET "removedAt"=clock_timestamp() WHERE "tripId"=${tripId}::uuid AND "removedAt" IS NULL`;
      await tx.$executeRaw`UPDATE "LinehaulTrip" SET version=version+1,"routeMode"=${v.routeMode},"driverMembershipId"=${v.driverMembershipId}::uuid,"vehicleId"=${v.vehicleId}::uuid,"plannedDepartureAt"=${v.plannedDepartureAt ? new Date(v.plannedDepartureAt) : null},"departureTimezone"=${v.departureTimezone} WHERE id=${tripId}::uuid`;
    }
    const stopIds = v.warehouseIds.map(() => randomUUID());
    for (const [i, warehouseId] of v.warehouseIds.entries())
      await tx.$executeRaw`INSERT INTO "LinehaulTripStop"(id,"tenantId","companyId","tripId",sequence,"warehouseId") VALUES(${stopIds[i]}::uuid,${a.tenantId}::uuid,${a.companyId}::uuid,${tripId}::uuid,${i + 1},${warehouseId}::uuid)`;
    for (const e of v.entries) {
      const p = await tx.parcel.findFirst({
        where: {
          id: e.parcelId,
          orderId: e.orderId,
          order: {
            tenantId: a.tenantId!,
            ownerOrgId: a.companyId!,
            OR: [{ assignedOrgId: null }, { assignedOrgId: a.companyId! }],
          },
        },
        select: { id: true },
      });
      if (!p)
        throw orderError("Parcel not available in this selected context", 404);
      await tx.$executeRaw`INSERT INTO "LinehaulManifestParcel"(id,"tenantId","companyId","tripId","orderId","parcelId","loadStopId","unloadStopId","predecessorEdgeId","orderLegId") VALUES(${randomUUID()}::uuid,${a.tenantId}::uuid,${a.companyId}::uuid,${tripId}::uuid,${e.orderId}::uuid,${e.parcelId}::uuid,${stopIds[e.loadSequence - 1]}::uuid,${stopIds[e.unloadSequence - 1]}::uuid,${e.predecessorEdgeId}::uuid,${e.legId}::uuid)`;
    }
    await storeDraftRoutes(tx,a,tripId,create?0:v.expectedVersion+1,v.operationId,routes);
    await storePackedPlanning(tx,a,tripId,create?0:v.expectedVersion+1,v.operationId,packed);
    const result = {
      operationId: v.operationId,
      tripId,
      reference,
      version: create ? 0 : v.expectedVersion + 1,
      status: "draft",
    };
    await tripEvent(tx, a, tripId, v.operationId, kind, {
      ...v,
      operationId: undefined,
    });
    await saveReceipt(tx, a, tripId, v.operationId, kind, hash, result);
    return result;

}

export async function publishTrip(
  requested: OrderActor,
  tripId: string,
  raw: unknown,
) {
  const v = mutation.parse(raw),
    hash = canonicalHash({ tripId, v });
  return prisma.$transaction(async (tx) => {
    const a = await requireTripActor(tx, requested, "linehaul.trip.publish");
    await operationLock(tx, a, v.operationId);
    const hint = await loadTrip(tx,a,tripId);
    const prior = await receipt(tx, a, v.operationId, "publish", hash);
    if (prior) return prior;
    await lockRoutePublication(tx,a,tripId,hint.trip.version);
    const hinted=await tripManifest(tx,a,tripId);
    for(const orderId of [...new Set(hinted.map(e=>e.orderId))].sort())
      await tx.$queryRaw`SELECT id FROM "Order" WHERE id=${orderId}::uuid AND "tenantId"=${a.tenantId}::uuid AND "ownerOrgId"=${a.companyId}::uuid FOR UPDATE`;
    const {trip,stops}=await loadTrip(tx,a,tripId,true);
    if (
      trip.status !== "draft" ||
      trip.version !== v.expectedVersion ||
      !trip.driverMembershipId ||
      !trip.vehicleId ||
      !trip.plannedDepartureAt
    )
      throw orderError(
        "Current complete draft, driver, vehicle and departure required",
        409,
      );
    await tripDriver(
      tx,
      a,
      trip.driverMembershipId,
      stops.map((s) => s.warehouseId),
    );
    validateDepartureTime(
      trip.plannedDepartureAt.toISOString(),
      trip.departureTimezone,
    );
    const vehicle = await tx.$queryRaw<
      { id: string }[]
    >`SELECT id FROM "LinehaulVehicle" WHERE id=${trip.vehicleId}::uuid AND "tenantId"=${a.tenantId}::uuid AND "companyId"=${a.companyId}::uuid AND active FOR SHARE`;
    if (!vehicle.length) throw orderError("Vehicle no longer eligible", 409);
    const entries = await tripManifest(tx, a, tripId);
    if (!entries.length)
      throw orderError("Add eligible parcels before publishing", 400);
    validateRoute(
      stops.map((s) => s.warehouseId),
      entries,
      trip.limits,
    );
    await validatePublishedRoutes(tx,a,tripId,trip.version);
    await validatePackedPublication(tx,a,tripId,trip.version,entries,stops.map(s=>s.warehouseId));
    const current = await tripManifest(tx, a, tripId),
      groups = new Map<string, string>();
    for (const e of current) {
      const from = stops.find((s) => s.id === e.loadStopId)!,
        to = stops.find((s) => s.id === e.unloadStopId)!;
      if (e.dispatchHeld)
        throw orderError(
          "A held parcel is excluded; remove it from this draft before publishing",
          409,
        );
      if (e.pendingOfferId)
        throw orderError("A parcel already has a pending handover", 409);
      let ordinal = 1;
      if (e.predecessorEdgeId) {
        const preceding = await tx.$queryRaw<
          { ordinal: number }[]
        >`SELECT j.ordinal FROM "OrderLegParcel" j JOIN "OrderLeg" l ON l.id=j."legId" AND l."orderId"=j."orderId" JOIN "LinehaulManifestParcel" m ON m."journeyEdgeId"=j.id JOIN "LinehaulTrip" t ON t.id=m."tripId" WHERE j.id=${e.predecessorEdgeId}::uuid AND j."tenantId"=${a.tenantId}::uuid AND j."companyId"=${a.companyId}::uuid AND j."orderId"=${e.orderId}::uuid AND j."parcelId"=${e.parcelId}::uuid AND l."toWarehouseId"=${from.warehouseId}::uuid AND m."publishedAt" IS NOT NULL AND t.status NOT IN ('draft','withdrawn')`;
        if (!preceding.length)
          throw orderError(
            "An explicit compatible preceding parcel journey is required",
            409,
          );
        ordinal = preceding[0].ordinal + 1;
      } else {
        if (e.holderMembershipId || e.warehouseId !== from.warehouseId)
          throw orderError(
            "First loading stop must match confirmed warehouse custody",
            409,
          );
        await requireInitialWarehouseProvenance(
          tx,
          a,
          e.orderId,
          from.warehouseId,
        );
      }
      const existingEdge = await tx.$queryRaw<
        {
          id: string;
          legId: string;
          fromWarehouseId: string;
          toWarehouseId: string;
          status: string;
          predecessorId: string | null;
          used: boolean;
        }[]
      >`SELECT j.id,j."legId",j."predecessorId",l."fromWarehouseId",l."toWarehouseId",l.status,EXISTS(SELECT 1 FROM "LinehaulManifestParcel" m WHERE m."journeyEdgeId"=j.id AND m."publishedAt" IS NOT NULL AND m."allocationClosedAt" IS NULL) AS used FROM "OrderLegParcel" j JOIN "OrderLeg" l ON l.id=j."legId" AND l."orderId"=j."orderId" WHERE j."tenantId"=${a.tenantId}::uuid AND j."companyId"=${a.companyId}::uuid AND j."parcelId"=${e.parcelId}::uuid AND j."orderId"=${e.orderId}::uuid AND j.ordinal=${ordinal}`;
      if (existingEdge[0]) {
        const old = existingEdge[0];
        if (
          old.used ||
          old.status !== "planned" ||
          old.fromWarehouseId !== from.warehouseId ||
          old.toWarehouseId !== to.warehouseId ||
          (old.predecessorId ?? null) !== e.predecessorEdgeId ||
          (e.orderLegId && e.orderLegId !== old.legId)
        )
          throw orderError(
            "Parcel journey is reserved, executed or has a different frozen route",
            409,
          );
        await tx.$executeRaw`UPDATE "LinehaulManifestParcel" SET "journeyEdgeId"=${old.id}::uuid,"orderLegId"=${old.legId}::uuid,"publishedAt"=clock_timestamp() WHERE id=${e.id}::uuid`;
        continue;
      }
      const key = e.orderId + ":" + e.loadStopId + ":" + e.unloadStopId;
      let legId = e.orderLegId ?? groups.get(key);
      if (legId) {
        const leg = await tx.orderLeg.findFirst({
          where: {
            id: legId,
            orderId: e.orderId,
            status: "planned",
            fromWarehouseId: from.warehouseId,
            toWarehouseId: to.warehouseId,
            carrierProviderId: null,
            carrierBookingStatus: "not_requested",
          },
          select: { id: true, planningSource: true },
        });
        if (
          !leg ||
          (await tx.orderCustodyAction.count({
            where: { orderId: e.orderId, legId },
          }))
        )
          throw orderError(
            "Unexecuted compatible internal planned leg required",
            409,
          );
        if (leg.planningSource !== "internal_trip")
          await tx.orderLeg.update({
            where: { id: legId },
            data: { planningSource: "internal_trip" },
          });
      } else {
        const last = await tx.orderLeg.aggregate({
          where: { orderId: e.orderId },
          _max: { sequence: true },
        });
        legId = (
          await tx.orderLeg.create({
            data: {
              orderId: e.orderId,
              sequence: (last._max.sequence ?? 0) + 1,
              mode: "road",
              status: "planned",
              fromWarehouseId: from.warehouseId,
              toWarehouseId: to.warehouseId,
              vehicleRef: trip.vehicleId,
              plannedDepartureAt: trip.plannedDepartureAt,
              planningSource: "internal_trip",
            },
            select: { id: true },
          })
        ).id;
      }
      groups.set(key, legId);
      const edgeId = randomUUID();
      await tx.$executeRaw`INSERT INTO "OrderLegParcel"(id,"tenantId","companyId","orderId","parcelId","legId",ordinal,"predecessorId") VALUES(${edgeId}::uuid,${a.tenantId}::uuid,${a.companyId}::uuid,${e.orderId}::uuid,${e.parcelId}::uuid,${legId}::uuid,${ordinal},${e.predecessorEdgeId}::uuid)`;
      await tx.$executeRaw`UPDATE "LinehaulManifestParcel" SET "journeyEdgeId"=${edgeId}::uuid,"orderLegId"=${legId}::uuid,"publishedAt"=clock_timestamp() WHERE id=${e.id}::uuid`;
    }
    await transitionTripMovements(tx,a,tripId,'published');
    await tx.$executeRaw`UPDATE "LinehaulTrip" SET status='published',version=version+1,"publishedAt"=clock_timestamp() WHERE id=${tripId}::uuid`;
    const result = {
      tripId,
      operationId: v.operationId,
      version: trip.version + 1,
      status: "published",
    };
    await tripEvent(tx, a, tripId, v.operationId, "publish", {
      parcels: entries.length,
    });
    await saveReceipt(tx, a, tripId, v.operationId, "publish", hash, result);
    return result;
  }, transaction);
}
export async function tripDetail(requested: OrderActor, tripId: string) {
  return prisma.$transaction(tx => tripDetailInTransaction(tx, requested, tripId), {...transaction,isolationLevel:'RepeatableRead'});
}
export async function tripDetailInTransaction(tx: Tx, requested: OrderActor, tripId: string) {
    const a = await requireTripActor(tx, requested, "linehaul.trip.view"),
      { trip, stops } = await loadTrip(tx, a, tripId),
      entries = await tripManifest(tx, a, tripId),
      issues = await unresolvedTripIssue(tx, a, tripId);
    const current =
      stops.find((s) => !s.departedAt) ?? stops[stops.length - 1]!;
    const blockers = trip.driverMembershipId
      ? stopBlockers(
          entries.map((e) => ({
            ...e,
            unloadConfirmed: !!e.unloadedOperationId,
            loadConfirmed: !!e.loadedOperationId,
          })),
          current.sequence,
          trip.driverMembershipId,
          current.warehouseId,
          issues,
        )
      : [];
    const members = trip.driverMembershipId
      ? await tx.companyMembership.findFirst({
          where: {
            id: trip.driverMembershipId,
            tenantId: a.tenantId!,
            companyId: a.companyId!,
          },
          select: { user: { select: { name: true } } },
        })
      : null;
    const vehicle = trip.vehicleId
      ? await tx.$queryRaw<
          { registrationRef: string; label: string }[]
        >`SELECT "registrationRef",label FROM "LinehaulVehicle" WHERE id=${trip.vehicleId}::uuid AND "tenantId"=${a.tenantId}::uuid AND "companyId"=${a.companyId}::uuid`
      : [];
    const visible =
      a.profile === "linehaul-warehouse.v1"
        ? entries.filter((e) =>
            stops.some(
              (s) =>
                a.warehouseIds.includes(s.warehouseId) &&
                (s.id === e.loadStopId || s.id === e.unloadStopId),
            ),
          )
        : entries;
    return {
      trip,
      stops,
      entries: visible,
      movementSelections: await onwardInstalled(tx) ? await tx.$queryRaw<{
        movementId: string; expectedVersion: number; loadId: string; parcelIds: string[];
      }[]>`
        SELECT v.id AS "movementId", v.version AS "expectedVersion", v."loadId", cargo.ids AS "parcelIds"
        FROM "PackedLoadMovement" v
        CROSS JOIN LATERAL (
          SELECT ARRAY(
            SELECT p."parcelId" FROM "PackedLoadRevisionParcel" p
            WHERE p."revisionId"=v."revisionId" AND p."tenantId"=v."tenantId" AND p."companyId"=v."companyId"
              AND (${a.profile !== "linehaul-warehouse.v1"} OR p."parcelId"=ANY(${visible.map(entry => entry.parcelId)}::uuid[]))
            ORDER BY p."parcelId"
          ) AS ids
        ) cargo
        WHERE v."tripId"=${tripId}::uuid AND v."tenantId"=${a.tenantId}::uuid AND v."companyId"=${a.companyId}::uuid
          AND v.status IN ('draft','published','received')
          AND (${a.profile !== "linehaul-warehouse.v1"} OR (
            (v."originWarehouseId"=ANY(${a.warehouseIds}::uuid[]) OR v."nextUnloadWarehouseId"=ANY(${a.warehouseIds}::uuid[]))
            AND cardinality(cargo.ids)>0
          ))
        ORDER BY v."loadId"` : [],
      custodyBasisHash:tripCustodyBasis(trip.version,visible),
      ...await driverCargoProjection(tx,a,tripId,trip.version,visible.map(e=>e.parcelId)),
      handoverHistory:await driverHandoverHistory(tx,a,tripId,visible.map(e=>e.parcelId)),
      currentWarehouses:a.profile==='linehaul-driver.v1'?await tx.warehouse.findMany({where:{tenantId:a.tenantId!,id:{in:[...new Set(visible.flatMap(e=>e.warehouseId&&a.warehouseIds.includes(e.warehouseId)?[e.warehouseId]:[]))]}},select:{id:true,name:true}}):undefined,
      routeSelections:await readRouteSelections(tx,a,tripId,trip.version,trip.status),
      currentStopId: current.id,
      driverName: members?.user.name ?? "Driver unavailable",
      vehicle: vehicle[0] ?? null,
      blockers:
        a.profile === "linehaul-warehouse.v1"
          ? blockers.filter(
              (b) =>
                !b.parcelId || visible.some((e) => e.parcelId === b.parcelId),
            )
          : blockers,
      hasExecutionIssue: issues,
      keepOnboardCount: entries.filter(
        (e) =>
          e.loadSequence < current.sequence &&
          e.unloadSequence > current.sequence &&
          e.holderMembershipId === trip.driverMembershipId,
      ).length,
      access: { profile: a.profile, warehouseIds: a.warehouseIds },
      recoveryMessage:
        "Published route, driver and vehicle changes, breakdown recovery and exceptional closure are unavailable. Report an issue; custody and reservations remain unchanged.",
    };
}
export async function mutateTripProgress(
  requested: OrderActor,
  tripId: string,
  kind: "accept" | "arrive" | "depart" | "complete" | "withdraw" | "issue",
  raw: unknown,
) {
  const v = mutation.parse(raw),
    hash = canonicalHash({ tripId, kind, v });
  return prisma.$transaction(async (tx) => {
    const a = await requireTripActor(
      tx,
      requested,
      kind === "withdraw" ? "linehaul.trip.publish" : "linehaul.trip.progress",
    );
    await operationLock(tx, a, v.operationId);
    const pre = await loadTrip(tx, a, tripId);
    if (pre.trip.status === "draft")
      throw orderError("Published trip required", 409);
    const work = await tripManifest(tx, a, tripId);
    for (const orderId of [...new Set(work.map((e) => e.orderId))].sort())
      await tx.$queryRaw`SELECT id FROM "Order" WHERE id=${orderId}::uuid AND "tenantId"=${a.tenantId}::uuid AND "ownerOrgId"=${a.companyId}::uuid FOR UPDATE`;
    const { trip, stops } = await loadTrip(tx, a, tripId, true);
    const prior = await receipt(tx, a, v.operationId, kind, hash);
    if (prior) return prior;
    if (trip.version !== v.expectedVersion)
      throw orderError("Trip changed; refresh before a new action", 409);
    if (
      kind !== "withdraw" &&
      (a.profile !== "linehaul-driver.v1" ||
        trip.driverMembershipId !== a.companyMembershipId)
    )
      throw orderError("Exact assigned eligible driver required", 403);
    const current =
      stops.find((s) => !s.departedAt) ?? stops[stops.length - 1]!;
    if (kind !== "accept" && kind !== "withdraw" && v.stopId !== current.id)
      throw orderError("Exact current stop required", 409);
    let status = trip.status;
    if (kind === "accept") {
      if (status !== "published")
        throw orderError("Published trip required", 409);
      await tripDriver(
        tx,
        a,
        a.companyMembershipId!,
        stops.map((s) => s.warehouseId),
      );
      if (
        !trip.vehicleId ||
        !(
          await tx.$queryRaw<
            { id: string }[]
          >`SELECT id FROM "LinehaulVehicle" WHERE id=${trip.vehicleId}::uuid AND active AND "tenantId"=${a.tenantId}::uuid AND "companyId"=${a.companyId}::uuid FOR SHARE`
        ).length
      )
        throw orderError("Vehicle is unavailable", 409);
      status = "accepted";
    } else if (kind === "withdraw") {
      if (
        status !== "published" ||
        (
          await tx.$queryRaw<
            { used: boolean }[]
          >`SELECT EXISTS(SELECT 1 FROM "WarehouseReceiptOffer" WHERE "linehaulTripId"=${tripId}::uuid) OR EXISTS(SELECT 1 FROM "LinehaulStopProgress" WHERE "tripId"=${tripId}::uuid) AS used`
        )[0]?.used
      )
        throw orderError(
          "Trip withdrawal is unavailable after execution or a parcel offer",
          409,
        );
      status = "withdrawn";
    } else {
      if (!["accepted", "in_progress"].includes(status))
        throw orderError("Accepted active trip required", 409);
      const parcels = await tripManifest(tx, a, tripId),
        issue = await unresolvedTripIssue(tx, a, tripId);
      if (kind === "arrive") {
        if (current.arrivedAt)
          throw orderError(
            "Arrival already recorded; reconcile the original request",
            409,
          );
        status = "in_progress";
        await tx.$executeRaw`INSERT INTO "LinehaulStopProgress"(id,"tenantId","companyId","tripId","stopId","arrivedAt") VALUES(${randomUUID()}::uuid,${a.tenantId}::uuid,${a.companyId}::uuid,${tripId}::uuid,${current.id}::uuid,clock_timestamp())`;
      } else if (kind === "depart" || kind === "complete") {
        if (!current.arrivedAt)
          throw orderError("Record physical arrival first", 409);
        const cargo = parcels.map((e) => ({
          ...e,
          unloadConfirmed: !!e.unloadedOperationId,
          loadConfirmed: !!e.loadedOperationId,
        }));
        const blockers =
          kind === "complete"
            ? completionBlockers(
                cargo,
                stops.length,
                trip.driverMembershipId!,
                !!stops[stops.length - 1]?.arrivedAt,
                issue,
              )
            : stopBlockers(
                cargo,
                current.sequence,
                trip.driverMembershipId!,
                current.warehouseId,
                issue,
              );
        if (blockers.length)
          throw orderError(
            blockers
              .map((b) => b.reason)
              .slice(0, 4)
              .join(". "),
            409,
          );
        if (kind === "complete") {
          if (current.sequence !== stops.length)
            throw orderError("Final stop required for trip completion", 409);
          status = "completed";
        } else {
          if (current.sequence === stops.length)
            throw orderError(
              "Complete confirmed final-stop work; final departure is not required",
              409,
            );
          await tx.$executeRaw`UPDATE "LinehaulStopProgress" SET "departedAt"=clock_timestamp(),version=version+1 WHERE "stopId"=${current.id}::uuid AND "departedAt" IS NULL`;
          const legIds = parcels
            .filter((e) => e.loadSequence === current.sequence && e.orderLegId)
            .map((e) => e.orderLegId!);
          if (legIds.length)
            await tx.orderLeg.updateMany({
              where: {
                id: { in: legIds },
                planningSource: "internal_trip",
                status: "planned",
              },
              data: { status: "departed", actualDepartureAt: new Date() },
            });
        }
      } else if (kind === "issue" && !v.note)
        throw orderError(
          "Describe the operational issue; recovery is not performed by reporting",
          400,
        );
    }
    await transitionTripMovements(tx,a,tripId,status==='withdrawn'?'cancelled':'received');
    await tx.$executeRaw`UPDATE "LinehaulTrip" SET status=${status},version=version+1 WHERE id=${tripId}::uuid`;
    if (["withdrawn", "completed"].includes(status))
      await tx.$executeRaw`UPDATE "LinehaulManifestParcel" SET "allocationClosedAt"=clock_timestamp() WHERE "tripId"=${tripId}::uuid AND "publishedAt" IS NOT NULL AND "allocationClosedAt" IS NULL`;
    const result = {
      tripId,
      operationId: v.operationId,
      status,
      version: trip.version + 1,
    };
    await tripEvent(
      tx,
      a,
      tripId,
      v.operationId,
      kind === "issue" ? "execution-issue" : kind,
      { stopId: current.id, note: v.note ?? null },
    );
    await saveReceipt(tx, a, tripId, v.operationId, kind, hash, result);
    return result;
  }, transaction);
}

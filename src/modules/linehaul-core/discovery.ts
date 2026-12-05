import {onwardInstalled,ONWARD_CONTRACT} from '../warehouse-handling/onward-context';
import {routeSelectionInstalled} from "../warehouse-connections/planner";
import { requireInitialWarehouseProvenance } from "./origin";
import { randomUUID } from "crypto";
import { Prisma } from "@prisma/client";
import { z } from "zod";
import prisma from "../../config/prismaClient";
import { orderError, type OrderActor } from "../orders-core/shared";
import { canonicalHash, uuid } from "../orders-core/receiving/policy";
import { configuredTripLimits } from "./policy";
import { requireTripActor, tripWarehouseScope } from "./access";
import { loadTrip, tripDriver } from "./service";
const page = z
  .object({
    after: uuid.optional(),
    warehouseId: uuid.optional(),
    search: z.string().trim().max(100).optional(),
    limit: z.coerce.number().int().min(1).max(50).default(25),
  })
  .strict();
export async function linehaulAccess(requested: OrderActor) {
  return prisma.$transaction(async (tx) => {
    let a;
    try {
      a = await requireTripActor(tx, requested, "linehaul.trip.view");
    } catch (e) {
      if ((e as any).statusCode !== 403) throw e;
      a = await requireTripActor(tx, requested, "linehaul.vehicle.manage");
    }
    const warehouses = await tx.warehouse.findMany({
      where: { id: { in: a.warehouseIds }, tenantId: a.tenantId! },
      select: { id: true, name: true, location: true },
      orderBy: { id: "asc" },
      take: 21,
    });
    return {
      profile: a.profile,
      onwardContract:await onwardInstalled(tx)?ONWARD_CONTRACT:null,
      handlingContract:(await tx.$queryRaw<{ok:boolean}[]>`SELECT to_regclass('"HandlingInspectionReview"') IS NOT NULL AND to_regclass('"HandlingBatchReview"') IS NOT NULL AND to_regclass('"LinehaulPackedLoadSelection"') IS NOT NULL AND EXISTS(SELECT 1 FROM pg_trigger WHERE tgname='HandlingExecutionUnit_complete' AND NOT tgisinternal) AS ok`)[0]?.ok?"handling-batch.v1":null,
      routeSelectionContract:await routeSelectionInstalled(tx)?"linehaul-route-draft.v1":null,
      warehouses,
      limits: configuredTripLimits(),
      vehicleRegistryNotice:
        "Internal vehicle reference only. No capacity, maintenance or live vehicle tracking checks are provided.",
    };
  });
}
export async function discoverLinehaul(
  requested: OrderActor,
  kind: "trips" | "drivers" | "vehicles" | "parcels",
  raw: unknown,
) {
  const p = page.parse(raw);
  return prisma.$transaction(
    async (tx) => {
      let a;
      try {
        a = await requireTripActor(
          tx,
          requested,
          kind === "drivers" || kind === "parcels"
            ? "linehaul.trip.plan"
            : kind === "vehicles"
              ? "linehaul.trip.plan"
              : "linehaul.trip.view",
        );
      } catch (e) {
        if (kind !== "vehicles" || (e as any).statusCode !== 403) throw e;
        a = await requireTripActor(tx, requested, "linehaul.vehicle.manage");
      }
      if (p.warehouseId) tripWarehouseScope(a, [p.warehouseId]);
      const ids = p.warehouseId ? [p.warehouseId] : a.warehouseIds;
      if (kind === "trips") {
        const rows = await tx.$queryRaw<
          {
            id: string;
            reference: string;
            status: string;
            version: number;
            plannedDepartureAt: Date | null;
            departureTimezone: string;
          }[]
        >`SELECT t.id,t.reference,t.status,t.version,t."plannedDepartureAt",t."departureTimezone" FROM "LinehaulTrip" t WHERE t."tenantId"=${a.tenantId}::uuid AND t."companyId"=${a.companyId}::uuid AND (${p.after ?? null}::uuid IS NULL OR t.id>${p.after ?? null}::uuid) AND ${a.profile === "linehaul-driver.v1" ? Prisma.sql`t."driverMembershipId"=${a.companyMembershipId}::uuid AND t.status<>'draft'` : a.profile === "linehaul-warehouse.v1" ? Prisma.sql`t.status<>'draft' AND EXISTS(SELECT 1 FROM "LinehaulTripStop" s WHERE s."tripId"=t.id AND s."removedAt" IS NULL AND s."warehouseId" IN (${Prisma.join(ids.map((id) => Prisma.sql`${id}::uuid`))}))` : Prisma.sql`NOT EXISTS(SELECT 1 FROM "LinehaulTripStop" s WHERE s."tripId"=t.id AND s."removedAt" IS NULL AND s."warehouseId" NOT IN (${Prisma.join(ids.map((id) => Prisma.sql`${id}::uuid`))}))`} ORDER BY t.id LIMIT ${p.limit + 1}`;
        return {
          items: rows.slice(0, p.limit),
          nextCursor: rows.length > p.limit ? rows[p.limit - 1].id : null,
        };
      }
      if (kind === "vehicles") {
        const rows = await tx.$queryRaw<
          {
            id: string;
            registrationRef: string;
            label: string;
            version: number;
          }[]
        >`SELECT id,"registrationRef",label,version FROM "LinehaulVehicle" WHERE "tenantId"=${a.tenantId}::uuid AND "companyId"=${a.companyId}::uuid AND active AND (${p.search??''}='' OR strpos(lower("registrationRef"||' '||label),lower(${p.search??''}))>0) AND (${p.after ?? null}::uuid IS NULL OR id>${p.after ?? null}::uuid) ORDER BY id LIMIT ${p.limit + 1}`;
        return {
          items: rows.slice(0, p.limit),
          nextCursor: rows.length > p.limit ? rows[p.limit - 1].id : null,
        };
      }
      if (kind === "drivers") {
        const members = await tx.companyMembership.findMany({
          where: {
            tenantId: a.tenantId!,
            companyId: a.companyId!,
            status: "active",
            ...(p.after ? { id: { gt: p.after } } : {}),
            driverEligibility: { enabled: true, driverType: "linehaul" },
            ...(p.search?{user:{name:{contains:p.search,mode:"insensitive" as const}}}:{}),
          },
          select: { id: true, user: { select: { name: true } } },
          orderBy: { id: "asc" },
          take: p.limit + 1,
        });
        const items = [];
        for (const m of members.slice(0, p.limit)) {
          try {
            await tripDriver(tx, a, m.id, ids);
            items.push({ id: m.id, name: m.user.name ?? "Linehaul driver" });
          } catch (e) {
            if ((e as any).statusCode !== 403) throw e;
          }
        }
        return {
          items,
          nextCursor: members.length > p.limit ? members[p.limit - 1].id : null,
        };
      }
      if (!p.warehouseId)
        throw orderError("Choose an explicit loading warehouse", 400);
      const rows = await tx.$queryRaw<
        {
          id: string;
          orderId: string;
          orderNumber: string;
          parcelCode: string;
          pieceNo: number;
          pieceTotal: number;
          eligible: boolean;
          reason: string | null;
          predecessorEdgeId?: string | null;
        }[]
      >`
   SELECT p.id,p."orderId",o."orderNumber",p."parcelCode",p."pieceNo",p."pieceTotal",
    (SELECT m."journeyEdgeId" FROM "LinehaulManifestParcel" m JOIN "LinehaulTrip" t ON t.id=m."tripId" JOIN "LinehaulTripStop" u ON u.id=m."unloadStopId" WHERE m."parcelId"=p.id AND m."orderId"=o.id AND m."tenantId"=o."tenantId" AND m."companyId"=o."ownerOrgId" AND m."publishedAt" IS NOT NULL AND u."warehouseId"=${p.warehouseId}::uuid AND t.status NOT IN ('draft','withdrawn') ORDER BY m."publishedAt" DESC LIMIT 1) AS "predecessorEdgeId",
    (NOT EXISTS(SELECT 1 FROM "WarehouseIncident" i WHERE i."orderId"=o.id AND i."parcelId"=p.id AND i."tenantId"=o."tenantId" AND i."companyId"=o."ownerOrgId" AND i."dispatchHold") AND ps."pendingOfferId" IS NULL AND NOT EXISTS(SELECT 1 FROM "LinehaulManifestParcel" m WHERE m."parcelId"=p.id AND m."tenantId"=o."tenantId" AND m."companyId"=o."ownerOrgId" AND m."publishedAt" IS NOT NULL AND m."allocationClosedAt" IS NULL AND m."unloadedOperationId" IS NULL AND m."removedAt" IS NULL AND NOT EXISTS(SELECT 1 FROM "LinehaulTripStop" incoming WHERE incoming.id=m."unloadStopId" AND incoming."warehouseId"=${p.warehouseId}::uuid))) AS eligible,
    CASE WHEN EXISTS(SELECT 1 FROM "WarehouseIncident" i WHERE i."orderId"=o.id AND i."parcelId"=p.id AND i."tenantId"=o."tenantId" AND i."companyId"=o."ownerOrgId" AND i."dispatchHold") THEN 'Shipment has an incident hold; review issues' WHEN ps."pendingOfferId" IS NOT NULL THEN 'A handover is already pending' WHEN EXISTS(SELECT 1 FROM "LinehaulManifestParcel" m WHERE m."parcelId"=p.id AND m."tenantId"=o."tenantId" AND m."companyId"=o."ownerOrgId" AND m."publishedAt" IS NOT NULL AND m."allocationClosedAt" IS NULL AND m."unloadedOperationId" IS NULL AND m."removedAt" IS NULL AND NOT EXISTS(SELECT 1 FROM "LinehaulTripStop" incoming WHERE incoming.id=m."unloadStopId" AND incoming."warehouseId"=${p.warehouseId}::uuid)) THEN 'Reserved for a published parcel journey' ELSE NULL END AS reason
   FROM "Parcel" p JOIN "Order" o ON o.id=p."orderId"
   LEFT JOIN LATERAL(SELECT id FROM "WarehouseReceiptSession" s WHERE s."orderId"=o.id AND s."tenantId"=o."tenantId" AND s."companyId"=o."ownerOrgId" ORDER BY s."createdAt" DESC,s.id DESC LIMIT 1)s ON true
   LEFT JOIN "WarehouseParcelState" ps ON ps."sessionId"=s.id AND ps."parcelId"=p.id
   WHERE o."tenantId"=${a.tenantId}::uuid AND o."ownerOrgId"=${a.companyId}::uuid AND (o."assignedOrgId" IS NULL OR o."assignedOrgId"=${a.companyId}::uuid)
    AND (CASE WHEN ps."parcelId" IS NOT NULL THEN ps."warehouseId" ELSE CASE WHEN o.status='at_warehouse' THEN o."currentWarehouseId" END END=${p.warehouseId}::uuid OR EXISTS(SELECT 1 FROM "OrderLegParcel" j JOIN "LinehaulManifestParcel" m ON m."journeyEdgeId"=j.id JOIN "LinehaulTripStop" incoming ON incoming.id=m."unloadStopId" JOIN "LinehaulTrip" t ON t.id=m."tripId" WHERE j."parcelId"=p.id AND j."orderId"=o.id AND j."tenantId"=o."tenantId" AND j."companyId"=o."ownerOrgId" AND incoming."warehouseId"=${p.warehouseId}::uuid AND m."publishedAt" IS NOT NULL AND t.status NOT IN ('draft','withdrawn') AND NOT EXISTS(SELECT 1 FROM "OrderLegParcel" later WHERE later."parcelId"=j."parcelId" AND later."tenantId"=j."tenantId" AND later."companyId"=j."companyId" AND later.ordinal>j.ordinal)))
    AND (${p.after ?? null}::uuid IS NULL OR p.id>${p.after ?? null}::uuid)
    AND ${p.search ? Prisma.sql`(o."orderNumber"=${p.search} OR p."parcelCode"=${p.search})` : Prisma.sql`true`} ORDER BY p.id LIMIT ${p.limit + 1}`;
      const provenance = new Map<string, string | null>();
      for (const row of rows.slice(0, p.limit)) {
        if (!row.eligible || row.predecessorEdgeId) continue;
        if (!provenance.has(row.orderId)) {
          try {
            await requireInitialWarehouseProvenance(
              tx,
              a,
              row.orderId,
              p.warehouseId!,
            );
            provenance.set(row.orderId, null);
          } catch (e) {
            if ((e as any).statusCode !== 409) throw e;
            provenance.set(row.orderId, (e as Error).message);
          }
        }
        const reason = provenance.get(row.orderId);
        if (reason) {
          row.eligible = false;
          row.reason = reason;
        }
      }
      return {
        items: rows.slice(0, p.limit),
        nextCursor: rows.length > p.limit ? rows[p.limit - 1].id : null,
      };
    },
    { maxWait: 3000, timeout: 15000 },
  );
}
const vehicle = z
  .object({
    operationId: uuid,
    vehicleId: uuid,
    expectedVersion: z.number().int().min(0),
    registrationRef: z
      .string()
      .trim()
      .min(2)
      .max(40)
      .transform((v) => v.toUpperCase()),
    label: z.string().trim().min(2).max(100),
    active: z.boolean(),
  })
  .strict();
export async function saveLinehaulVehicle(requested: OrderActor, raw: unknown) {
  const v = vehicle.parse(raw),
    hash = canonicalHash(v);
  return prisma.$transaction(async (tx) => {
    const a = await requireTripActor(tx, requested, "linehaul.vehicle.manage");
    await tx.$queryRaw`SELECT pg_advisory_xact_lock(hashtextextended(${`linehaul-operation:${a.tenantId}:${v.operationId}`},0))::text`;
    const prior = await tx.$queryRaw<
      {
        intentHash: string;
        actorMembershipId: string;
        kind: string;
        result: Prisma.JsonValue;
      }[]
    >`SELECT "intentHash","actorMembershipId",kind,result FROM "LinehaulTripOperation" WHERE id=${v.operationId}::uuid AND "tenantId"=${a.tenantId}::uuid AND "companyId"=${a.companyId}::uuid`;
    if (prior[0]) {
      if (
        prior[0].intentHash !== hash ||
        prior[0].actorMembershipId !== a.companyMembershipId ||
        prior[0].kind !== "vehicle"
      )
        throw orderError("Vehicle operation conflict", 409);
      return prior[0].result;
    }
    const rows = await tx.$queryRaw<
      { version: number }[]
    >`SELECT version FROM "LinehaulVehicle" WHERE id=${v.vehicleId}::uuid AND "tenantId"=${a.tenantId}::uuid AND "companyId"=${a.companyId}::uuid FOR UPDATE`;
    if (rows[0]) {
      if (rows[0].version !== v.expectedVersion)
        throw orderError("Vehicle changed", 409);
      if (
        (
          await tx.$queryRaw<
            { used: boolean }[]
          >`SELECT EXISTS(SELECT 1 FROM "LinehaulTrip" WHERE "vehicleId"=${v.vehicleId}::uuid AND "tenantId"=${a.tenantId}::uuid AND "companyId"=${a.companyId}::uuid AND status IN ('published','accepted','in_progress')) AS used`
        )[0]?.used
      )
        throw orderError(
          "Active-trip vehicle changes are unavailable; report an execution issue",
          409,
        );
      await tx.$executeRaw`UPDATE "LinehaulVehicle" SET "registrationRef"=${v.registrationRef},label=${v.label},active=${v.active},version=version+1 WHERE id=${v.vehicleId}::uuid`;
    } else {
      if (v.expectedVersion !== 0)
        throw orderError("New vehicle version must be zero", 409);
      await tx.$executeRaw`INSERT INTO "LinehaulVehicle"(id,"tenantId","companyId","registrationRef",label,active) VALUES(${v.vehicleId}::uuid,${a.tenantId}::uuid,${a.companyId}::uuid,${v.registrationRef},${v.label},${v.active})`;
    }
    const result = {
      operationId: v.operationId,
      vehicleId: v.vehicleId,
      registrationRef:v.registrationRef,label:v.label,active:v.active,
      version: rows.length ? v.expectedVersion + 1 : 0,
    };
    await tx.$executeRaw`INSERT INTO "LinehaulTripOperation"(id,"tenantId","companyId","actorMembershipId",kind,"intentHash",result) VALUES(${v.operationId}::uuid,${a.tenantId}::uuid,${a.companyId}::uuid,${a.companyMembershipId}::uuid,'vehicle',${hash},${JSON.stringify(result)}::jsonb)`;
    return result;
  });
}
export async function readTripReceipt(
  requested: OrderActor,
  tripId: string,
  operationId: string,
) {
  uuid.parse(operationId);
  return prisma.$transaction(async (tx) => {
    const a = await requireTripActor(tx, requested, "linehaul.trip.view");
    await loadTrip(tx, a, tripId);
    const rows = await tx.$queryRaw<
      { result: Prisma.JsonValue }[]
    >`SELECT result FROM "LinehaulTripOperation" WHERE id=${operationId}::uuid AND "tripId"=${tripId}::uuid AND "tenantId"=${a.tenantId}::uuid AND "companyId"=${a.companyId}::uuid AND "actorMembershipId"=${a.companyMembershipId}::uuid`;
    if (rows[0]) return { result: rows[0].result };
    const cargo = await tx.$queryRaw<
      { result: Prisma.JsonValue }[]
    >`SELECT result FROM "WarehouseOperation" WHERE "operationId"=${operationId}::uuid AND "tenantId"=${a.tenantId}::uuid AND "companyId"=${a.companyId}::uuid AND "actorMembershipId"=${a.companyMembershipId}::uuid AND result->>'tripId'=${tripId}`;
    if(cargo[0])return{result:cargo[0].result};
    if((await tx.$queryRaw<{ok:boolean}[]>`SELECT to_regclass('"HandlingOperation"') IS NOT NULL AS ok`)[0]?.ok){
      const handling=await tx.$queryRaw<{result:Prisma.JsonValue}[]>`SELECT result FROM "HandlingOperation" WHERE id=${operationId}::uuid AND "tenantId"=${a.tenantId}::uuid AND "companyId"=${a.companyId}::uuid AND "actorMembershipId"=${a.companyMembershipId}::uuid AND result->>'tripId'=${tripId} AND kind LIKE 'batch-%'`;
      if(handling[0])return{result:handling[0].result};
    }
    return{result:null};
  });
}
export async function readVehicleReceipt(
  requested: OrderActor,
  vehicleId: string,
  operationId: string,
) {
  uuid.parse(vehicleId);
  uuid.parse(operationId);
  return prisma.$transaction(async (tx) => {
    const a = await requireTripActor(tx, requested, "linehaul.vehicle.manage");
    const rows = await tx.$queryRaw<
      { result: Prisma.JsonValue }[]
    >`SELECT result FROM "LinehaulTripOperation" WHERE id=${operationId}::uuid AND "tenantId"=${a.tenantId}::uuid AND "companyId"=${a.companyId}::uuid AND "actorMembershipId"=${a.companyMembershipId}::uuid AND kind='vehicle' AND result->>'vehicleId'=${vehicleId}`;
    return { result: rows[0]?.result ?? null };
  });
}

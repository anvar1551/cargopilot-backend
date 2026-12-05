import { Prisma } from "@prisma/client";
import { z } from "zod";
import prisma from "../../../config/prismaClient";
import {
  requireCustodyActor,
  loadCustodySource,
  requireCustodyReadActor,
} from "../domain/custody-access";
import { orderError, type OrderActor } from "../shared";
import { uuid } from "./policy";
import { receivingInstalled } from "./guard";
import {
  incidentProjection,
  eligibleIncidentMember,
  readReceiving,
  requireParcelReader,
  type Incident,
} from "./service";
import { requireCustodyDriver } from "../domain/custody-access";
const page = z
  .object({
    warehouseId: uuid,
    after: uuid.optional(),
    search: z.string().trim().max(120).optional(),
    kind: z.enum(["shortage", "damage"]).optional(),
  })
  .strict();
export async function incidentQueue(requested: OrderActor, raw: unknown) {
  const p = page.parse(raw),
    a = await requireParcelReader(requested);
  if (
    !a.scopes?.some(
      (s) => s.scopeType === "warehouse" && s.scopeRefId === p.warehouseId,
    )
  )
    throw orderError("Exact incident warehouse scope required", 403);
  if (
    !a.permissionCodes?.some((x) =>
      [
        "shipment.view",
        "warehouse.incident.report",
        "warehouse.incident.followUp",
        "warehouse.incident.review",
      ].includes(x),
    )
  )
    throw orderError("Incident read authority required", 403);
  if (!(await receivingInstalled(prisma)))
    return { available: false, items: [], nextCursor: null };
  const items = await prisma.$queryRaw<
    (Incident & { orderNumber: string; parcelCode: string })[]
  >`SELECT i.*,o."orderNumber",p."parcelCode" FROM "WarehouseIncident" i JOIN "Order" o ON o.id=i."orderId" JOIN "Parcel" p ON p.id=i."parcelId" AND p."orderId"=i."orderId" WHERE i."tenantId"=${a.tenantId}::uuid AND i."companyId"=${a.companyId}::uuid AND i."warehouseId"=${p.warehouseId}::uuid AND i.status='open' AND ${p.after ? Prisma.sql`i.id>${p.after}::uuid` : Prisma.sql`true`} AND ${p.kind ? Prisma.sql`i.kind=${p.kind}` : Prisma.sql`true`} AND ${p.search ? Prisma.sql`(o."orderNumber"=${p.search} OR p."parcelCode"=${p.search})` : Prisma.sql`true`} ORDER BY i.id LIMIT 26`;
  return {
    available: true,
    items: await Promise.all(
      items.slice(0, 25).map(async (i) => {
        const owner = await eligibleIncidentMember(
            prisma,
            a,
            i.ownerMembershipId,
            i.warehouseId,
          ),
          fallback = await eligibleIncidentMember(
            prisma,
            a,
            i.fallbackMembershipId,
            i.warehouseId,
          );
        return {
          ...incidentProjection(i),
          orderNumber: i.orderNumber,
          parcelCode: i.parcelCode,
          ownerName: owner?.name ?? "Recorded owner unavailable",
          needsReassignment: !owner || !fallback,
        };
      }),
    ),
    nextCursor: items.length > 25 ? items[24].id : null,
  };
}
export async function incidentOwners(
  requested: OrderActor,
  warehouseId: string,
  after?: string,
) {
  uuid.parse(warehouseId);
  if (after) uuid.parse(after);
  const a = await requireParcelReader(requested);
  if (
    !a.scopes?.some(
      (s) => s.scopeType === "warehouse" && s.scopeRefId === warehouseId,
    ) ||
    !a.permissionCodes?.some(
      (p) =>
        p === "warehouse.incident.report" ||
        p === "warehouse.incident.followUp" ||
        p === "shipment.custody.intake" ||
        p === "shipment.custody.receive",
    )
  )
    throw orderError("Incident preparation scope required", 403);
  const members = await prisma.companyMembership.findMany({
    where: {
      tenantId: a.tenantId!,
      companyId: a.companyId!,
      status: "active",
      ...(after ? { id: { gt: after } } : {}),
    },
    select: { id: true },
    orderBy: { id: "asc" },
    take: 51,
  });
  const items = (
    await Promise.all(
      members
        .slice(0, 50)
        .map((m) => eligibleIncidentMember(prisma, a, m.id, warehouseId)),
    )
  )
    .filter((m): m is NonNullable<typeof m> => !!m)
    .map(({ id, name }) => ({ id, name }));
  return { items, nextCursor: members.length > 50 ? members[49].id : null };
}
export async function incidentDetail(
  requested: OrderActor,
  orderId: string,
  warehouseId: string,
  incidentId: string,
) {
  uuid.parse(incidentId);
  const current = await readReceiving(requested, orderId, warehouseId);
  if (
    !current.available ||
    !current.incidents?.some((c) => c.id === incidentId)
  )
    throw orderError("Scoped incident required", 403);
  const timeline = await prisma.$queryRaw<
    {
      kind: string;
      content: unknown;
      createdAt: Date;
      actorName: string | null;
    }[]
  >`SELECT e.kind,e.content,e."createdAt",u.name AS "actorName" FROM "WarehouseIncidentEvent" e LEFT JOIN "CompanyMembership" m ON m.id=e."actorMembershipId" LEFT JOIN "User" u ON u.id=m."userId" WHERE e."incidentId"=${incidentId}::uuid ORDER BY e."createdAt",e.id LIMIT 100`;
  const evidence = await prisma.$queryRaw<
    { id: string; parcelId: string }[]
  >`SELECT id,"parcelId" FROM "WarehouseEvidence" WHERE "incidentId"=${incidentId}::uuid ORDER BY "createdAt",id LIMIT 30`;
  // Additive schema-first detail: pre-installation clients retain their existing
  // evidence contract. Seal photos remain distinct from parcel damage photos.
  const inspectionInstalled=(await prisma.$queryRaw<{ok:boolean}[]>`SELECT to_regclass('"HandlingInspectionReview"') IS NOT NULL AS ok`)[0]?.ok;
  const actor=await requireParcelReader(requested);
  const inspectionEvidence=inspectionInstalled?await prisma.$queryRaw<{id:string;orderId:string}[]>`SELECT DISTINCT e.id,e."orderId" FROM "HandlingInspectionReview" r JOIN "HandlingInspection" h ON h.id=r."inspectionId" AND h."tenantId"=r."tenantId" AND h."companyId"=r."companyId" JOIN "HandlingPreparation" prep ON prep.id=h."preparationId" AND prep."tenantId"=h."tenantId" AND prep."companyId"=h."companyId" JOIN "LinehaulTripStop" stop ON stop.id=prep."stopId" AND stop."warehouseId"=${warehouseId}::uuid JOIN "PackedLoadRevisionParcel" member ON member."revisionId"=h."revisionId" AND member."orderId"=${orderId}::uuid AND member."parcelId"=(SELECT "parcelId" FROM "WarehouseIncident" WHERE id=${incidentId}::uuid) JOIN "WarehouseEvidence" e ON e.id=ANY(r."sealEvidenceIds") AND e."tenantId"=r."tenantId" AND e."companyId"=r."companyId" WHERE r."tenantId"=${actor.tenantId}::uuid AND r."companyId"=${actor.companyId}::uuid LIMIT 30`:[];
  return { ...current, timeline, evidence, inspectionEvidence };
}
export async function remainderDestinations(
  requested: OrderActor,
  orderId: string,
  after?: string,
) {
  const a = await requireCustodyReadActor(requested),
    current = await readReceiving(requested, orderId);
  if (after) uuid.parse(after);
  if (!current.available || !current.canReofferParcelIds?.length)
    throw orderError("Current unoffered parcel responsibility required", 403);
  // readReceiving already revalidates the exact accepted local/linehaul driver relationship.
  const source = await loadCustodySource(prisma, a, orderId),
    routeTarget =
      source.latest?.phase === "transport"
        ? source.latest.destinationWarehouseId
        : null;
  const rows = await prisma.warehouse.findMany({
    where: {
      tenantId: a.tenantId!,
      ...(routeTarget
        ? { id: { equals: routeTarget, ...(after ? { gt: after } : {}) } }
        : after
          ? { id: { gt: after } }
          : {}),
    },
    select: { id: true, name: true, location: true },
    orderBy: { id: "asc" },
    take: 21,
  });
  return {
    items: rows.slice(0, 20),
    nextCursor: rows.length > 20 ? rows[19].id : null,
  };
}

import { requireAcceptedDriver } from "../../identity-access/application/driver-eligibility";
import { createHash } from "crypto";
import { Prisma } from "@prisma/client";
import { z } from "zod";
import prisma from "../../../config/prismaClient";
import { requireCustodyActor, requireCustodyReadActor, requireCustodyDriver } from "../domain/custody-access";
import { orderError, type OrderActor } from "../shared";
import { receivingInstalled } from '../receiving/guard';

import { warehouseHoldSummary } from "../receiving/hold-summary";

const pageSchema = z.object({ kind: z.enum(["warehouse", "driver"]), limit: z.coerce.number().int().min(1).max(50).default(25),
  cursor: z.string().min(1).max(1024).optional(), search: z.string().trim().min(1).max(120).optional(), warehouseId: z.string().uuid().optional() }).strict();
const cursorSchema = z.object({ v: z.literal(1), context: z.string().regex(/^[a-f0-9]{64}$/), after: z.string().uuid() }).strict();
type WorkRow = { orderId: string; orderNumber: string; status: string; expectedUpdatedAt: Date; expectedEventId: string | null;
  phase: string; currentWarehouseId: string | null; destinationWarehouseId: string | null; legId: string | null };

export async function listCustodyWork(requested: OrderActor, raw: unknown) {
  const parsed = pageSchema.safeParse(raw);
  if (!parsed.success) throw orderError("Invalid custody work page", 400);
  const page = parsed.data, actor = page.kind === "warehouse" ? await requireCustodyActor(requested, "shipment.view") : await requireCustodyReadActor(requested);
  const permissions = actor.permissionCodes ?? [];
  const allowed = (action: string) => permissions.includes(`shipment.custody.${action}`);
  const warehouses = [...new Set((actor.scopes ?? []).filter(s => s.scopeType === "warehouse").map(s => s.scopeRefId))].sort();
  if (warehouses.length > 100) throw orderError("Custody warehouse scope limit exceeded", 409);
  const context = createHash("sha256").update(JSON.stringify({ user: actor.id, tenant: actor.tenantId, tm: actor.tenantMembershipId,
    company: actor.companyId, cm: actor.companyMembershipId, kind: page.kind, limit: page.limit,
    warehouses, permissions: [...permissions].sort(), ...(page.search ? {search:page.search}:{}), ...(page.warehouseId ? {warehouseId:page.warehouseId}:{}) })).digest("hex");
  let after: string | null = null;
  if (page.cursor) {
    try {
      const cursor = cursorSchema.parse(JSON.parse(Buffer.from(page.cursor, "base64url").toString("utf8")));
      if (Buffer.from(JSON.stringify(cursor)).toString("base64url") !== page.cursor || cursor.context !== context) throw Error("Context changed");
      after = cursor.after;
    } catch { throw orderError("Invalid or changed-context custody cursor", 400); }
  }
  return prisma.$transaction(async tx => {
    await tx.$executeRawUnsafe("SET LOCAL statement_timeout = '5s'");
    await tx.$executeRawUnsafe("SET LOCAL lock_timeout = '2s'");
    const conditions: Prisma.Sql[] = [];
    let parcelReceiving=false;
    let parcelFilter:Prisma.Sql=Prisma.sql`false`;
    if (page.kind === "warehouse") {
      if (!warehouses.length) throw orderError("Explicit custody warehouse scope required", 403);
      if (page.warehouseId && !warehouses.includes(page.warehouseId)) throw orderError("Exact custody warehouse scope required",403);
      const owned = await tx.warehouse.findMany({ where: { tenantId: actor.tenantId!, id: { in: warehouses } }, select: { id: true }, take: 101 });
      const ids = owned.filter(w=>!page.warehouseId || w.id===page.warehouseId).map(w => Prisma.sql`${w.id}::uuid`);
      if (!ids.length) throw orderError("Owned custody warehouse scope required", 403);
      if (!["intake","receive","dispatch","last-mile-offer"].some(allowed)) throw orderError("Custody work action permission required",403);
      parcelReceiving=await receivingInstalled(tx);
      if(parcelReceiving)parcelFilter=Prisma.sql`EXISTS(SELECT 1 FROM "WarehouseReceiptSession" rs JOIN "WarehouseParcelState" ps ON ps."sessionId"=rs.id LEFT JOIN "WarehouseReceiptOffer" po ON po.id=ps."pendingOfferId" WHERE rs."orderId"=o.id AND rs."tenantId"=${actor.tenantId}::uuid AND rs."companyId"=${actor.companyId}::uuid AND NOT rs.completed AND (po."warehouseId" IN (${Prisma.join(ids)}) OR ps."warehouseId" IN (${Prisma.join(ids)})))`;
      const destination = Prisma.sql`c."destinationWarehouseId" IN (${Prisma.join(ids)})`;
      const current = Prisma.sql`c."warehouseId" IN (${Prisma.join(ids)}) AND o."currentWarehouseId"=c."warehouseId" AND o.status='at_warehouse'`;
      if (allowed("intake")) conditions.push(Prisma.sql`(c.phase='pickup-offered' AND o.status='picked_up' AND o."currentWarehouseId" IS NULL AND o."assignedDriverId"=c."driverUserId" AND ${destination})`);
      if (allowed("receive")) conditions.push(Prisma.sql`(c.phase='transport' AND o.status='in_transit' AND o."currentWarehouseId" IS NULL AND ${destination})`);
      if (allowed("dispatch") || allowed("last-mile-offer")) conditions.push(Prisma.sql`(c.phase IN ('warehouse','transport-offered','last-mile-offered') AND ${current})`);
    } else {
      if(page.warehouseId) throw orderError("Warehouse filter is for warehouse work only",400);

      // No company/global order scope substitutes for the exact eligible driver membership.
      const user = await requireAcceptedDriver(tx, { tenantId: actor.tenantId!, companyId: actor.companyId! }, actor.companyMembershipId!);
      if (user?.driverType === "local" && permissions.includes("shipment.changeStatus")) {
        await requireCustodyDriver(tx, actor, actor.companyMembershipId!, "local", "shipment.changeStatus");
        conditions.push(Prisma.sql`(c.id IS NULL AND NOT EXISTS (SELECT 1 FROM "OrderCustodyAction" history WHERE history."orderId"=o.id) AND o.status IN ('assigned','pickup_in_progress','picked_up') AND o."currentWarehouseId" IS NULL AND o."assignedDriverId"=${actor.id}::uuid)`);
      }
      const actions = user?.driverType === "linehaul" ? ["transport-accept"] : user?.driverType === "local" ? ["pickup-offer", "last-mile-accept", "deliver"] : [];
      for (const action of actions.filter(allowed)) {
        await requireCustodyDriver(tx, actor, actor.companyMembershipId!, user!.driverType as "local" | "linehaul", `shipment.custody.${action}`);
        if (action === "transport-accept") conditions.push(Prisma.sql`((c.phase='transport-offered' AND o.status='at_warehouse' AND o."currentWarehouseId"=c."warehouseId") OR (c.phase='transport' AND o.status='in_transit' AND o."currentWarehouseId" IS NULL))`);
        if (action === "pickup-offer") conditions.push(Prisma.sql`(c.phase IN ('pickup-offered','pickup-held') AND o.status='picked_up' AND o."currentWarehouseId" IS NULL AND o."assignedDriverId"=${actor.id}::uuid)`);
        if (action === "last-mile-accept") conditions.push(Prisma.sql`(c.phase='last-mile-offered' AND o.status='at_warehouse' AND o."currentWarehouseId"=c."warehouseId" AND o."assignedDriverId"=${actor.id}::uuid)`);
        if (action === "deliver") conditions.push(Prisma.sql`(c.phase='last-mile' AND o.status='out_for_delivery' AND o."currentWarehouseId" IS NULL AND o."assignedDriverId"=${actor.id}::uuid)`);
      }
    }
    if (!conditions.length) throw orderError("Custody work action permission required", 403);
    if (page.kind === "driver") {
      parcelReceiving=await receivingInstalled(tx);
      if(parcelReceiving)parcelFilter=Prisma.sql`EXISTS(SELECT 1 FROM "WarehouseReceiptSession" rs JOIN "WarehouseParcelState" ps ON ps."sessionId"=rs.id WHERE rs."orderId"=o.id AND rs."tenantId"=${actor.tenantId}::uuid AND rs."companyId"=${actor.companyId}::uuid AND NOT rs.completed AND ps."holderMembershipId"=${actor.companyMembershipId}::uuid)`;
    }
    if(parcelReceiving)conditions.push(parcelFilter);
    const rows = await tx.$queryRaw<WorkRow[]>`SELECT o.id AS "orderId", o."orderNumber", o.status, o."updatedAt" AS "expectedUpdatedAt",
      c.id AS "expectedEventId", COALESCE(c.phase, 'pickup-assigned') AS phase, o."currentWarehouseId", c."destinationWarehouseId", c."legId"
      FROM "Order" o LEFT JOIN LATERAL (SELECT a.id, a.phase, a."warehouseId", a."destinationWarehouseId", a."driverUserId", a."driverMembershipId",
        a."legId", a."actorUserId", a."companyMembershipId" FROM "OrderCustodyAction" a
        WHERE a."orderId"=o.id AND a."tenantId"=${actor.tenantId}::uuid AND a."companyId"=${actor.companyId}::uuid ORDER BY a.sequence DESC LIMIT 1) c ON true
      WHERE o."tenantId"=${actor.tenantId}::uuid AND o."ownerOrgId"=${actor.companyId}::uuid
        AND (o."assignedOrgId" IS NULL OR o."assignedOrgId"=${actor.companyId}::uuid)
        AND (${after}::uuid IS NULL OR o.id>${after}::uuid)
        AND ${page.search ? Prisma.sql`(o."orderNumber"=${page.search} OR EXISTS (SELECT 1 FROM "Parcel" p WHERE p."orderId"=o.id AND p."parcelCode"=${page.search}))` : Prisma.sql`true`}
        AND (${Prisma.join(conditions, " OR ")})
        AND ${parcelReceiving?Prisma.sql`(NOT EXISTS(SELECT 1 FROM "WarehouseReceiptSession" rs WHERE rs."orderId"=o.id AND rs."tenantId"=${actor.tenantId}::uuid AND rs."companyId"=${actor.companyId}::uuid AND NOT rs.completed) OR ${parcelFilter})`:Prisma.sql`true`}
        AND (c.id IS NULL OR c.phase NOT IN ('pickup-offered','transport') OR (c."actorUserId"=c."driverUserId" AND c."companyMembershipId"=c."driverMembershipId"))
        AND (c.id IS NULL OR c.phase NOT IN ('transport-offered','transport') OR EXISTS (SELECT 1 FROM "OrderLeg" l WHERE l.id=c."legId" AND l."orderId"=o.id
          AND l."fromWarehouseId"=c."warehouseId" AND l."toWarehouseId"=c."destinationWarehouseId" AND l."carrierProviderId" IS NULL AND l."carrierBookingStatus"='not_requested'
          AND ((c.phase='transport-offered' AND l.status='planned') OR (c.phase='transport' AND l.status IN ('departed','in_transit','arrived')))))
        AND ${page.kind === "driver" ? Prisma.sql`(c.id IS NULL OR (c."driverUserId"=${actor.id}::uuid AND c."driverMembershipId"=${actor.companyMembershipId}::uuid))` : Prisma.sql`true`}
      ORDER BY o.id ASC LIMIT ${page.limit + 1}`;
    const selectedRows=rows.slice(0,page.limit);
    const partials=parcelReceiving&&selectedRows.length?await tx.$queryRaw<{orderId:string;partial:boolean}[]>`SELECT s."orderId",bool_or(p."warehouseId" IS NOT NULL) AND bool_or(p."holderMembershipId" IS NOT NULL) AS partial FROM "WarehouseReceiptSession" s JOIN "WarehouseParcelState" p ON p."sessionId"=s.id WHERE s."tenantId"=${actor.tenantId}::uuid AND s."companyId"=${actor.companyId}::uuid AND NOT s.completed AND s."orderId" IN (${Prisma.join(selectedRows.map(r=>Prisma.sql`${r.orderId}::uuid`))}) GROUP BY s."orderId"`:[];
    const holds=parcelReceiving && page.kind==="warehouse" ? await warehouseHoldSummary(tx,actor,selectedRows.map(r=>r.orderId),page.warehouseId?[page.warehouseId]:warehouses):[];
    const items = selectedRows.map(row => ({ ...row, ...(holds.some(h=>h.orderId===row.orderId)?{incidentHolds:holds.filter(h=>h.orderId===row.orderId)}:{}), ...(partials.some(p=>p.orderId===row.orderId&&p.partial)?{receivingState:'partially_received'}:{}),expectedUpdatedAt: row.expectedUpdatedAt.toISOString() }));
    const nextCursor = rows.length > page.limit ? Buffer.from(JSON.stringify({ v: 1, context, after: items[items.length - 1].orderId })).toString("base64url") : null;
    return { items, nextCursor };
  }, { maxWait: 2000, timeout: 10000 });
}

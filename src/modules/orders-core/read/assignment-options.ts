import { createHash } from "node:crypto";
import { OrderStatus } from "@prisma/client";
import { z } from "zod";
import prisma from "../../../config/prismaClient";
import { requireAcceptedDriver } from "../../identity-access/application/driver-eligibility";
import {
  requireDispatchAuthority,
  dispatchOrderWhere,
} from "../domain/dispatch-authority";
import { orderError, type OrderActor } from "../shared";

const inputSchema = z
  .object({
    orderIds: z.array(z.string().uuid()).min(1).max(100),
    type: z.enum(["pickup", "delivery", "linehaul"]),
    cursor: z.string().max(1024).optional(),
  })
  .strict();
const cursorSchema = z
  .object({
    context: z.string().regex(/^[a-f0-9]{64}$/),
    after: z.string().uuid(),
  })
  .strict();
const statuses = {
  pickup: [OrderStatus.pending, OrderStatus.assigned, OrderStatus.exception],
  delivery: [
    OrderStatus.at_warehouse,
    OrderStatus.out_for_delivery,
    OrderStatus.exception,
  ],
  linehaul: [
    OrderStatus.at_warehouse,
    OrderStatus.in_transit,
    OrderStatus.exception,
  ],
};

/** Read-only suggestions, never assignment authority or a receipt. Execution revalidates eligibility. */
export async function readAssignmentOptions(
  requested: OrderActor,
  raw: unknown,
) {
  const parsed = inputSchema.safeParse(raw);
  if (!parsed.success) throw orderError("Invalid assignment lookup", 400);
  const p = parsed.data,
    ids = [...new Set(p.orderIds)].sort();
  const authority = await requireDispatchAuthority(
    requested,
    "shipment.assignCourier",
  );
  const a = authority.actor;
  return prisma.$transaction(
    async (tx) => {
      await tx.$executeRawUnsafe("SET LOCAL statement_timeout = '5s'");
      await tx.$executeRawUnsafe("SET LOCAL lock_timeout = '2s'");
      const orders = await tx.order.findMany({
        where: dispatchOrderWhere(authority, ids),
        select: {
          id: true,
          updatedAt: true,
          status: true,
          assignedDriverId: true,
          currentWarehouseId: true,
        },
        orderBy: { id: "asc" },
      });
      if (orders.length !== ids.length)
        throw orderError(
          "Selected orders unavailable in your assignment scope",
          403,
        );
      if (
        a.warehouseId ||
        (await tx.orderCustodyAction.count({ where: { orderId: { in: ids } } }))
      )
        throw orderError(
          "Use warehouse custody handover for these orders",
          409,
        );
      if (
        orders.some(
          (o) => !(statuses[p.type] as OrderStatus[]).includes(o.status),
        )
      )
        throw orderError(
          "Assignment is not permitted at the current stage",
          409,
        );
      const expectedStates = orders.map((o) => ({
        orderId: o.id,
        updatedAt: o.updatedAt.toISOString(),
        status: o.status,
        assignedDriverId: o.assignedDriverId,
        currentWarehouseId: o.currentWarehouseId,
      }));
      const context = createHash("sha256")
        .update(
          JSON.stringify([
            a.id,
            a.tenantId,
            a.companyId,
            a.companyMembershipId,
            a.tenantMembershipId,
            p.type,
            expectedStates,
          ]),
        )
        .digest("hex");
      let after: string | undefined;
      if (p.cursor) {
        try {
          const c = cursorSchema.parse(
            JSON.parse(Buffer.from(p.cursor, "base64url").toString()),
          );
          if (
            c.context !== context ||
            Buffer.from(JSON.stringify(c)).toString("base64url") !== p.cursor
          )
            throw Error();
          after = c.after;
        } catch {
          throw orderError(
            "Assignment selection changed; refresh drivers",
            409,
          );
        }
      }
      const candidates = await tx.companyDriverEligibility.findMany({
        where: {
          tenantId: a.tenantId!,
          companyId: a.companyId!,
          enabled: true,
          driverType: "local",
          ...(after ? { membershipId: { gt: after } } : {}),
        },
        select: {
          membershipId: true,
          member: { select: { user: { select: { name: true } } } },
        },
        orderBy: { membershipId: "asc" },
        take: 21,
      });
      const page = candidates.slice(0, 20),
        items: Array<{ membershipId: string; userId: string; name: string }> =
          [];
      for (const candidate of page) {
        try {
          const accepted = await requireAcceptedDriver(
            tx,
            { tenantId: a.tenantId!, companyId: a.companyId! },
            candidate.membershipId,
            "local",
            "shipment.changeStatus",
          );
          items.push({
            membershipId: accepted.id,
            userId: accepted.userId,
            name: candidate.member.user.name || "Unnamed driver",
          });
        } catch (error) {
          if ((error as { statusCode?: number }).statusCode !== 403)
            throw error;
        }
      }
      const last = page[page.length - 1]?.membershipId;
      return {
        items,
        expectedStates,
        nextCursor:
          candidates.length > 20 && last
            ? Buffer.from(JSON.stringify({ context, after: last })).toString(
                "base64url",
              )
            : null,
      };
    },
    { maxWait: 2000, timeout: 10000 },
  );
}

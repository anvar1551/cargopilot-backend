import { z } from "zod";
import prisma from "../../../config/prismaClient";
import { orderError, type OrderActor } from "../shared";
import {
  authorizeCustodyRetry,
  loadCustodySource,
  requireCustodyActor,
  requireCustodyReadActor,
} from "../domain/custody-access";
import { offerRecoveryAvailable } from "../domain/offer-recovery";

/** Minimal original-offer outcome, not generic current-order access. */
export async function readParcelOfferOutcome(
  requested: OrderActor,
  orderId: string,
  offerId: string,
) {
  if (
    !z.string().uuid().safeParse(orderId).success ||
    !z.string().uuid().safeParse(offerId).success
  )
    throw orderError("Valid original offer required", 400);
  const reader = await requireCustodyReadActor(requested);
  return prisma.$transaction(
    async (tx) => {
      const offer = await tx.orderCustodyAction.findFirst({
        where: {
          operationId: offerId,
          orderId,
          tenantId: reader.tenantId!,
          companyId: reader.companyId!,
          actorUserId: reader.id,
          companyMembershipId: reader.companyMembershipId!,
          tenantMembershipId: reader.tenantMembershipId!,
          action: { in: ["pickup-offer", "dispatch", "last-mile-offer"] },
        },
      });
      if (!offer) throw orderError("Original offering context required", 403);
      const a = await requireCustodyActor(
        requested,
        "shipment.custody." + offer.action,
      );
      await authorizeCustodyRetry(tx, a, offer);
      const source = await loadCustodySource(tx, a, orderId),
        resolution = await tx.orderCustodyAction.findFirst({
          where: {
            orderId,
            tenantId: a.tenantId!,
            companyId: a.companyId!,
            previousEventId: offer.id,
          },
          select: { action: true },
        });
      const status =
        resolution?.action === "cancel-offer"
          ? "cancelled"
          : resolution &&
              ["intake", "transport-accept", "last-mile-accept"].includes(
                resolution.action,
              )
            ? "accepted"
            : source.latest?.id === offer.id
              ? "pending"
              : null;
      if (!status)
        throw orderError(
          "Offer outcome unavailable; refresh current work",
          409,
        );
      const target =
        offer.action === "last-mile-offer"
          ? await tx.user.findUnique({
              where: { id: offer.driverUserId! },
              select: { name: true },
            })
          : await tx.warehouse.findFirst({
              where: {
                id: offer.destinationWarehouseId!,
                tenantId: a.tenantId!,
              },
              select: { name: true },
            });
      const currentWarehouse = source.order.currentWarehouseId
        ? await tx.warehouse.findFirst({
            where: {
              id: source.order.currentWarehouseId,
              tenantId: a.tenantId!,
            },
            select: { name: true },
          })
        : null;
      const currentDriver = source.latest?.driverUserId
        ? await tx.user.findUnique({
            where: { id: source.latest.driverUserId },
            select: { name: true },
          })
        : null;
      return {
        orderId,
        offerId: offer.id,
        orderNumber: source.order.orderNumber,
        status,
        targetName: target?.name ?? "Recipient name unavailable",
        currentHolderName:
          source.order.status === "delivered"
            ? "Delivered to recipient"
            : (currentWarehouse?.name ??
              currentDriver?.name ??
              "Holder unavailable"),
        canCancel: status === "pending" && (await offerRecoveryAvailable(tx)),
      };
    },
    { timeout: 10000 },
  );
}

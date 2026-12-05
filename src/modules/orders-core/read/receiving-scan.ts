import { z } from "zod";
import prisma from "../../../config/prismaClient";
import {
  requireCustodyActor,
  loadCustodySource,
  authorizeCustodyRead,
  authorizeCustodyRetry,
} from "../domain/custody-access";
import { readWarehouseCustody } from "../operations/warehouse-custody";
import { orderError, type OrderActor } from "../shared";
import { receivingInstalled } from '../receiving/guard';
import { authorizeParcelRead,sessionState } from '../receiving/service';

const scan = z
  .object({
    warehouseId: z.string().uuid(),
    barcode: z.string().trim().min(1).max(120),
  })
  .strict();
/** Read-only preparation. Printed parcel codes win; order references never scan a multi-parcel set. */
export async function readReceivingScan(requested: OrderActor, raw: unknown) {
  const parsed = scan.safeParse(raw);
  if (!parsed.success) throw orderError("Invalid receiving scan", 400);
  const { warehouseId, barcode } = parsed.data,
    actor = await requireCustodyActor(requested, "shipment.view");
  if (
    !actor.permissionCodes?.some((p) =>
      ["shipment.custody.intake", "shipment.custody.receive"].includes(p),
    ) ||
    !actor.scopes?.some(
      (s) => s.scopeType === "warehouse" && s.scopeRefId === warehouseId,
    ) ||
    !(await prisma.warehouse.findFirst({
      where: { id: warehouseId, tenantId: actor.tenantId! },
      select: { id: true },
    }))
  )
    throw orderError("Approved receiving warehouse required", 403);
  const parcel = await prisma.parcel.findFirst({
    where: {
      parcelCode: barcode,
      order: {
        tenantId: actor.tenantId!,
        ownerOrgId: actor.companyId!,
        OR: [{ assignedOrgId: null }, { assignedOrgId: actor.companyId! }],
      },
    },
    select: { id: true, orderId: true },
  });
  const reference = !parcel
    ? await prisma.order.findFirst({
        where: {
          orderNumber: barcode,
          tenantId: actor.tenantId!,
          ownerOrgId: actor.companyId!,
          OR: [{ assignedOrgId: null }, { assignedOrgId: actor.companyId! }],
        },
        select: { id: true },
      })
    : null;
  const orderId = parcel?.orderId ?? reference?.id;
  if (!orderId)
    return {
      problem: "unknown",
      message:
        "No accessible parcel barcode or order reference found. Scan the code printed on the parcel label.",
    };
  const source = await loadCustodySource(prisma, actor, orderId);
  const installed=await receivingInstalled(prisma);
  if(installed)await authorizeParcelRead(prisma,actor,source);else await authorizeCustodyRead(prisma, actor, source);
  const latest = source.latest;
  const problem =
    source.order.currentWarehouseId === warehouseId
      ? "already-received"
      : latest?.action === "cancel-offer"
        ? "cancelled"
        : !latest || !["pickup-offered", "transport"].includes(latest.phase)
          ? "no-offer"
          : latest.destinationWarehouseId !== warehouseId
            ? "wrong-warehouse"
            : null;
  const work = await readWarehouseCustody(actor, orderId);
  if (!work.parcels.length)
    return {
      problem: "missing-parcels",
      message:
        "This order has no parcel identities. Open order details and resolve parcel/label preparation before receiving; scanning cannot create parcels.",
    };
  // The existing generator maps a true one-piece order to <orderNumber>-1/1.
  // Do not treat legacy/inconsistent one-record multi-piece data as a unique parcel.
  const only = work.parcels.length === 1 ? work.parcels[0] : null;
  const singleAlias =
    !parcel &&
    only?.pieceNo === 1 &&
    only.pieceTotal === 1 &&
    only.parcelCode === `${work.orderNumber}-1/1`;
  const parcelId = parcel?.id ?? (singleAlias ? only!.id : null);
  const action = latest?.phase === "pickup-offered" ? "intake" : "receive";
  const admitted = work.actions.includes(action);
  const holder = latest?.driverUserId
    ? await prisma.user.findUnique({
        where: { id: latest.driverUserId },
        select: { name: true },
      })
    : null;
  return {
    parcelId,
    identifier: parcel
      ? "parcel"
      : singleAlias
        ? "single-parcel-order"
        : "order-reference",
    work,
    offeredBy: holder?.name ?? "Offering person unavailable",
    action,
    problem: installed&&(await sessionState(prisma,actor,orderId))?.session.completed===false?'ineligible':problem ?? (!admitted ? "ineligible" : null),
  };
}
/** Reconciliation only. Never retries or performs a custody write. */
export async function readReceivingReceipt(
  requested: OrderActor,
  orderId: string,
  operationId: string,
) {
  if (
    !z.string().uuid().safeParse(orderId).success ||
    !z.string().uuid().safeParse(operationId).success
  )
    throw orderError("Invalid receipt identity", 400);
  const actor = await requireCustodyActor(requested, "shipment.view");
  const receipt = await prisma.orderCustodyAction.findFirst({
    where: {
      orderId,
      operationId,
      tenantId: actor.tenantId!,
      companyId: actor.companyId!,
    },
  });
  if (!receipt) return { result: null };
  if (!["intake", "receive"].includes(receipt.action))
    throw orderError("Receiving receipt required", 403);
  await authorizeCustodyRetry(prisma, actor, receipt);
  return { result: receipt.result };
}

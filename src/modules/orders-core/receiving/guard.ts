import { blockTripLegacy } from "../../linehaul-core/guard";
import type { Prisma } from "@prisma/client";
import { orderError, type OrderActor } from "../shared";
/** Schema-first compatibility: absence disables the new feature, never custody checks. */
export async function receivingInstalled(tx: Prisma.TransactionClient) {
  const r = await tx.$queryRaw<
    { installed: boolean }[]
  >`SELECT to_regclass('"WarehouseReceiptSession"') IS NOT NULL AND to_regclass('"WarehouseReceiptOfferParcel"') IS NOT NULL AND EXISTS(SELECT 1 FROM pg_trigger WHERE tgname='WarehouseIncident_history' AND NOT tgisinternal) AS installed`;
  return r?.[0]?.installed === true;
}
export async function blockLegacyReceiving(
  tx: Prisma.TransactionClient,
  a: Pick<OrderActor, "tenantId" | "companyId">,
  orderId: string,
) {
  await blockTripLegacy(tx,a,orderId);
  if (!(await receivingInstalled(tx))) return;
  const rows = await tx.$queryRaw<
    { blocked: boolean }[]
  >`SELECT EXISTS(SELECT 1 FROM "WarehouseReceiptSession" s WHERE s."orderId"=${orderId}::uuid AND s."tenantId"=${a.tenantId}::uuid AND s."companyId"=${a.companyId}::uuid AND NOT s.completed) OR EXISTS(SELECT 1 FROM "WarehouseIncident" i WHERE i."orderId"=${orderId}::uuid AND i."tenantId"=${a.tenantId}::uuid AND i."companyId"=${a.companyId}::uuid AND i."dispatchHold") AS blocked`;
  if (rows[0]?.blocked)
    throw orderError(
      "Parcel receiving or an incident hold requires the current parcel workflow. Whole-order acceptance, cancellation and dispatch are unavailable.",
      409,
    );
}

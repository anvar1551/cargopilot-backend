import type { Prisma } from "@prisma/client";
import type { OrderActor } from "../orders-core/shared";
import { orderError } from "../orders-core/shared";
import {assertNoLegacyPackedMutation} from "../warehouse-handling/guard";
export async function parcelLinehaulInstalled(tx: Prisma.TransactionClient) {
  const r = await tx.$queryRaw<
    { installed: boolean }[]
  >`SELECT to_regclass('"LinehaulManifestParcel"') IS NOT NULL AND EXISTS(SELECT 1 FROM pg_attribute WHERE attrelid=to_regclass('"WarehouseReceiptOffer"') AND attname='kind' AND NOT attisdropped) AS installed`;
  return r[0]?.installed === true;
}
export async function blockTripLegacy(
  tx: Prisma.TransactionClient,
  a: Pick<OrderActor, "tenantId" | "companyId">,
  orderId: string,
) {
  await assertNoLegacyPackedMutation(tx,a,orderId);
  if (!(await parcelLinehaulInstalled(tx))) return;
  const rows = await tx.$queryRaw<
    { blocked: boolean }[]
  >`SELECT EXISTS(SELECT 1 FROM "LinehaulManifestParcel" WHERE "tenantId"=${a.tenantId}::uuid AND "companyId"=${a.companyId}::uuid AND "orderId"=${orderId}::uuid AND "publishedAt" IS NOT NULL AND "allocationClosedAt" IS NULL AND "removedAt" IS NULL) AS blocked`;
  if (rows[0]?.blocked)
    throw orderError(
      "This order has a published internal trip. Use the current exact-parcel trip workflow; whole-order changes are unavailable.",
      409,
    );
}

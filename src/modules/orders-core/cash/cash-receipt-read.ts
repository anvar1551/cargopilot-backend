import { Prisma } from '@prisma/client';

/** Call only after current restricted-cash visibility has admitted this exact order in the same transaction. */
export async function readCashReceiptTrail(tx: Prisma.TransactionClient, context: { tenantId: string; companyId: string; legalEntityId: string }, orderId: string) {
  const rows = await tx.$queryRaw<{ operationId: string; action: string; occurredAt: Date; actorName: string | null; amount: string; currency: string; warehouseName: string | null; recipientName: string | null }[]>`
    SELECT r."operationId", r.action, r."createdAt" AS "occurredAt", actor.name AS "actorName",
      r.result->>'amount' AS amount, r.result->>'currency' AS currency,
      warehouse.name AS "warehouseName", recipient.name AS "recipientName"
    FROM "RestrictedCashReceipt" r
    JOIN "User" actor ON actor.id=r."actorUserId"
    LEFT JOIN "RestrictedCashTransferOffer" offer ON offer.id=r."transferOfferId" AND offer."tenantId"=r."tenantId" AND offer."companyId"=r."companyId" AND offer."legalEntityId"=r."legalEntityId"
    LEFT JOIN "User" recipient ON recipient.id=offer."recipientUserId"
    LEFT JOIN "Warehouse" warehouse ON warehouse.id=COALESCE(offer."recipientWarehouseId",(r.result->>'holderWarehouseId')::uuid,(r.result->>'sourceWarehouseId')::uuid) AND warehouse."tenantId"=r."tenantId"
    WHERE r."tenantId"=${context.tenantId}::uuid AND r."companyId"=${context.companyId}::uuid AND r."legalEntityId"=${context.legalEntityId}::uuid AND r."orderId"=${orderId}::uuid
    ORDER BY r."createdAt" DESC, r."operationId" DESC LIMIT 21`;
  return { items: rows.slice(0,20).reverse().map(row => ({
    operationId: row.operationId, action: row.action, occurredAt: row.occurredAt.toISOString(),
    actorName: row.actorName, amount: row.amount, currency: row.currency,
    warehouseName: row.warehouseName, recipientName: row.recipientName,
  })), hasMore: rows.length > 20 };
}

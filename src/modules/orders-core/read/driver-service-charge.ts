import { Prisma } from "@prisma/client";
import {
  currentServiceObligation,
  serviceInstruction,
} from "../../pricing-core/repo/service-cash-basis";

/** Minimal obligation evidence for an already authorized exact driver-work order.
 * No supplement is granted by this projection. Cash preflight/execution still require it. */
export async function driverServiceCharge(
  tx: Prisma.TransactionClient,
  orderId: string,
  context: { tenantId: string; companyId: string },
) {
  const instruction = await serviceInstruction(tx, orderId);
  if (
    !instruction ||
    instruction.tenantId !== context.tenantId ||
    instruction.companyId !== context.companyId
  )
    return {
      state: "not-configured" as const,
      amount: null,
      currency: null,
      collectionParty: null,
      payerName: null,
    };
  const b = await currentServiceObligation(tx, orderId);
  if (
    !b ||
    b.tenantId !== context.tenantId ||
    b.companyId !== context.companyId ||
    b.instructionId !== instruction.id
  )
    return {
      state: "not-configured" as const,
      amount: null,
      currency: null,
      collectionParty: instruction.collectionParty,
      payerName: null,
    };
  const payer = await tx.customerEntity.findFirst({
    where: { id: b.payerCustomerEntityId, tenantId: context.tenantId },
    select: { name: true, companyName: true },
  });
  const rows = await tx.$queryRaw<
    Array<{ amount: string; currency: string; status: string }>
  >`SELECT s.amount::text, s.currency, c.status::text
    FROM "RestrictedCashState" s JOIN "CashCollection" c ON c.id=s."collectionId"
    JOIN "CashCustodyOperation" r ON r."eventId"=s."eventId" AND r."collectionId"=s."collectionId"
      AND r."tenantId"=s."tenantId" AND r."companyId"=s."companyId" AND r.amount=s.amount AND r.currency=s.currency
    WHERE s."orderId"=${orderId}::uuid AND s."tenantId"=${context.tenantId}::uuid AND s."companyId"=${context.companyId}::uuid
      AND s."priceApprovalId"=${b.priceApprovalId}::uuid AND s."collectionId"=${b.collectionId}::uuid
      AND s."legalEntityId"=${b.legalEntityId}::uuid AND s.kind='service_charge' AND c.status IN ('held','settled')`;
  const amount = new Prisma.Decimal(b.amount);
  const collected = rows.some(
    (r) => r.currency === b.currency && amount.eq(r.amount),
  );
  return {
    state: amount.isZero()
      ? ("no-collection-required" as const)
      : collected
        ? ("collected" as const)
        : ("collection-due" as const),
    amount: amount.toString(),
    currency: b.currency,
    collectionParty: instruction.collectionParty,
    payerName: payer?.companyName || payer?.name || null,
  };
}

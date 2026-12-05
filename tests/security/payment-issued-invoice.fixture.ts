import { randomUUID } from "crypto";
import type { InvoiceStatus, Order, PrismaClient } from "@prisma/client";

/** Synthetic billing graph. All ownership, money and receipt constraints remain installed. */
export async function paymentInvoiceFixture(db: PrismaClient, order: Order, options: {
  billing?: boolean; receipt?: boolean; status?: InvoiceStatus;
} = {}) {
  const tenantId = order.tenantId!;
  const companyId = order.ownerOrgId!;
  const membership = await db.companyMembership.findFirstOrThrow({ where: { tenantId, companyId } });
  const actor = { actorUserId: membership.userId, companyMembershipId: membership.id, tenantMembershipId: membership.tenantMembershipId! };
  const action = () => ({ ...actor, operationId: randomUUID(), intentHash: "a".repeat(64), reason: "Synthetic payment fixture" });
  const money = { currency: "USD", total: "1200.25" };
  const base = { tenantId, companyId, orderId: order.id, customerId: order.customerId, customerEntityId: order.customerEntityId,
    invoiceNumber: randomUUID(), amount: money.total, currency: money.currency, status: options.status ?? "issued",
    issuedAt: new Date("2026-01-01"), issuedByUserId: membership.userId };
  if (options.billing === false) return { invoice: await db.invoice.create({ data: base }), issuance: null };
  return db.$transaction(async tx => {
    const entity = await tx.financeLegalEntity.findUniqueOrThrow({ where: { companyId } });
    const owner = { tenantId, companyId, legalEntityId: entity.id };
    const payer = await tx.customerEntity.create({ data: { tenantId, name: "Synthetic payment payer" } });
    const billTo = await tx.orderBillTo.create({ data: { ...owner, ...action(), orderId: order.id,
      payerCustomerEntityId: payer.id, evidence: "Synthetic payment fixture" } });
    await tx.$queryRaw`SELECT id FROM public."FinanceLegalEntity" WHERE id = ${entity.id}::uuid FOR UPDATE`;
    const revisions = await tx.billingPolicyVersion.aggregate({ where: { legalEntityId: entity.id, currency: money.currency }, _max: { revision: true } });
    const policy = await tx.billingPolicyVersion.create({ data: { ...owner, ...action(), currency: money.currency,
      revision: (revisions._max.revision ?? 0) + 1, content: {}, contentHash: "b".repeat(64) } });
    const plan = await tx.tariffPlan.create({ data: { tenantId, companyId, name: "Synthetic payment tariff",
      serviceType: "DOOR_TO_DOOR", currency: money.currency } });
    const version = await tx.tariffConfigurationVersion.create({ data: { tenantId, companyId, planId: plan.id, ...actor,
      operationId: randomUUID(), sourceGeneration: 0, contentSha256: "c".repeat(64), intentSha256: "d".repeat(64),
      content: {}, reason: "Synthetic payment fixture" } });
    const price = { ...owner, ...money, orderId: order.id, billToId: billTo.id, payerCustomerEntityId: payer.id,
      policyVersionId: policy.id, kind: "standard" };
    const snapshot = await tx.orderPriceSnapshot.create({ data: { ...price, ...action(), tariffVersionId: version.id,
      tariffPlanId: plan.id, content: {}, contentHash: "e".repeat(64) } });
    const approval = await tx.orderPriceApproval.create({ data: { ...price, ...action(), snapshotId: snapshot.id,
      makerUserId: membership.userId } });
    const invoice = await tx.invoice.create({ data: { ...base, billingLegalEntityId: entity.id,
      billingPolicyVersionId: policy.id, billingPriceApprovalId: approval.snapshotId,
      billingOrderBillToId: billTo.id, billingPayerCustomerEntityId: payer.id } });
    const issuance = options.receipt === false ? null : await tx.invoiceIssuanceReceipt.create({ data: {
      ...owner, ...money, ...action(), orderId: order.id, invoiceId: invoice.id, priceApprovalId: approval.snapshotId,
    } });
    return { invoice, issuance };
  });
}

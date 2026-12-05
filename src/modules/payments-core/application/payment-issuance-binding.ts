import type { Invoice, Prisma } from "@prisma/client";

type BillingInvoice = Pick<Invoice, "id" | "orderId" | "tenantId" | "companyId" |
  "billingLegalEntityId" | "billingPriceApprovalId" | "amount" | "currency">;

export async function findPaymentIssuanceReceipt(
  tx: Prisma.TransactionClient, invoice: BillingInvoice, legalEntityId: string, receiptId?: string,
) {
  if (!invoice.billingPriceApprovalId || invoice.billingLegalEntityId !== legalEntityId) return null;
  const receipt = await tx.invoiceIssuanceReceipt.findUnique({
    where: receiptId === undefined ? { invoiceId: invoice.id } : { id: receiptId },
    select: { id: true, invoiceId: true, orderId: true, tenantId: true, companyId: true,
      legalEntityId: true, priceApprovalId: true, total: true, currency: true },
  });
  if (!receipt || (receiptId !== undefined && receipt.id !== receiptId) ||
      receipt.invoiceId !== invoice.id || receipt.orderId !== invoice.orderId ||
      receipt.tenantId !== invoice.tenantId || receipt.companyId !== invoice.companyId ||
      receipt.legalEntityId !== legalEntityId || receipt.priceApprovalId !== invoice.billingPriceApprovalId ||
      receipt.currency !== invoice.currency || !receipt.total.eq(invoice.amount)) return null;
  return receipt;
}

export const PAYMENT_RECONCILIATION_REQUIRED = "PAYMENT_RECONCILIATION_REQUIRED";

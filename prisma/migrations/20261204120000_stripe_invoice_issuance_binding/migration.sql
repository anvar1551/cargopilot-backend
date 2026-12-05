-- Legacy reservations stay unbound. The existing receipt FK pins the invoice's accepted price, amount and currency.
ALTER TABLE public."PaymentIntent" ADD COLUMN "reservationIssuanceReceiptId" uuid;
ALTER TABLE public."PaymentIntent" ADD CONSTRAINT "PaymentReservation_issuance_receipt_fk"
 FOREIGN KEY ("reservationIssuanceReceiptId","reservationTenantId","companyId","reservationLegalEntityId","orderId","reservationInvoiceId")
 REFERENCES public."InvoiceIssuanceReceipt"(id,"tenantId","companyId","legalEntityId","orderId","invoiceId")
 ON UPDATE RESTRICT ON DELETE RESTRICT;
ALTER TABLE public."PaymentIntent" ADD CONSTRAINT "PaymentReservation_issuance_receipt_context_check"
 CHECK ("reservationIssuanceReceiptId" IS NULL OR (provider = 'STRIPE' AND "reservationAcceptedAt" IS NOT NULL));
CREATE INDEX "PaymentReservation_issuance_receipt_idx" ON public."PaymentIntent" ("reservationIssuanceReceiptId");
CREATE INDEX "PaymentWebhookEvent_intent_status_idx" ON public."PaymentWebhookEvent" ("paymentIntentId", "processStatus");

CREATE FUNCTION public.cp_payment_issuance_reservation_guard() RETURNS trigger
 LANGUAGE plpgsql SET search_path = pg_catalog AS $$
BEGIN
 IF TG_OP = 'UPDATE' THEN
  IF OLD."reservationIssuanceReceiptId" IS DISTINCT FROM NEW."reservationIssuanceReceiptId" THEN
   RAISE EXCEPTION 'Payment issuance binding cannot be reassigned or backfilled';
  END IF;
 ELSIF NEW.provider = 'STRIPE' AND NEW."reservationAcceptedAt" IS NOT NULL THEN
  IF NOT EXISTS (
   SELECT 1 FROM public."InvoiceIssuanceReceipt" receipt
   WHERE receipt.id = NEW."reservationIssuanceReceiptId"
    AND receipt.currency = NEW.currency
    AND receipt.total * 100 = NEW."amountMinor"
  ) THEN
   RAISE EXCEPTION 'Exact issuance receipt required for Stripe reservation';
  END IF;
 END IF;
 RETURN NEW;
END $$;
CREATE TRIGGER "PaymentReservation_issuance_guard" BEFORE INSERT OR UPDATE OF "reservationIssuanceReceiptId" ON public."PaymentIntent"
 FOR EACH ROW EXECUTE FUNCTION public.cp_payment_issuance_reservation_guard();

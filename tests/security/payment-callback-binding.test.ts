import { Prisma } from "@prisma/client";
import { acceptPaymentWebhook } from "../../src/modules/payments-core/application/payment-webhook";
import { invoicePaymentAuthorityDigest } from "../../src/modules/payments-core/application/payment-creation";
import { database as db } from "./fixtures";
const date = new Date("2026-01-01"), config:any={id:"config",companyId:"company",provider:"STRIPE",environment:"TEST",isEnabled:true,updatedAt:date,serviceId:"synthetic",accountId:null};
let source:any,order:any,invoice:any,entity:any,event:any,issuance:any;
const verify=jest.fn(),resolve=jest.fn((c:any)=>({...c,secretPlain:"synthetic"}));
const request=()=>({provider:"STRIPE" as const,body:{tenantId:"ignored"},headers:{authorization:"sensitive-canary"},rawBody:Buffer.from(JSON.stringify(event))});
const call=()=>acceptPaymentWebhook(request(),{db,resolve,adapter:()=>({verifyWebhook:verify})}as any);
beforeEach(()=>{jest.clearAllMocks();order={id:"order",tenantId:"tenant",ownerOrgId:"company",customerEntityId:null,status:"pending",paymentType:"CARD",paymentState:"UNPAID",serviceCharge:0,_count:{cashCollections:0}};invoice={id:"invoice",tenantId:"tenant",companyId:"company",orderId:"order",customerEntityId:null,amount:new Prisma.Decimal("1200.25"),currency:"USD",issuedAt:date,issuedByUserId:"issuer",status:"issued",billingLegalEntityId:"entity",billingPriceApprovalId:"price"};entity={id:"entity",tenantId:"tenant",companyId:"company",isActive:true};source={id:"intent",companyId:"company",orderId:"order",provider:"STRIPE",environment:"TEST",providerConfigId:"config",providerConfig:{...config},amountMinor:120025n,currency:"USD",status:"REQUIRES_ACTION",providerInvoiceId:"cs_owned",providerPaymentId:null,metadataJson:{invoiceId:"invoice",legalEntityId:"entity",phase0bAuthorityDigest:invoicePaymentAuthorityDigest({companyId:"company",orderId:"order",invoiceId:"invoice",legalEntityId:"entity",issuanceReceiptId:"issuance",amountMinor:120025n,currency:"USD",issuedAt:date})}};
 issuance={id:"issuance",invoiceId:invoice.id,tenantId:invoice.tenantId,companyId:invoice.companyId,orderId:invoice.orderId,
  legalEntityId:entity.id,priceApprovalId:invoice.billingPriceApprovalId,total:invoice.amount,currency:invoice.currency};
 db.invoiceIssuanceReceipt.findUnique.mockReset().mockImplementation(async()=>issuance);
 Object.assign(source,{reservationIssuanceReceiptId:issuance.id,reservationTenantId:invoice.tenantId,reservationInvoiceId:invoice.id,reservationLegalEntityId:entity.id,reservationAcceptedAt:new Date(),reservationIssuedAt:date,reservationRequestHash:"a".repeat(64),reservationAuthorityHash:source.metadataJson.phase0bAuthorityDigest});
 event={id:"evt_owned",type:"checkout.session.completed",livemode:false,data:{object:{id:"cs_owned",status:"complete",payment_status:"paid",payment_intent:"pi_owned",amount_total:120025,currency:"usd",metadata:{paymentIntentId:"intent",companyId:"company",orderId:"order"}}}};
 db.paymentIntent.findMany.mockReset().mockImplementation(async()=>[source]);db.paymentIntent.findUnique.mockReset().mockImplementation(async()=>source);db.organization.findFirst.mockReset().mockResolvedValue({tenantId:"tenant"});db.order.findFirst.mockReset().mockImplementation(async()=>order);db.invoice.findUnique.mockReset().mockImplementation(async()=>invoice);db.financeLegalEntity.findUnique.mockReset().mockImplementation(async()=>entity);
 db.paymentIntent.update.mockReset().mockResolvedValue({});db.paymentAttempt.create.mockReset().mockResolvedValue({});db.paymentLedgerEntry.create.mockReset().mockResolvedValue({});db.paymentWebhookEvent.findUnique.mockReset().mockResolvedValue(null);db.paymentWebhookEvent.findFirst.mockReset().mockResolvedValue(null);db.paymentWebhookEvent.create.mockReset().mockResolvedValue({id:"receipt"});db.order.updateMany.mockReset().mockResolvedValue({count:1});db.$transaction.mockReset().mockImplementation(async(work:any)=>work(db));db.$queryRaw.mockReset().mockResolvedValue([{id:"order"}]);db.$executeRaw.mockReset().mockResolvedValue(0);verify.mockReset().mockImplementation(async()=>({isValid:true,rawEvent:event}));});
function noWrites(){for(const model of ["paymentIntent","order","paymentLedgerEntry","paymentAttempt","paymentWebhookEvent","cashCollection","cashCollectionEvent","analyticsDomainEventOutbox","financeAuditEvent","supportTicket"])for(const method of ["create","update","updateMany","upsert"])expect(db[model][method]).not.toHaveBeenCalled();}
it("accepts only verified stored-booking exact money; commits before returning minimal confirmation",async()=>{await expect(call()).resolves.toMatchObject({ok:true,eventId:"evt_owned",duplicate:false});expect(verify.mock.calls[0][0].body).toEqual(event);expect(verify.mock.calls[0][0].rawBody).toEqual(request().rawBody);expect(db.paymentIntent.findMany.mock.calls[0][0]).toMatchObject({take:2,where:{provider:"STRIPE",providerInvoiceId:"cs_owned"}});expect(db.order.updateMany.mock.calls[0][0]).toMatchObject({where:{id:"order",tenantId:"tenant",ownerOrgId:"company",paymentState:"UNPAID"},data:{paymentState:"PAID"}});expect(db.paymentLedgerEntry.create.mock.calls[0][0].data).toMatchObject({amountMinor:120025n,currency:"USD",reference:"receipt"});const receipt=db.paymentWebhookEvent.create.mock.calls[0][0].data;expect(receipt.idempotencyKey).toBe("config:evt_owned");expect(JSON.stringify(receipt)).not.toContain("sensitive-canary");expect(receipt.payloadJson).not.toHaveProperty("data");expect(db.cashCollection.create).not.toHaveBeenCalled();expect(db.analyticsDomainEventOutbox.create).not.toHaveBeenCalled();});
it.each(["signature","ambiguity","missing","company","tenant","paid","metadata","environment","account","cash","unknownCash","custody","legacy","cancelled"])("rejects %s without business mutations/effects",async kind=>{const value=event.data.object;if(kind==="signature")verify.mockResolvedValue({isValid:false});if(kind==="ambiguity")db.paymentIntent.findMany.mockResolvedValue([source,source]);if(kind==="missing")db.paymentIntent.findMany.mockResolvedValue([]);if(kind==="company")source.providerConfig.companyId="foreign";if(kind==="tenant")db.organization.findFirst.mockResolvedValue(null);if(kind==="paid")value.payment_status="unpaid";if(kind==="metadata")value.metadata.orderId="foreign";if(kind==="environment")event.livemode=true;if(kind==="account")event.account="acct_foreign";if(kind==="cash")order.serviceCharge=1;if(kind==="unknownCash")order.serviceCharge=null;if(kind==="custody")order._count.cashCollections=1;if(kind==="legacy"){source.status="SUCCEEDED";order.paymentState="PAID";}if(kind==="cancelled")order.status="cancelled";await expect(call()).rejects.toMatchObject({statusCode:kind==="signature"?403:409});noWrites();});
it("missing raw body and unsupported provider never select/decrypt credentials",async()=>{await expect(acceptPaymentWebhook({...request(),rawBody:undefined},{db,resolve,adapter:()=>({verifyWebhook:verify})}as any)).rejects.toMatchObject({statusCode:400});await expect(acceptPaymentWebhook({...request(),provider:"PAYME"},{db,resolve,adapter:()=>({verifyWebhook:verify})}as any)).rejects.toMatchObject({code:"PAYMENT_PROVIDER_TRANSACTION_BINDING_REQUIRED"});expect(resolve).not.toHaveBeenCalled();expect(verify).not.toHaveBeenCalled();noWrites();});
it("matching duplicate still reloads eligibility but never writes a second result",async()=>{await call();const payload=db.paymentWebhookEvent.create.mock.calls[0][0].data.payloadJson;jest.clearAllMocks();db.paymentWebhookEvent.findUnique.mockResolvedValue({id:"receipt",companyId:"company",paymentIntentId:"intent",signatureValid:true,processStatus:"PROCESSED",payloadJson:payload});await expect(call()).resolves.toMatchObject({duplicate:true});noWrites();expect(db.organization.findFirst).toHaveBeenCalledTimes(2);});
it("conflicting event reuse never overwrites the first receipt",async()=>{db.paymentWebhookEvent.findUnique.mockResolvedValue({id:"receipt",companyId:"company",paymentIntentId:"intent",signatureValid:true,processStatus:"PROCESSED",payloadJson:{fingerprint:"different"}});await expect(call()).rejects.toMatchObject({code:"PAYMENT_EVENT_ID_CONFLICT"});noWrites();});
it("changed configuration after verification rejects before effects",async()=>{db.paymentIntent.findUnique.mockImplementation(async()=>({...source,providerConfig:{...config,serviceId:"changed"}}));await expect(call()).rejects.toMatchObject({code:"PAYMENT_CURRENT_BINDING_CONFLICT"});noWrites();});
it("database failure never acknowledges uncommitted processing",async()=>{db.$transaction.mockRejectedValue(new Error("synthetic database failure"));await expect(call()).rejects.toThrow("synthetic database failure");noWrites();});
it("a competing durable event key is a conflict, never immediate replay",async()=>{db.$transaction.mockImplementationOnce(async(work:any)=>work(db)).mockRejectedValueOnce({code:"P2002"});await expect(call()).rejects.toMatchObject({statusCode:409,code:"PAYMENT_EVENT_ID_CONFLICT"});expect(db.$transaction).toHaveBeenCalledTimes(2);noWrites();});
it("a terminal failure never regresses into paid without accepted recovery",async()=>{source.status="FAILED";order.paymentState="FAILED";await expect(call()).rejects.toMatchObject({code:"PAYMENT_TRANSITION_CONFLICT"});noWrites();});
it("capacity is fail-fast before database resolution and retains slots for pending underlying work",async()=>{
  let release!:()=>void;const pending=new Promise<void>(done=>{release=done;});
  const lazy=jest.fn(()=>db);
  db.$transaction.mockImplementation(async()=>{await pending;throw Error("synthetic deferred rejection");});
  const active=Array.from({length:8},()=>acceptPaymentWebhook(request(),{db:lazy,resolve,adapter:()=>({verifyWebhook:verify})}as any));
  const settling=Promise.allSettled(active);
  try{
    await expect(acceptPaymentWebhook(request(),{db:lazy,resolve,adapter:()=>({verifyWebhook:verify})}as any)).rejects.toMatchObject({statusCode:503,code:"PAYMENT_CALLBACK_CAPACITY"});
    expect(lazy).toHaveBeenCalledTimes(8);expect(db.$transaction).toHaveBeenCalledTimes(8);
    await Promise.resolve();
    await expect(call()).rejects.toMatchObject({code:"PAYMENT_CALLBACK_CAPACITY"});
    expect(verify).not.toHaveBeenCalled();noWrites();
  }finally{release();await settling;}
  db.$transaction.mockImplementation(async(work:any)=>work(db));
  await expect(call()).resolves.toMatchObject({ok:true});
});
it("preflight is read-only with database deadlines before signature work",async()=>{
  await call();
  expect(db.$transaction.mock.calls.map((call:any)=>call[1])).toEqual([{maxWait:2000,timeout:5000},{maxWait:2000,timeout:10000}]);
  const settings=db.$executeRaw.mock.calls.map((call:any)=>call[0].join(""));
  expect(settings.slice(0,3)).toEqual(["SET TRANSACTION READ ONLY","SET LOCAL statement_timeout = '3s'","SET LOCAL lock_timeout = '1s'"]);
});

function expectReconciliationOnly(reason: string) {
  expect(db.paymentWebhookEvent.create).toHaveBeenCalledTimes(1);
  expect(db.paymentWebhookEvent.create.mock.calls[0][0].data).toMatchObject({
    signatureValid: true, processStatus: "FAILED", errorMessage: "PAYMENT_RECONCILIATION_REQUIRED",
    payloadJson: { providerPaymentId: "pi_owned", reason },
  });
  db.paymentWebhookEvent.create.mockClear();
  noWrites();
}

it.each(["reservationAcceptedAt", "reservationTenantId", "reservationInvoiceId", "reservationIssuanceReceiptId",
  "reservationLegalEntityId", "reservationAuthorityHash", "reservationRequestHash", "reservationIssuedAt"])(
  "verified callback with an incomplete %s records reconciliation only", async field => {
    source[field] = null;
    await expect(call()).resolves.toMatchObject({ reconciliationRequired: true });
    expectReconciliationOnly("invoice_issuance_binding");
  },
);

it.each(["invoiceId", "tenantId", "companyId", "orderId", "legalEntityId", "priceApprovalId", "total", "currency"])(
  "verified callback with mismatched receipt %s records reconciliation only", async field => {
    issuance[field] = field === "total" ? new Prisma.Decimal(1) : "mismatch";
    await expect(call()).resolves.toMatchObject({ reconciliationRequired: true });
    expect(db.invoiceIssuanceReceipt.findUnique).toHaveBeenCalledWith(expect.objectContaining({ where: { id: "issuance" } }));
    expectReconciliationOnly("invoice_issuance_binding");
  },
);

it.each(["amount_total", "currency"])("verified provider %s mismatch retains reference without settling", async field => {
  event.data.object[field] = field === "amount_total" ? 1 : "uzs";
  await expect(call()).resolves.toMatchObject({ reconciliationRequired: true });
  expectReconciliationOnly("provider_payment_mismatch");
});

it("invalid signatures cannot quarantine an unbound reservation", async () => {
  source.reservationIssuanceReceiptId = null;
  verify.mockResolvedValue({ isValid: false });
  await expect(call()).rejects.toMatchObject({ statusCode: 403 });
  noWrites();
});

it.each([
  { received: 120025, currency: "usd", matches: true },
  { received: 120024, currency: "usd", matches: false },
  { received: 120025, currency: "uzs", matches: false },
])("checks actual received money for a payment_intent.succeeded event (%j)", async ({ received, currency, matches }) => {
  source.providerPaymentId = "pi_owned";
  event.type = "payment_intent.succeeded";
  event.data.object = { id: "pi_owned", status: "succeeded", amount: 120025, amount_received: received, currency };
  const result = await call();
  if (matches) {
    expect(result.reconciliationRequired).toBeUndefined();
    expect(db.paymentLedgerEntry.create).toHaveBeenCalledTimes(1);
  } else {
    expect(result.reconciliationRequired).toBe(true);
    expectReconciliationOnly("provider_payment_mismatch");
  }
});

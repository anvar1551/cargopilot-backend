import { paymentInvoiceFixture } from "./payment-issued-invoice.fixture";
import { Pool } from "pg";
import { createPaymentCallbackDatabase } from "../../src/modules/payments-core/application/callback-database";

import Stripe from "stripe";
import { randomUUID } from "crypto";
import { createTenantDemoFixture } from "../../src/modules/tenancy/demo-fixtures";
import { persistTenantDemoFixture } from "../tenancy/postgres-fixture.persistence";
import { acceptPaymentWebhook } from "../../src/modules/payments-core/application/payment-webhook";
import { invoicePaymentAuthorityDigest } from "../../src/modules/payments-core/application/payment-creation";
import { StripeProviderAdapter } from "../../src/modules/payments-core/infrastructure/providers/stripeAdapter";
const url=process.env.CARGOPILOT_WORKER_TEST_DATABASE_URL,run=process.env.CARGOPILOT_WORKER_RUN_ID;
if(!url||!run||!/^[a-f0-9]{12}$/.test(run))throw Error("Disposable run required");
const target=new URL(url);if(target.hostname!=="127.0.0.1"||target.username!=="cp_worker_it"||target.pathname!==`/cp_worker_${run}`)throw Error("Refusing existing database");
const pool=new Pool({connectionString:url,max:2,connectionTimeoutMillis:3000,options:"-c statement_timeout=5000"});
const bounded=createPaymentCallbackDatabase(url),db=bounded.db;
const fixture=createTenantDemoFixture(),sdk=new Stripe("sk_test_synthetic_not_real"),adapter=new StripeProviderAdapter();
beforeAll(async()=>{const marker=(await pool.query('SELECT "runId" FROM "_CPDisposableRun"')).rows;if(marker.length!==1||marker[0].runId!==run)throw Error("Disposable ownership mismatch");const client=await pool.connect();try{await client.query("BEGIN");if(!await db.tenant.findUnique({where:{id:fixture.tenants[0].id}}))await persistTenantDemoFixture(client,fixture);await client.query("COMMIT");}finally{await client.query("ROLLBACK");client.release();}for(const company of fixture.financeLegalEntities)await db.paymentProviderConfig.upsert({where:{companyId_provider_environment:{companyId:company.companyId,provider:"STRIPE",environment:"TEST"}},update:{serviceId:"whsec_synthetic"},create:{companyId:company.companyId,provider:"STRIPE",environment:"TEST",serviceId:"whsec_synthetic",secretEncrypted:"synthetic",secretMasked:"synthetic",callbackPath:"/synthetic"}});});
afterAll(async()=>{await bounded.close();await pool.end();});
it("callback lookup indexes preserve non-unique external-reference admission and are planner eligible",async()=>{
  const catalog=await pool.query(`SELECT indexrelid::regclass::text AS name, indisvalid, indisunique,
    pg_get_indexdef(indexrelid) AS definition FROM pg_index WHERE indexrelid IN
    ('"PaymentIntent_provider_booking_idx"'::regclass,'"PaymentIntent_provider_payment_idx"'::regclass)`);
  expect(catalog.rows).toHaveLength(2);
  const source=await accepted();
  const client=await pool.connect();
  try {
    await client.query("BEGIN");
    // A bounded synthetic distribution makes the complete reference selective.
    // Empty-table planner ties do not establish usefulness of either full predicate.
    await client.query(`INSERT INTO "PaymentIntent" (id,"companyId","orderId",provider,"providerConfigId",environment,
      "amountMinor",currency,status,"providerInvoiceId","providerPaymentId","idempotencyKey","updatedAt")
      SELECT public.uuid_generate_v7(),$1,$2,'STRIPE',$3,'TEST',120025,'USD','PENDING',
        'cs_index_'||n,'pi_index_'||n,'index_fixture_'||n,now() FROM generate_series(1,2000) AS n`,
      [source.company.companyId,source.order.id,source.config.id]);
    await client.query('ANALYZE "PaymentIntent"');
    // Forced planner setting proves eligibility only, not a production cost/latency claim.
    await client.query("SET LOCAL enable_seqscan = off");
    for(const [field,index] of [["providerInvoiceId","PaymentIntent_provider_booking_idx"],["providerPaymentId","PaymentIntent_provider_payment_idx"]]){
      const row=catalog.rows.find(row=>row.name.includes(index));
      expect(row).toMatchObject({indisvalid:true,indisunique:false});
      expect(row.definition).toContain(`USING btree (provider, "${field}")`);
      const plan=await client.query(`EXPLAIN (FORMAT JSON) SELECT id FROM "PaymentIntent" WHERE provider='STRIPE' AND "${field}"=$1 LIMIT 2`,["synthetic-booking"]);
      expect(JSON.stringify(plan.rows)).toContain(index);
      expect(JSON.stringify(plan.rows)).toContain(field);
    }
  }finally{await client.query("ROLLBACK");client.release();}
});
it("callback lookup indexes do not authorize ambiguous shared external references",async()=>{
  const first=await accepted(),second=await accepted();
  await db.paymentIntent.update({where:{id:second.intent.id},data:{providerInvoiceId:first.intent.providerInvoiceId,
    providerPaymentId:"pi_shared_index_fixture"}});
  await db.paymentIntent.update({where:{id:first.intent.id},data:{providerPaymentId:"pi_shared_index_fixture"}});
  const before=await snapshot();
  await expect(acceptPaymentWebhook(request(first.event),deps())).rejects.toMatchObject({code:"PAYMENT_BOOKING_AMBIGUOUS"});
  const event={...first.event,type:"payment_intent.succeeded",data:{object:{id:"pi_shared_index_fixture"}}};
  await expect(acceptPaymentWebhook(request(event),deps())).rejects.toMatchObject({code:"PAYMENT_BOOKING_AMBIGUOUS"});
  expect(await snapshot()).toEqual(before);
});
async function accepted(company=fixture.financeLegalEntities[0], legacy = false){
  const order=await db.order.create({data:{tenantId:company.tenantId,ownerOrgId:company.companyId,orderNumber:randomUUID(),customerId:fixture.users[0].id,pickupAddress:"Synthetic",dropoffAddress:"Synthetic",paymentType:"CARD",paymentState:"PENDING",serviceCharge:0}});
  const { invoice, issuance } = await paymentInvoiceFixture(db, order, legacy ? { billing: false, status: "paid" } : {});
  const config = await db.paymentProviderConfig.findFirstOrThrow({ where: { companyId: company.companyId } });
  const authorityHash = issuance && invoicePaymentAuthorityDigest({ companyId: company.companyId, orderId: order.id,
    invoiceId: invoice.id, legalEntityId: company.id, issuanceReceiptId: issuance.id, amountMinor: 120025n,
    currency: "USD", issuedAt: invoice.issuedAt! });
  const intent = await db.paymentIntent.create({ data: {
    companyId: company.companyId, orderId: order.id, provider: "STRIPE", providerConfigId: config.id,
    environment: "TEST", amountMinor: 120025n, currency: "USD", idempotencyKey: randomUUID(),
    status: legacy ? "SUCCEEDED" : "REQUIRES_ACTION", providerInvoiceId: "cs_" + randomUUID().replace(/-/g, ""),
    ...(issuance && { reservationTenantId: company.tenantId, reservationInvoiceId: invoice.id,
      reservationLegalEntityId: company.id, reservationIssuanceReceiptId: issuance.id,
      reservationAcceptedAt: new Date(), reservationIssuedAt: invoice.issuedAt, reservationRequestHash: "a".repeat(64),
      reservationAuthorityHash: authorityHash, metadataJson: { invoiceId: invoice.id, legalEntityId: company.id,
        phase0bAuthorityDigest: authorityHash } }),
  } });
  if (legacy) await db.order.update({ where: { id: order.id }, data: { paymentState: "PAID" } });
  const event:any={id:"evt_"+randomUUID().replace(/-/g,""),object:"event",type:"checkout.session.completed",livemode:false,data:{object:{id:intent.providerInvoiceId,object:"checkout.session",status:"complete",payment_status:"paid",payment_intent:"pi_"+randomUUID().replace(/-/g,""),amount_total:120025,currency:"usd",metadata:{paymentIntentId:intent.id,companyId:company.companyId,orderId:order.id}}}};
  return {company,order,invoice,intent,config,event};
}
function request(event:any){const rawBody=Buffer.from(JSON.stringify(event));return{provider:"STRIPE"as const,body:{companyId:"forged-unused"},rawBody,headers:{"stripe-signature":sdk.webhooks.generateTestHeaderString({payload:rawBody.toString(),secret:"whsec_synthetic"})}};}
const deps=(database:any=db)=>({db:database,adapter:()=>adapter,resolve:(config:any)=>({...config,secretPlain:"sk_test_synthetic_not_real"})});
async function snapshot(){return{orders:await db.order.findMany({orderBy:{id:"asc"}}),intents:await db.paymentIntent.findMany({orderBy:{id:"asc"}}),receipts:await db.paymentWebhookEvent.findMany({orderBy:{id:"asc"}}),attempts:await db.paymentAttempt.findMany({orderBy:{id:"asc"}}),ledger:await db.paymentLedgerEntry.findMany({orderBy:{id:"asc"}}),cash:await db.cashCollection.findMany({orderBy:{id:"asc"}}),cashEvents:await db.cashCollectionEvent.count(),audit:await db.financeAuditEvent.count(),outbox:await db.analyticsDomainEventOutbox.count(),financeOutbox:await db.financeDomainEventOutbox.count()};}
it("valid actual offline Stripe signatures confirm each tenant/company separately with exact ledger money",async()=>{for(const company of fixture.financeLegalEntities){const f=await accepted(company);await expect(acceptPaymentWebhook(request(f.event),deps())).resolves.toMatchObject({ok:true,duplicate:false});expect((await db.order.findUniqueOrThrow({where:{id:f.order.id}})).paymentState).toBe("PAID");const ledger=await db.paymentLedgerEntry.findMany({where:{paymentIntentId:f.intent.id}});expect(ledger).toHaveLength(1);expect(ledger[0]).toMatchObject({companyId:company.companyId,orderId:f.order.id,currency:"USD",amountMinor:120025n});}expect(await db.cashCollection.count()).toBe(0);expect(await db.analyticsDomainEventOutbox.count()).toBe(0);expect(await db.financeDomainEventOutbox.count()).toBe(0);});
it("concurrent identical delivery commits one receipt/attempt/ledger and returns one duplicate",async()=>{const f=await accepted(),r=request(f.event);const result=await Promise.all([acceptPaymentWebhook(r,deps()),acceptPaymentWebhook(r,deps())]);expect(result.filter(v=>v.duplicate)).toHaveLength(1);for(const model of [db.paymentWebhookEvent,db.paymentAttempt,db.paymentLedgerEntry])expect(await (model as any).count({where:{paymentIntentId:f.intent.id}})).toBe(1);expect((await db.paymentIntent.findUniqueOrThrow({where:{id:f.intent.id}})).status).toBe("SUCCEEDED");});
it("concurrent conflicting reuse across two bookings rolls the loser back",async()=>{const a=await accepted(),b=await accepted();b.event.id=a.event.id;const results=await Promise.allSettled([acceptPaymentWebhook(request(a.event),deps()),acceptPaymentWebhook(request(b.event),deps())]);expect(results.filter(r=>r.status==="fulfilled")).toHaveLength(1);expect((results.find(r=>r.status==="rejected")as PromiseRejectedResult).reason).toMatchObject({statusCode:409,code:"PAYMENT_EVENT_ID_CONFLICT"});const intents=[a.intent.id,b.intent.id];expect(await db.paymentWebhookEvent.count({where:{paymentIntentId:{in:intents}}})).toBe(1);expect(await db.paymentLedgerEntry.count({where:{paymentIntentId:{in:intents}}})).toBe(1);expect(await db.paymentAttempt.count({where:{paymentIntentId:{in:intents}}})).toBe(1);expect(await db.order.count({where:{id:{in:[a.order.id,b.order.id]},paymentState:"PAID"}})).toBe(1);});
it("different verified events for the same payment do not duplicate financial effects",async()=>{const f=await accepted();await acceptPaymentWebhook(request(f.event),deps());f.event.id="evt_"+randomUUID().replace(/-/g,"");await acceptPaymentWebhook(request(f.event),deps());expect(await db.paymentWebhookEvent.count({where:{paymentIntentId:f.intent.id}})).toBe(2);expect(await db.paymentAttempt.count({where:{paymentIntentId:f.intent.id}})).toBe(1);expect(await db.paymentLedgerEntry.count({where:{paymentIntentId:f.intent.id}})).toBe(1);});
it("forged authentication, unpaid events and foreign metadata cannot create evidence or business effects", async () => {
  const f = await accepted(), before = await snapshot();
  await expect(acceptPaymentWebhook({ ...request(f.event), headers: { "stripe-signature": "invalid" } }, deps()))
    .rejects.toMatchObject({ statusCode: 403 });
  for (const change of [{ payment_status: "unpaid" }, { metadata: { companyId: fixture.financeLegalEntities[1].companyId } },
    { metadata: { orderId: fixture.orders[2].id } }, { metadata: { paymentIntentId: randomUUID() } }]) {
    const event = { ...f.event, data: { object: { ...f.event.data.object, ...change } } };
    await expect(acceptPaymentWebhook(request(event), deps())).rejects.toMatchObject({ statusCode: 409 });
    expect(await snapshot()).toEqual(before);
  }
});
it("conflicting duplicate event cannot overwrite confirmation or change business state",async()=>{const f=await accepted();await acceptPaymentWebhook(request(f.event),deps());const before=await snapshot();const event={...f.event,data:{object:{...f.event.data.object,payment_intent:"pi_conflict"}}};await expect(acceptPaymentWebhook(request(event),deps())).rejects.toMatchObject({statusCode:409});expect(await snapshot()).toEqual(before);});
it("current suspended tenant or owner denies a matching retry without mutations",async()=>{const f=await accepted();await acceptPaymentWebhook(request(f.event),deps());await db.tenant.update({where:{id:f.company.tenantId!},data:{status:"suspended"}});const before=await snapshot();try{await expect(acceptPaymentWebhook(request(f.event),deps())).rejects.toMatchObject({statusCode:409});expect(await snapshot()).toEqual(before);}finally{await db.tenant.update({where:{id:f.company.tenantId!},data:{status:"active"}});}});
it("unsupported cash allocation and failed terminal state remain contained",async()=>{const f=await accepted();for(const data of [{serviceCharge:1},{serviceCharge:null},{serviceCharge:0,paymentState:"FAILED" as const}]){await db.order.update({where:{id:f.order.id},data});const before=await snapshot();await expect(acceptPaymentWebhook(request(f.event),deps())).rejects.toMatchObject({statusCode:409});expect(await snapshot()).toEqual(before);}});
it("injected failure after receipt and financial work rolls back every durable result",async()=>{const f=await accepted(),before=await snapshot();const failing=new Proxy(db,{get(target,property){if(property==="$transaction")return(work:any,options:any)=>target.$transaction(async tx=>{const result=await work(tx);if(options.timeout===10000)throw Error("synthetic-post-work-failure");return result;},options);const value=(target as any)[property];return typeof value==="function"?value.bind(target):value;}});await expect(acceptPaymentWebhook(request(f.event),deps(failing))).rejects.toThrow("synthetic-post-work-failure");expect(await snapshot()).toEqual(before);await expect(acceptPaymentWebhook(request(f.event),deps())).resolves.toMatchObject({ok:true});});
it("preflight statement deadline cancels server work, leaves no effects and recovers",async()=>{
  const f=await accepted(),before=await snapshot();
  const slow=new Proxy(db,{get(target,property){if(property==="$transaction")return(work:any,options:any)=>target.$transaction(async tx=>{
    const wrapped=new Proxy(tx,{get(t,key){if(key==="paymentIntent")return new Proxy(t.paymentIntent,{get(model,method){if(method==="findMany")return async()=>{await tx.$queryRaw`SELECT pg_sleep(4)`;return[];};return(model as any)[method];}});return(t as any)[key];}});
    return work(wrapped);
  },options);const value=(target as any)[property];return typeof value==="function"?value.bind(target):value;}});
  await expect(acceptPaymentWebhook(request(f.event),deps(slow))).rejects.toThrow(/statement timeout/);
  expect(await snapshot()).toEqual(before);expect(bounded.pool.waitingCount).toBe(0);
  const active=await pool.query("SELECT count(*)::int AS count FROM pg_stat_activity WHERE datname=current_database() AND pid<>pg_backend_pid() AND state='active' AND query LIKE '%pg_sleep%'");
  expect(active.rows[0].count).toBe(0);
  await expect(acceptPaymentWebhook(request(f.event),deps())).resolves.toMatchObject({ok:true});
});
it("preflight lock deadline rejects without business effects and permits recovery",async()=>{
  const f=await accepted(),before=await snapshot(),locker=await pool.connect();
  try{
    await locker.query("BEGIN");await locker.query('LOCK TABLE "PaymentIntent" IN ACCESS EXCLUSIVE MODE');
    await expect(acceptPaymentWebhook(request(f.event),deps())).rejects.toThrow(/lock timeout/);
  }finally{await locker.query("ROLLBACK");locker.release();}
  expect(await snapshot()).toEqual(before);expect(bounded.pool.waitingCount).toBe(0);
  await expect(acceptPaymentWebhook(request(f.event),deps())).resolves.toMatchObject({ok:true});
});
it("bounded driver acquisition expires queued work without posting after capacity returns",async()=>{
  const f=await accepted(),before=await snapshot();
  const held=[];
  try{
    for(let i=0;i<8;i++)held.push(await bounded.pool.connect());
    await expect(acceptPaymentWebhook(request(f.event),deps())).rejects.toThrow();
    expect(bounded.pool.waitingCount).toBe(0);
  }finally{held.forEach(client=>client.release());}
  expect(await snapshot()).toEqual(before);
  await expect(acceptPaymentWebhook(request(f.event),deps())).resolves.toMatchObject({ok:true});
  expect(await db.paymentLedgerEntry.count({where:{paymentIntentId:f.intent.id}})).toBe(1);
});

it.each(["amount_total", "currency"])("signed mismatch of %s is held once without any financial effect", async field => {
  const f = await accepted();
  const before = await snapshot();
  const invoiceBefore = await db.invoice.findUniqueOrThrow({ where: { id: f.invoice.id } });
  const exact = f.event.data.object[field];
  f.event.data.object[field] = field === "amount_total" ? 1 : "uzs";
  const results = await Promise.all([acceptPaymentWebhook(request(f.event), deps()), acceptPaymentWebhook(request(f.event), deps())]);
  expect(results.every(result => result.reconciliationRequired)).toBe(true);
  expect(results.filter(result => result.duplicate)).toHaveLength(1);
  const after = await snapshot();
  expect({ ...after, receipts: before.receipts }).toEqual(before);
  const receipts = after.receipts.filter(event => event.paymentIntentId === f.intent.id);
  expect(receipts).toHaveLength(1);
  expect(receipts[0]).toMatchObject({ signatureValid: true, processStatus: "FAILED",
    errorMessage: "PAYMENT_RECONCILIATION_REQUIRED", payloadJson: { providerPaymentId: f.event.data.object.payment_intent } });
  expect(await db.invoice.findUniqueOrThrow({ where: { id: f.invoice.id } })).toEqual(invoiceBefore);
  f.event.id = "evt_" + randomUUID().replace(/-/g, "");
  f.event.data.object[field] = exact;
  await expect(acceptPaymentWebhook(request(f.event), deps())).resolves.toMatchObject({ reconciliationRequired: true });
  expect(await db.paymentLedgerEntry.count({ where: { paymentIntentId: f.intent.id } })).toBe(0);
});

it("already-paid unbound invoice retains signed provider reference without adopting historical financial state", async () => {
  const f = await accepted(fixture.financeLegalEntities[0], true);
  const counts = async () => ({
    invoice: await db.invoice.findUniqueOrThrow({ where: { id: f.invoice.id } }),
    issuance: await db.invoiceIssuanceReceipt.count({ where: { invoiceId: f.invoice.id } }),
    ledger: await db.paymentLedgerEntry.count({ where: { paymentIntentId: f.intent.id } }),
    refunds: await db.paymentRefund.count({ where: { paymentIntentId: f.intent.id } }),
    order: await db.order.findUniqueOrThrow({ where: { id: f.order.id } }),
    intent: await db.paymentIntent.findUniqueOrThrow({ where: { id: f.intent.id } }),
  });
  const before = await counts();
  expect(before).toMatchObject({ invoice: { status: "paid" }, order: { paymentState: "PAID" }, issuance: 0, ledger: 0, refunds: 0 });
  await expect(acceptPaymentWebhook(request(f.event), deps())).resolves.toMatchObject({ duplicate: false, reconciliationRequired: true });
  await expect(acceptPaymentWebhook(request(f.event), deps())).resolves.toMatchObject({ duplicate: true, reconciliationRequired: true });
  expect(await counts()).toEqual(before);
  const evidence = await db.paymentWebhookEvent.findMany({ where: { paymentIntentId: f.intent.id } });
  expect(evidence).toMatchObject([{ processStatus: "FAILED", signatureValid: true, payloadJson: {
    reason: "invoice_issuance_binding", providerPaymentId: f.event.data.object.payment_intent, amountMinor: "120025", currency: "USD",
  } }]);
});

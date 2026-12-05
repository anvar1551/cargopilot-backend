jest.mock("../../src/config/s3",()=>({s3:{send:(command:any)=>mockCashStorage(command)}}));
jest.mock("../../src/utils/s3Presign",()=>({presignGetObject:()=>{throw Error("No signing in cash journey");}}));
jest.mock("../../src/config/prismaClient", () => ({ __esModule: true, default: new Proxy({}, {
        get: (_target, key) => { const value = (mockDb as any)[key]; return typeof value === "function" ? value.bind(mockDb) : value; },
    }) }));
jest.mock("../../src/config/redis", () => ({ getRedisClient: async () => null, getRedisPrefix: () => "synthetic",
    withRedisTimeout: (_name: any, work: any) => work() }));
// DOM-04 exercises normal order creation; label storage/queue transport is outside
// this setup acceptance journey, not evidence of label/provider execution.
jest.mock("../../src/modules/orders-core/label",()=>({resolveOrderLabelMode:()=>"queue",isOrderLabelAutoFallbackEnabled:()=>false,
 enqueueOrderLabelJob:jest.fn(async()=>({})),generateAndAttachParcelLabelsForOrder:jest.fn(async()=>{}),
 runOrderLabelAutoFallback:jest.fn(),scheduleOrderLabelAutoFallback:jest.fn()}));
import { Prisma, PrismaClient } from "@prisma/client";
import { PrismaPg } from "@prisma/adapter-pg";
import { Pool } from "pg";
import { generateKeyPairSync, createHash, randomUUID, sign } from "node:crypto";
import { mkdtempSync, writeFileSync, unlinkSync, rmdirSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import bcrypt from "bcryptjs";
import { onboardTenant, canonicalOnboardingPermit, ONBOARDING_OPERATOR, ONBOARDING_PROFILE, ONBOARDING_PERMISSIONS, ONBOARDING_PROFILE_V2 } from "../../src/modules/identity-access/application/tenant-onboarding";
import { normalizeTenantOnboardingIntent } from "../../src/modules/identity-access/application/tenant-onboarding-intent";
import { SYSTEM_PERMISSIONS } from "../../src/modules/identity-access/permission-registry";
import { loginUser, revokeRefreshSession } from "../../src/modules/identity-access/application/auth.service";
const url = process.env.CARGOPILOT_WORKER_TEST_DATABASE_URL, run = process.env.CARGOPILOT_WORKER_RUN_ID;
if (!url || !run || !/^[a-f0-9]{12}$/.test(run))
    throw Error("Disposable onboarding identity required");
const target = new URL(url);
if (target.hostname !== "127.0.0.1" || target.username !== "cp_worker_it" || target.password !== "synthetic-worker-only" || target.pathname !== `/cp_worker_${run}`)
    throw Error("Refusing existing database");
const pool = new Pool({ connectionString: url, max: 2, connectionTimeoutMillis: 3000,
    idleTimeoutMillis: 1000, options: "-c statement_timeout=5000 -c lock_timeout=3000" });
let mockDb: PrismaClient;
const keys = generateKeyPairSync("ed25519"); // In-memory test-only private key.
const keyFingerprint = createHash("sha256").update(keys.publicKey.export({ type: "spki", format: "der" })).digest("hex");
const directory = mkdtempSync(join(tmpdir(), "cp-onboarding-pg-")), registryPath = join(directory, "registry.json");
const registry = { version: 1, enabled: true, revoked: false, operatorId: ONBOARDING_OPERATOR,
    profileRevision: ONBOARDING_PROFILE_V2, keyFingerprint, publicKeyPem: keys.publicKey.export({ type: "spki", format: "pem" }) };
const password = randomUUID() + "-test-only";
const credentialHash = bcrypt.hashSync(password, 12);
const credentialCommitment = createHash("sha256").update(credentialHash).digest("hex");
const intent = () => {
    const suffix = randomUUID().replace(/-/g, "").slice(0, 12);
    return {
        operationId: randomUUID(), tenant: { code: `SYN-T-${suffix}`, name: "Synthetic tenant" },
        company: { code: `SYN-C-${suffix}`, name: "Synthetic company" },
        administrator: { email: `synthetic-${suffix}@example.invalid`, name: "Synthetic administrator" },
        profileRevision: ONBOARDING_PROFILE_V2, credentialCommitment, reason: "Synthetic owner-approved onboarding"
    };
};
function request(input = intent()) {
    const normalized = normalizeTenantOnboardingIntent(input), now = Date.now();
    const permit = { version: 1, operatorId: ONBOARDING_OPERATOR, keyFingerprint,
        operationId: normalized.intent.operationId, intentFingerprint: normalized.fingerprint,
        profileRevision: ONBOARDING_PROFILE_V2, issuedAt: new Date(now).toISOString(), expiresAt: new Date(now + 240000).toISOString() };
    return { intent: input, permit, signature: sign(null, Buffer.from(canonicalOnboardingPermit(permit)), keys.privateKey).toString("base64"), initialCredentialHash: credentialHash };
}
const mockCashObjects=new Map<string,Buffer>();
const mockCashStorage=jest.fn(async(command:any)=>{const {Key,Body}=command.input;if(mockCashObjects.has(Key))throw Error("Immutable synthetic object exists");mockCashObjects.set(Key,Buffer.from(Body));return {};});
const tables = ["OrderPickupReceipt","CashCapabilityGrantProposal","CashCapabilityGrantAction","CashCapabilityDelegationAuthority","CashCapabilityMembershipGrant","CashCapabilityActionWarehouse","Order", "OrderBillTo", "BillingPolicyVersion", "BillingPolicyDecision", "OrderPriceSnapshot", "OrderPriceApproval", "Invoice", "InvoiceIssuanceReceipt", "BillingInvoiceOutbox", "FinanceAuditEvent", "FinanceDomainEventOutbox", "FinanceJournalEntry", "FinancialDelegationAuthority", "FinancialGrantProposal", "FinancialMembershipGrant", "FinancialGrantAction", "FinanceLegalEntity", "TariffPlan", "TariffRate", "TariffConfigurationVersion", "TariffPublicationDecision", "Tenant", "Organization", "User", "TenantMembership", "CompanyMembership", "Role", "RolePermission", "MembershipRole", "MembershipScope", "TenantOnboardingReceipt", "CompanyDelegationAuthority", "CompanyInvitation", "CompanyOperationalGrant", "CompanyDelegationAction", "UserRefreshSession", "CredentialSecurityEvent"];
tables.push("IssuingEntitySetupAuthority","IssuingEntitySetupProposal","IssuingEntitySetupAction","OrderCreationIntent","OrderCreationReceipt","Parcel","Tracking","PricingComponent","OrderLabelJob","IntegrationOutbox","SupportTicket","Address","CustomerEntity");
tables.push("OrderAttachment","ProofSubmission","OrderServicePaymentInstruction","OrderServiceCashObligation","WarehouseProvisioningAction","WarehouseProvisioningAuthority","PaymentIntent","PaymentAttempt");
tables.push("RestrictedCashState","RestrictedCashTransferOffer","RestrictedCashReceipt","CashCollection","CashCollectionEvent","CashCustodyOperation","OrderCustodyAction","AnalyticsDomainEventOutbox","UserNotification");
async function counts() { const result: Record<string, number> = {}; for (const table of tables)
    result[table] = Number((await pool.query(`SELECT count(*) AS count FROM "${table}"`)).rows[0].count); return result; }
beforeAll(async () => {
    const marker = await pool.query('SELECT "runId" FROM "_CPDisposableRun"');
    if (marker.rows.length !== 1 || marker.rows[0].runId !== run)
        throw Error("Disposable marker mismatch");
    mockDb = new PrismaClient({ adapter: new PrismaPg({ connectionString: url, max: 4,
            connectionTimeoutMillis: 3000, idleTimeoutMillis: 1000,
            options: "-c statement_timeout=10000 -c lock_timeout=5000 -c idle_in_transaction_session_timeout=15000" }) });
    // Restore the catalog metadata omitted by a schema-only dump. Authority still comes from the signed fixtures below.
    await mockDb.permission.createMany({
        data: [...SYSTEM_PERMISSIONS,
            { key: "warehouse.create", resource: "warehouses", action: "create",
                description: "Owner-authorized controlled tenant warehouse provisioning" },
            { key: "membership.proposeFinancial", resource: "memberships", action: "propose",
                description: "Accepted company financial grant proposer" },
            { key: "membership.approveFinancial", resource: "memberships", action: "approve",
                description: "Independent accepted company financial grant checker" }],
        skipDuplicates: true,
    });
    process.env.CARGOPILOT_ONBOARDING_REGISTRY_PATH = registryPath;
    process.env.AWS_S3_BUCKET="synthetic-cash-no-network";
    process.env.JWT_SECRET = randomUUID();
    process.env.REFRESH_TOKEN_SECRET = randomUUID();
}, 30000);
beforeEach(() => writeFileSync(registryPath, JSON.stringify(registry)));
afterAll(async () => {
    await uiApp?.close();
    await mockDb?.$disconnect();
    await pool.end();
    if(existsSync(registryPath))unlinkSync(registryPath);
    rmdirSync(directory); // Exact run-owned public-key files only.
    delete process.env.CARGOPILOT_ONBOARDING_REGISTRY_PATH;
});
import { createCompanyInvitation, acceptCompanyInvitation, mutateCompanyOperationalGrant, authorizeCompanyDelegator, cancelCompanyInvitation } from "../../src/modules/identity-access/application/company-delegation";
import { DELEGATION_REVISION, delegationFingerprint } from "../../src/modules/identity-access/application/operational-profiles";
import jwt from "jsonwebtoken";
import Fastify from "fastify";
import { fastifyAuth } from "../../src/modules/identity-access/transport/fastify-auth";
import { hasLiveAccessSession } from "../../src/modules/identity-access/application/access-session";
async function admin() { writeFileSync(registryPath, JSON.stringify(registry)); const args = request(), result = await onboardTenant(mockDb, args); const login = await loginUser({ email: args.intent.administrator.email, password }); return { ...result, actor: { ...login.user, id: login.user.userId }, login }; }
const inviteInput = (extra: any = {}) => ({ operationId: randomUUID(), email: randomUUID() + "@example.invalid", profileRevision: "operational-clerk.v1", warehouseIds: [], reason: "Synthetic approved invitation", ...extra });
async function enrolled(a: any, extra: any = {}) { const input = inviteInput(extra), invitation = await createCompanyInvitation(mockDb, a.actor, input); const pass = randomUUID() + "-synthetic"; const accepted = await acceptCompanyInvitation(mockDb, { token: invitation.token, operationId: randomUUID(), name: "Synthetic recipient", password: pass }); return { input, invitation, accepted, pass }; }
function ownerRequest(membershipId: string, warehouseIds: string[] = [], action = "operator-authorize") { writeFileSync(registryPath,JSON.stringify(registry)); const intent = { operationId: randomUUID(), membershipId, action, warehouseIds, ceilingRevision: DELEGATION_REVISION, profileRevision: ONBOARDING_PROFILE_V2, reason: "Synthetic reviewed owner authority" }; const now = Date.now(); const permit = { version: 1, operatorId: ONBOARDING_OPERATOR, keyFingerprint, operationId: intent.operationId, intentFingerprint: delegationFingerprint("operator-authority", intent), profileRevision: ONBOARDING_PROFILE_V2, issuedAt: new Date(now).toISOString(), expiresAt: new Date(now + 240000).toISOString() }; return { intent, permit, signature: sign(null, Buffer.from(canonicalOnboardingPermit(permit)), keys.privateKey).toString("base64") }; }
async function graphDigest() { const graph: Record<string, unknown> = {}; for (const table of tables)
    graph[table] = (await pool.query(`SELECT to_jsonb(record) AS row FROM "${table}" AS record ORDER BY to_jsonb(record)::text`)).rows; return createHash("sha256").update(JSON.stringify(graph)).digest("hex"); }
async function unchanged(work: () => Promise<unknown>) { const before = await graphDigest(); await expect(work()).rejects.toThrow(); expect(await graphDigest()).toBe(before); }

import {authorizeCashCapabilityDelegator,normalizeCashCapabilityAuthorityIntent,proposeCashCapabilityGrant,acceptCashCapabilityGrant,revokeCashCapabilityGrant} from "../../src/modules/identity-access/application/cash-capability-delegation";
import {acceptedCashCapability} from "../../src/modules/identity-access/application/cash-capability-eligibility";
import {requireAcceptedDriver} from "../../src/modules/identity-access/application/driver-eligibility";
import {syntheticDriverOwner} from "./driver-provisioning.fixture";
import {authorizeCompanyDriverDelegator,createCompanyDriverInvitation,acceptCompanyDriverInvitation} from "../../src/modules/identity-access/application/driver-delegation";
async function cashOwner(a:any,member:any,kind:string,warehouseIds:string[],profiles=["local-driver-cash.v1","warehouse-cash.v1","cash-settlement-checker.v1"],action="operator-authorize") {
 writeFileSync(registryPath,JSON.stringify({...registry,profileRevision:"cash-delegation.v1"}));
 const intent={operationId:randomUUID(),membershipId:member.companyMembershipId,userId:member.userId,tenantId:a.tenantId,companyId:a.companyId,tenantMembershipId:member.tenantMembershipId,legalEntityId:a.entity.id,kind,profileRevisions:profiles,warehouseIds,kinds:["service_charge"],action,profileRevision:"cash-delegation.v1",reason:"Synthetic explicit owner cash ceiling"};
 const normalized=normalizeCashCapabilityAuthorityIntent(intent),now=Date.now(),permit={version:1,operatorId:ONBOARDING_OPERATOR,keyFingerprint,operationId:intent.operationId,intentFingerprint:normalized.fingerprint,profileRevision:"cash-delegation.v1",issuedAt:new Date(now).toISOString(),expiresAt:new Date(now+240000).toISOString()};
 return authorizeCashCapabilityDelegator(mockDb,{intent,permit,signature:sign(null,Buffer.from(canonicalOnboardingPermit(permit)),keys.privateKey).toString("base64")});
}
import {authorizeWarehouseProvisioner,createControlledWarehouse} from "../../src/modules/warehouse-core/application/warehouseProvisioning";
import {authorizeIssuingEntitySetup,normalizeIssuingEntityAuthorityIntent,proposeIssuingEntity,decideIssuingEntity} from "../../src/modules/identity-access/application/issuing-entity-setup";
import {issueAcceptedOrderInvoice} from "../../src/modules/invoice-core/application/accepted-issuance";
async function signedAuthority(intent:any,fingerprint:string){
 writeFileSync(registryPath,JSON.stringify({...registry,profileRevision:intent.profileRevision}));
 const now=Date.now(),permit={version:1,operatorId:ONBOARDING_OPERATOR,keyFingerprint,operationId:intent.operationId,intentFingerprint:fingerprint,profileRevision:intent.profileRevision,issuedAt:new Date(now).toISOString(),expiresAt:new Date(now+240000).toISOString()};
 return {intent,permit,signature:sign(null,Buffer.from(canonicalOnboardingPermit(permit)),keys.privateKey).toString("base64")};
}
async function warehouseOwner(a:any){
 const intent={operationId:randomUUID(),membershipId:a.companyMembershipId,action:"operator-authorize",profileRevision:"warehouse-provisioning.v1",reason:"Synthetic explicit warehouse authority"};
 await authorizeWarehouseProvisioner(mockDb,await signedAuthority(intent,delegationFingerprint("warehouse-operator-authority",intent)));
}
async function initialEntity(a:any,checker:any){
 for(const [m,kind] of [[a,"proposer"],[checker,"checker"]] as const){
  const normalized=normalizeIssuingEntityAuthorityIntent({operationId:randomUUID(),membershipId:m.companyMembershipId,userId:m.userId,tenantId:a.tenantId,companyId:a.companyId,tenantMembershipId:m.tenantMembershipId,kind,action:"operator-authorize",expectedAcceptanceId:null,profileRevision:"issuing-entity-setup.v1",reason:"Synthetic initial entity authority"});
  await authorizeIssuingEntitySetup(mockDb,await signedAuthority(normalized.intent,normalized.fingerprint));
 }
 const p=await proposeIssuingEntity(mockDb,a.actor,{operationId:randomUUID(),configuration:{baseCurrency:"UZS",fiscalYearStartMonth:1,timezone:"Asia/Tashkent",reportingCurrency:null},reason:"Explicit synthetic entity"});
 const d=await decideIssuingEntity(mockDb,actor(checker),{operationId:randomUUID(),proposalId:p.proposalId,contentHash:p.contentHash,decision:"approved",reason:"Independent synthetic entity"});
 return mockDb.financeLegalEntity.findUniqueOrThrow({where:{id:d.legalEntityId!}});
}
async function cashGroup(){
 const a=await admin(); await warehouseOwner(a); const warehouse=await createControlledWarehouse(mockDb,a.actor,{operationId:randomUUID(),name:"Synthetic cash warehouse",location:"Synthetic"});
 const second=await createControlledWarehouse(mockDb,a.actor,{operationId:randomUUID(),name:"Synthetic other warehouse",location:"Synthetic"});
 await authorizeCompanyDelegator(mockDb,ownerRequest(a.companyMembershipId,[warehouse.id,second.id]));
 const maker=await enrolled(a),checker=await enrolled(a),staff=await enrolled(a,{profileRevision:"operational-warehouse.v1",warehouseIds:[warehouse.id]}),clerk=await enrolled(a);
 const entity=await initialEntity(a,checker.accepted);
 const driverOwner=syntheticDriverOwner();let driver:any;
 try{await authorizeCompanyDriverDelegator(mockDb,driverOwner.request(a.companyMembershipId,["local-driver.v1"]));const invitation=await createCompanyDriverInvitation(mockDb,a.actor,{operationId:randomUUID(),email:randomUUID()+"@example.invalid",profileRevision:"local-driver.v1",reason:"Synthetic driver"});driver=await acceptCompanyDriverInvitation(mockDb,{operationId:randomUUID(),token:invitation.token,name:"Synthetic cash driver",password});}finally{driverOwner.cleanup();}
 const result={...a,warehouse,second,entity,maker:maker.accepted,checker:checker.accepted,staff:staff.accepted,clerk:clerk.accepted,driver,makerPassword:maker.pass,checkerPassword:checker.pass,staffPassword:staff.pass,clerkPassword:clerk.pass};
 await cashOwner(result,result.maker,"proposer",[warehouse.id,second.id]);await cashOwner(result,result.checker,"checker",[warehouse.id,second.id]);return result;
}
const actor=(m:any)=>({...m,id:m.userId,membershipId:m.companyMembershipId});
const proposal=(g:any,target:any,profile="local-driver-cash.v1",extra:any={})=>({operationId:randomUUID(),membershipId:target.companyMembershipId,legalEntityId:g.entity.id,profileRevisions:[profile],warehouseIds:[g.warehouse.id],kinds:["service_charge"],expectedAcceptanceId:null,reason:"Synthetic independent cash grant",...extra});
async function accept(g:any,target:any,profile="local-driver-cash.v1") {const p=await proposeCashCapabilityGrant(mockDb,actor(g.maker),proposal(g,target,profile));const v={operationId:randomUUID(),proposalId:p.proposalId,fingerprint:p.fingerprint,reason:"Synthetic independent acceptance"};return {request:v,result:await acceptCashCapabilityGrant(mockDb,actor(g.checker),v)};}
it("independent capability acceptance preserves driver role, zero scopes and other grants; retries and conflicting intent",async()=>{
 const g=await cashGroup(),base=await mockDb.membershipRole.findMany({where:{membershipId:g.driver.companyMembershipId}}),r=await accept(g,g.driver);
 expect(await requireAcceptedDriver(mockDb,g,g.driver.companyMembershipId,"local")).toMatchObject({userId:g.driver.userId});
 expect(await mockDb.membershipRole.findMany({where:{membershipId:g.driver.companyMembershipId}})).toEqual(base);expect(await mockDb.membershipScope.count({where:{membershipId:g.driver.companyMembershipId}})).toBe(0);
 const digest=await graphDigest();expect(await acceptCashCapabilityGrant(mockDb,actor(g.checker),r.request)).toEqual(r.result);expect(await graphDigest()).toBe(digest);
 const cap=await acceptedCashCapability(mockDb,actor(g.driver),"cash.collect");expect(cap.permissions).toEqual(["cash.custody.read","cash.collect","cash.handoff"]);
 await unchanged(()=>acceptCashCapabilityGrant(mockDb,actor(g.checker),{...r.request,reason:"Changed intent"}));
});
it("checker cannot be proposer or recipient; no self-targeting or ordinary operational grant authority",async()=>{
 const g=await cashGroup(),p=await proposeCashCapabilityGrant(mockDb,actor(g.maker),proposal(g,g.driver));const v={operationId:randomUUID(),proposalId:p.proposalId,fingerprint:p.fingerprint,reason:"Synthetic acceptance"};
 const before = await graphDigest();
 for (const denied of [g.maker, g.driver]) {
  await expect(acceptCashCapabilityGrant(mockDb, actor(denied), v))
   .rejects.toMatchObject({ code: "CASH_CAPABILITY_INDEPENDENT_CHECKER_REQUIRED" });
  expect(await graphDigest()).toBe(before);
 }
 await unchanged(() => proposeCashCapabilityGrant(mockDb, actor(g.maker), proposal(g,g.maker,"cash-settlement-checker.v1")));
 await unchanged(() => proposeCashCapabilityGrant(mockDb, g.actor, proposal(g,g.driver)));
 const result = await acceptCashCapabilityGrant(mockDb, actor(g.checker), v);
 expect(result).toMatchObject({ acceptanceId: v.operationId, companyMembershipId: g.driver.companyMembershipId });
 const acceptedGraph = await graphDigest();
 expect(await acceptCashCapabilityGrant(mockDb, actor(g.checker), v)).toEqual(result);
 expect(await graphDigest()).toBe(acceptedGraph);
});
it("foreign resources and removed/replacement ceilings deny without session, role or audit changes",async()=>{
 const g=await cashGroup(),foreign=await cashGroup();await unchanged(()=>proposeCashCapabilityGrant(mockDb,actor(g.maker),proposal(g,g.driver,"local-driver-cash.v1",{warehouseIds:[foreign.warehouse.id]})));
 const r=await accept(g,g.driver);await cashOwner(g,g.maker,"proposer",[g.second.id]);await unchanged(()=>proposeCashCapabilityGrant(mockDb,actor(g.maker),proposal(g,g.driver,"local-driver-cash.v1",{warehouseIds:[g.second.id],expectedAcceptanceId:r.result.acceptanceId})));
 await unchanged(()=>proposeCashCapabilityGrant(mockDb,actor(g.maker),proposal(g,foreign.driver)));
});
it("concurrent matching acceptance produces one grant/action and fresh revoked capabilities cannot use receipts",async()=>{
 const g=await cashGroup(),p=await proposeCashCapabilityGrant(mockDb,actor(g.maker),proposal(g,g.driver)),v={operationId:randomUUID(),proposalId:p.proposalId,fingerprint:p.fingerprint,reason:"Synthetic independent decision"};
 const results=await Promise.all([acceptCashCapabilityGrant(mockDb,actor(g.checker),v),acceptCashCapabilityGrant(mockDb,actor(g.checker),v)]);expect(results[0]).toEqual(results[1]);
 await revokeCashCapabilityGrant(mockDb,actor(g.maker),{operationId:randomUUID(),membershipId:g.driver.companyMembershipId,legalEntityId:g.entity.id,expectedAcceptanceId:v.operationId,reason:"Synthetic immediate revoke"});
 await unchanged(()=>acceptCashCapabilityGrant(mockDb,actor(g.checker),v));await expect(acceptedCashCapability(mockDb,actor(g.driver),"cash.handoff")).rejects.toThrow();
 expect(await requireAcceptedDriver(mockDb,g,g.driver.companyMembershipId,"local")).toMatchObject({userId:g.driver.userId});
});
it("injected protected audit failure rolls back grant, authorization version and sessions",async()=>{
 const g=await cashGroup(),p=await proposeCashCapabilityGrant(mockDb,actor(g.maker),proposal(g,g.staff,"warehouse-cash.v1")),v={operationId:randomUUID(),proposalId:p.proposalId,fingerprint:p.fingerprint,reason:"Synthetic decision"};
 await pool.query(`CREATE FUNCTION cp_cash_test_fail() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN IF NEW.action='accept' THEN RAISE EXCEPTION 'synthetic cash audit failure'; END IF; RETURN NEW; END $$; CREATE TRIGGER cp_cash_test_fail BEFORE INSERT ON "CashCapabilityGrantAction" FOR EACH ROW EXECUTE FUNCTION cp_cash_test_fail();`);
 try{const before=await graphDigest();await expect(acceptCashCapabilityGrant(mockDb,actor(g.checker),v)).rejects.toThrow("synthetic cash audit failure");expect(await graphDigest()).toBe(before);}finally{await pool.query('DROP TRIGGER cp_cash_test_fail ON "CashCapabilityGrantAction"; DROP FUNCTION cp_cash_test_fail()');}
});
import {authorizeFinancialDelegator,normalizeFinancialAuthorityIntent,proposeFinancialGrant,acceptFinancialGrant} from "../../src/modules/identity-access/application/financial-delegation";
import {FINANCIAL_PROFILES} from "../../src/modules/identity-access/application/financial-profiles";
import {createTariffPlan} from "../../src/modules/pricing-core/repo/pricing.repo";
import {proposeTariffVersion,decideTariffVersion} from "../../src/modules/pricing-core/repo/tariff-versions";
import {proposeBillingPolicy,decideBillingPolicy} from "../../src/modules/pricing-core/repo/billing-policy";
import {syntheticBillingPolicy} from "./billing-policy.fixture";
import {createCustomerEntity} from "../../src/modules/customers-core/application/customerEntityRepo";
import {createAddress} from "../../src/modules/addresses-core/application/addressRepo";
import {createOrderForActor} from "../../src/modules/orders-core/write/create-order";
import {bindOrderBillTo,bindServicePaymentInstruction,acceptOrderPrice,approveOrderPrice} from "../../src/modules/pricing-core/repo/order-price";
import {assignDriversBulk,updateDriverOrderStatus} from "../../src/modules/orders-core/operations/order-status";
import {executeWarehouseCustody,readWarehouseCustody} from "../../src/modules/orders-core/operations/warehouse-custody";
import { ingestDurableFinanceEnvelope } from "../../src/modules/finance-core/infrastructure/finance-queue-ingestion";
import {executeRestrictedCash,readRestrictedCash} from "../../src/modules/orders-core/cash/restricted-cash.service";
async function financeAuthority(g:any,m:any,kind:string){
 writeFileSync(registryPath,JSON.stringify({...registry,profileRevision:"financial-delegation.v1"}));
 const {intent,fingerprint}=normalizeFinancialAuthorityIntent({operationId:randomUUID(),membershipId:m.companyMembershipId,legalEntityId:g.entity.id,kind,profileRevisions:Object.keys(FINANCIAL_PROFILES).sort(),action:"operator-authorize",profileRevision:"financial-delegation.v1",reason:"Synthetic pricing prerequisite authority"}),now=Date.now();
 const permit={version:1,operatorId:ONBOARDING_OPERATOR,keyFingerprint,operationId:intent.operationId,intentFingerprint:fingerprint,profileRevision:"financial-delegation.v1",issuedAt:new Date(now).toISOString(),expiresAt:new Date(now+240000).toISOString()};
 await authorizeFinancialDelegator(mockDb,{intent,permit,signature:sign(null,Buffer.from(canonicalOnboardingPermit(permit)),keys.privateKey).toString("base64")});
}
async function pricedJourney(party="SENDER",basePrice=100,options:{tariffPrice?:number}={}){
 const g=await cashGroup();await accept(g,g.driver);await accept(g,g.staff,"warehouse-cash.v1");await accept(g,g.clerk,"cash-settlement-checker.v1");
 await financeAuthority(g,g,"proposer");await financeAuthority(g,g.checker,"checker");
 const pricingMaker=await enrolled(g),pricingChecker=await enrolled(g);
 for(const m of [pricingMaker.accepted,pricingChecker.accepted]){const p=await proposeFinancialGrant(mockDb,g.actor,{operationId:randomUUID(),membershipId:m.companyMembershipId,legalEntityId:g.entity.id,profileRevisions:Object.keys(FINANCIAL_PROFILES),expectedAcceptanceId:null,reason:"Synthetic prerequisite pricing profiles"});await acceptFinancialGrant(mockDb,actor(g.checker),{operationId:randomUUID(),proposalId:p.proposalId,fingerprint:p.fingerprint,reason:"Independent synthetic prerequisite"});}
 const maker=actor(pricingMaker.accepted),check=actor(pricingChecker.accepted);
 const plan=await createTariffPlan(maker,{name:"Synthetic cash tariff",code:"SYN-"+randomUUID().slice(0,8),description:null,status:"active",serviceType:"DOOR_TO_DOOR",priceType:"bucket",pricingStrategy:"FIXED_LANE",coverageType:"domestic",transportMode:"ROAD",originCountryCode:null,destinationCountryCode:null,routeTemplateId:null,currency:"UZS",priority:1,isDefault:true,customerEntityId:null,rates:[{zone:1,weightFromKg:0.01,weightToKg:100,price:options.tariffPrice??(basePrice===0?100:basePrice)}],transitLegRates:[]} as any);
 const draft=await mockDb.tariffPlan.findUniqueOrThrow({where:{id:plan!.id}}),version=await proposeTariffVersion({user:maker,planId:plan!.id,expectedGeneration:draft.contentGeneration,operationId:randomUUID(),reason:"Synthetic tariff"});
 await decideTariffVersion({user:check,planId:plan!.id,versionId:version.id,contentSha256:version.contentSha256,operationId:randomUUID(),decision:"approved",reason:"Independent tariff"});
 const policy=await proposeBillingPolicy(maker,{operationId:randomUUID(),reason:"Explicit synthetic zero-fee zero-tax policy",content:syntheticBillingPolicy({billing:{mode:"manual",eligibleOrderStates:["pending","assigned","delivered"],dueDays:7,numberPrefix:"SYNTHETIC"},fees:[],discounts:basePrice===0?[{code:"synthetic_free",type:"percent",value:"100"}]:[],tax:{treatment:"exclusive_percent",rate:"0",authorityReference:"SYNTHETIC ZERO TAX TEST ONLY"}})});
 await decideBillingPolicy(check,{versionId:policy.id,contentHash:policy.contentHash,operationId:randomUUID(),decision:"approved",reason:"Independent synthetic policy"});
 const customer=await createCustomerEntity(maker,{type:"PERSON",name:"Synthetic cash payer"}),addresses=await Promise.all(["Synthetic A","Synthetic B"].map(city=>createAddress(maker,{customerEntityId:customer.id,country:"ZZ",city,street:"Synthetic"})));
 const body={operationId:randomUUID(),customerEntityId:customer.id,sender:{name:"Synthetic sender"},receiver:{name:"Synthetic recipient"},addresses:{pickupAddress:"Synthetic A",dropoffAddress:"Synthetic B",senderAddressId:addresses[0].id,receiverAddressId:addresses[1].id},shipment:{serviceType:"DOOR_TO_DOOR",currency:"UZS",weightKg:2},payment:{paymentType:"CASH",deliveryChargePaidBy:"SENDER"}};
 const made=await createOrderForActor({user:maker,body}),orderId=made.payload.order.id;
 const billTo=await bindOrderBillTo(maker,{orderId,operationId:randomUUID(),payerCustomerEntityId:customer.id,evidence:"Synthetic accepted payer",reason:"Synthetic payer"});
 const instructionIntent={orderId,operationId:randomUUID(),billToId:billTo.id,method:"CASH",collectionParty:party,evidence:"Synthetic explicit cash instruction",reason:"Synthetic cash payer instruction"};
 const instruction=await bindServicePaymentInstruction(maker,instructionIntent);
 const priceIntent={orderId,operationId:randomUUID(),reason:"Synthetic exact price"};
 const price=await acceptOrderPrice(maker,priceIntent);expect(price.total).toBe(new Prisma.Decimal(basePrice).toFixed(4));
 if(price.state==="approval_required")await approveOrderPrice(check,{orderId,operationId:randomUUID(),snapshotId:price.id,contentHash:price.contentHash,reason:"Independent synthetic zero-price approval"});
 const dispatcher=await enrolled(g,{profileRevision:"operational-dispatcher.v1"});
 const o=await mockDb.order.findUniqueOrThrow({where:{id:orderId}});await assignDriversBulk({actor:actor(dispatcher.accepted),orderIds:[orderId],driverId:g.driver.userId,type:"pickup",expectedStates:[{orderId,updatedAt:o.updatedAt.toISOString(),status:o.status,assignedDriverId:o.assignedDriverId,currentWarehouseId:o.currentWarehouseId}]});
 expect(await mockDb.membershipScope.count({where:{membershipId:g.driver.companyMembershipId}})).toBe(0);
 return {...g,orderId,maker,pricingChecker:check,pricingMakerPassword:pricingMaker.pass,pricingCheckerPassword:pricingChecker.pass,dispatcher:dispatcher.accepted,body,billTo,instruction,instructionIntent,price,priceIntent};
}
const cashIntent=(g:any,extra:any={})=>({orderId:g.orderId,operationId:randomUUID(),kind:"service_charge",...(!extra.expectedEventId?{obligationId:g.price.id}:{}),...extra});
async function physical(g:any,who:any,action:string,extra:any={}){const s=await readWarehouseCustody(actor(who),g.orderId);return executeWarehouseCustody(actor(who),g.orderId,{operationId:randomUUID(),action,expectedEventId:s.custody?.id??null,expectedUpdatedAt:s.updatedAt,parcelIds:s.parcelIds,...extra});}
async function warehouseOffer(g:any){await updateDriverOrderStatus({operationId: require("node:crypto").randomUUID(), actor:actor(g.driver),orderId:g.orderId,status:"pickup_in_progress"});await updateDriverOrderStatus({operationId: require("node:crypto").randomUUID(), actor:actor(g.driver),orderId:g.orderId,status:"picked_up"});const s=await readWarehouseCustody(actor(g.driver),g.orderId);await physical(g,g.driver,"pickup-offer",{pickupTrackingId:s.pickupTrackingId,destinationWarehouseId:g.warehouse.id});}
it("restricted collection, retained holder after parcel intake, explicit transfer and independent warehouse settlement; matching retries",async()=>{
 const g = await pricedJourney();
 const obligation = await mockDb.orderServiceCashObligation.findFirstOrThrow({
  where: { orderId: g.orderId, priceApprovalId: g.price.id, legalEntityId: g.entity.id },
 });
 expect(obligation).toMatchObject({ currency: "UZS", instructionId: g.instruction.id });
 const intent = cashIntent(g, { obligationId: obligation.priceApprovalId });
 const rows = await Promise.all([executeRestrictedCash(actor(g.driver), "collect", intent),
  executeRestrictedCash(actor(g.driver), "collect", intent)]);
 expect(rows[0]).toEqual(rows[1]);
 expect(rows[0]).toMatchObject({ amount: "100", state: "held", holderMembershipId: g.driver.companyMembershipId });
 const heldEventId = rows[0].expectedEventId;
 expect(await mockDb.analyticsDomainEventOutbox.findUnique({ where: { eventId: `cash-operation:${heldEventId}` } }))
  .toMatchObject({ capability: "cash_event" });
 const financeEventId = `finance:cash:${heldEventId}`;
 expect(await mockDb.analyticsDomainEventOutbox.findUnique({ where: { eventId: financeEventId } })).toBeNull();
 await expect(ingestDurableFinanceEnvelope({ id: financeEventId, type: "finance_source_event" }))
  .rejects.toMatchObject({ code: "FINANCE_CASH_AUTHORITY_REJECTED" });
 expect(await mockDb.financeSourceEvent.count({ where: { sourceEventId: `cash:${heldEventId}` } })).toBe(0);
 await unchanged(()=>executeRestrictedCash(actor(g.driver),"collect",{...intent,note:"Changed"}));await unchanged(()=>executeRestrictedCash(actor(g.driver),"settle",cashIntent(g,{expectedEventId:rows[0].expectedEventId})));
 await warehouseOffer(g);await physical(g,g.staff,"intake",{warehouseId:g.warehouse.id});expect((await mockDb.order.findUniqueOrThrow({where:{id:g.orderId}})).assignedDriverId).toBeNull();
 const offerIntent=cashIntent(g,{expectedEventId:rows[0].expectedEventId,recipientMembershipId:g.staff.companyMembershipId,recipientWarehouseId:g.warehouse.id}),offer=await executeRestrictedCash(actor(g.driver),"offer",offerIntent);
 expect((await mockDb.cashCollection.findUniqueOrThrow({where:{orderId_kind:{orderId:g.orderId,kind:"service_charge"}}})).currentHolderUserId).toBe(g.driver.userId);
 const acceptIntent=cashIntent(g,{offerId:offer.offerId,expectedEventId:offer.expectedEventId}),accepted=await executeRestrictedCash(actor(g.staff),"accept",acceptIntent);
 expect(accepted).toMatchObject({holderMembershipId:g.staff.companyMembershipId,holderWarehouseId:g.warehouse.id});expect(await executeRestrictedCash(actor(g.staff),"accept",acceptIntent)).toEqual(accepted);
 const settle=cashIntent(g,{expectedEventId:accepted.expectedEventId}),settled=await executeRestrictedCash(actor(g.clerk),"settle",settle);expect(settled).toMatchObject({state:"settled",amount:"100",holderMembershipId:null});expect(await executeRestrictedCash(actor(g.clerk),"settle",settle)).toEqual(settled);
 const collection=await mockDb.cashCollection.findUniqueOrThrow({where:{orderId_kind:{orderId:g.orderId,kind:"service_charge"}},include:{events:true}});expect(collection).toMatchObject({status:"settled",currentHolderType:"finance",currentHolderUserId:null,currentHolderWarehouseId:null,collectedAmount:100});expect(collection.events).toHaveLength(4);
 expect(await mockDb.cashCustodyOperation.count({where:{orderId:g.orderId}})).toBe(3);expect(await mockDb.financeSourceEvent.count()).toBe(0);
 // Complete normal delivery/proof/invoice after explicit service money settlement.
 await physical(g,g.staff,"last-mile-offer",{warehouseId:g.warehouse.id,driverMembershipId:g.driver.companyMembershipId});await physical(g,g.driver,"last-mile-accept");
 const proof=await deliveryProof(g);await physical(g,g.driver,"deliver",{proofSubmissionId:proof.intent.body.submissionId});
 const invoiceIntent={orderId:g.orderId,operationId:randomUUID(),priceApprovalId:g.price.id,reason:"Synthetic same-currency manual invoice"};
 const invoice=await issueAcceptedOrderInvoice(g.maker,invoiceIntent);expect(invoice.amount.toFixed(4)).toBe("100.0000");expect(invoice.status).toBe("issued");expect(await issueAcceptedOrderInvoice(g.maker,invoiceIntent)).toEqual(invoice);
 expect((await createOrderForActor({user:g.maker,body:g.body})).payload.order.id).toBe(g.orderId);
 expect(await bindServicePaymentInstruction(g.maker,g.instructionIntent)).toEqual(g.instruction);expect((await acceptOrderPrice(g.maker,g.priceIntent)).id).toBe(g.price.id);
 const storedObligations=(await pool.query('SELECT * FROM "OrderServiceCashObligation" WHERE "orderId"=$1',[g.orderId])).rows;expect(storedObligations).toHaveLength(1);expect(storedObligations[0]).toMatchObject({priceApprovalId:g.price.id,amount:"100.0000",currency:"UZS",instructionId:g.instruction.id});
 expect((await mockDb.invoice.findUniqueOrThrow({where:{orderId:g.orderId}})).billingPriceApprovalId).toBe(g.price.id);expect(await mockDb.financeSourceEvent.count()).toBe(0);

}, 30_000);
it("warehouse-to-accepted-last-mile local driver requires offer and acceptance; no automatic parcel cash transfer",async()=>{
 const g=await pricedJourney(),collected=await executeRestrictedCash(actor(g.driver),"collect",cashIntent(g));await warehouseOffer(g);await physical(g,g.staff,"intake",{warehouseId:g.warehouse.id});
 const offered=await executeRestrictedCash(actor(g.driver),"offer",cashIntent(g,{expectedEventId:collected.expectedEventId,recipientMembershipId:g.staff.companyMembershipId,recipientWarehouseId:g.warehouse.id}));
 const received=await executeRestrictedCash(actor(g.staff),"accept",cashIntent(g,{offerId:offered.offerId,expectedEventId:offered.expectedEventId}));
 await unchanged(()=>executeRestrictedCash(actor(g.staff),"offer",cashIntent(g,{expectedEventId:received.expectedEventId,recipientMembershipId:g.driver.companyMembershipId,recipientWarehouseId:null})));
 await physical(g,g.staff,"last-mile-offer",{warehouseId:g.warehouse.id,driverMembershipId:g.driver.companyMembershipId});await physical(g,g.driver,"last-mile-accept");
 const toDriver=await executeRestrictedCash(actor(g.staff),"offer",cashIntent(g,{expectedEventId:received.expectedEventId,recipientMembershipId:g.driver.companyMembershipId,recipientWarehouseId:null}));
 const collection=await mockDb.cashCollection.findUniqueOrThrow({where:{orderId_kind:{orderId:g.orderId,kind:"service_charge"}}});expect(collection.currentHolderWarehouseId).toBe(g.warehouse.id);
 const moved=await executeRestrictedCash(actor(g.driver),"accept",cashIntent(g,{offerId:toDriver.offerId,expectedEventId:toDriver.expectedEventId}));expect(moved.holderMembershipId).toBe(g.driver.companyMembershipId);expect(moved.holderWarehouseId).toBeNull();
});
it("wrong recipient, foreign context, unsupported COD and supplied monetary authority reject with unchanged graph",async()=>{
 const g=await pricedJourney(),foreign=await cashGroup(),collected=await executeRestrictedCash(actor(g.driver),"collect",cashIntent(g));
 await unchanged(()=>readRestrictedCash(actor(foreign.driver),{orderId:g.orderId}));
 await unchanged(()=>executeRestrictedCash(actor(g.driver),"offer",cashIntent(g,{expectedEventId:collected.expectedEventId,recipientMembershipId:foreign.staff.companyMembershipId,recipientWarehouseId:foreign.warehouse.id})));
 await unchanged(()=>executeRestrictedCash(actor(g.driver),"collect",cashIntent(g,{kind:"cod"})));await unchanged(()=>executeRestrictedCash(actor(g.driver),"collect",cashIntent(g,{amount:100})));
 await unchanged(()=>executeRestrictedCash(actor(g.staff),"accept",cashIntent(g,{offerId:randomUUID(),expectedEventId:collected.expectedEventId})));
});
it("competing custody mutations admit one result; stale events and injected receipt failure leave no partial state",async()=>{
 const g=await pricedJourney(),intents=[cashIntent(g),cashIntent(g)],r=await Promise.allSettled(intents.map(v=>executeRestrictedCash(actor(g.driver),"collect",v)));expect(r.filter(x=>x.status==="fulfilled")).toHaveLength(1);expect(await mockDb.cashCollectionEvent.count({where:{cashCollection:{orderId:g.orderId}}})).toBe(2);
 const collected=(r.find(x=>x.status==="fulfilled") as PromiseFulfilledResult<any>).value;await warehouseOffer(g);
 await unchanged(()=>executeRestrictedCash(actor(g.driver),"offer",cashIntent(g,{expectedEventId:randomUUID(),recipientMembershipId:g.staff.companyMembershipId,recipientWarehouseId:g.warehouse.id})));
 const offered=await executeRestrictedCash(actor(g.driver),"offer",cashIntent(g,{expectedEventId:collected.expectedEventId,recipientMembershipId:g.staff.companyMembershipId,recipientWarehouseId:g.warehouse.id}));
 await pool.query(`CREATE FUNCTION cp_cash_receipt_fail() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN IF NEW.action='accept' THEN RAISE EXCEPTION 'synthetic receipt rollback'; END IF; RETURN NEW; END $$; CREATE TRIGGER cp_cash_receipt_fail BEFORE INSERT ON "RestrictedCashReceipt" FOR EACH ROW EXECUTE FUNCTION cp_cash_receipt_fail();`);
 const intent=cashIntent(g,{offerId:offered.offerId,expectedEventId:offered.expectedEventId});try{await unchanged(()=>executeRestrictedCash(actor(g.staff),"accept",intent));}finally{await pool.query('DROP TRIGGER cp_cash_receipt_fail ON "RestrictedCashReceipt"; DROP FUNCTION cp_cash_receipt_fail()');}
 const results=await Promise.all([executeRestrictedCash(actor(g.staff),"accept",intent),executeRestrictedCash(actor(g.staff),"accept",intent)]);expect(results[0]).toEqual(results[1]);
});
it("revoked capability blocks confirmed retry and pending transfer, preserves base driver identity and HTTP session revocation",async()=>{
 const g=await pricedJourney(),login=await loginUser({email:(await mockDb.user.findUniqueOrThrow({where:{id:g.driver.userId}})).email,password}),intent=cashIntent(g),collected=await executeRestrictedCash(actor(g.driver),"collect",intent);
 await warehouseOffer(g);const offered=await executeRestrictedCash(actor(g.driver),"offer",cashIntent(g,{expectedEventId:collected.expectedEventId,recipientMembershipId:g.staff.companyMembershipId,recipientWarehouseId:g.warehouse.id}));
 const targetGrant=(await pool.query('SELECT * FROM "CashCapabilityMembershipGrant" WHERE "membershipId"=$1',[g.staff.companyMembershipId])).rows[0];
 await revokeCashCapabilityGrant(mockDb,actor(g.checker),{operationId:randomUUID(),membershipId:g.staff.companyMembershipId,legalEntityId:g.entity.id,expectedAcceptanceId:targetGrant.acceptedOperationId,reason:"Synthetic recipient revocation before acceptance"});
 await unchanged(()=>executeRestrictedCash(actor(g.staff),"accept",cashIntent(g,{offerId:offered.offerId,expectedEventId:offered.expectedEventId})));
 const grant=(await pool.query('SELECT * FROM "CashCapabilityMembershipGrant" WHERE "membershipId"=$1',[g.driver.companyMembershipId])).rows[0];
 await revokeCashCapabilityGrant(mockDb,actor(g.checker),{operationId:randomUUID(),membershipId:g.driver.companyMembershipId,legalEntityId:g.entity.id,expectedAcceptanceId:grant.acceptedOperationId,reason:"Synthetic revoke during held cash"});
 await unchanged(()=>executeRestrictedCash(actor(g.driver),"collect",intent));await unchanged(()=>readRestrictedCash(actor(g.driver),{}));expect(await requireAcceptedDriver(mockDb,g,g.driver.companyMembershipId,"local")).toMatchObject({userId:g.driver.userId});
 const app=Fastify();app.get('/protected',{preHandler:fastifyAuth()},()=>({ok:true}));try{expect((await app.inject({method:'GET',url:'/protected',headers:{authorization:'Bearer '+login.token}})).statusCode).toBe(401);}finally{await app.close();}
 expect((await mockDb.cashCollection.findUniqueOrThrow({where:{orderId_kind:{orderId:g.orderId,kind:"service_charge"}}})).currentHolderUserId).toBe(g.driver.userId);
});
it("bounded preflight uses exact selected capability, scopes and safe decimal projections without writes",async()=>{
 const g=await pricedJourney(),before=await graphDigest(),page=await readRestrictedCash(actor(g.driver),{limit:1});expect(page.items.map(x=>x.orderId)).toContain(g.orderId);expect(page.items[0].acceptedServicePrice).toBe("100.0000");expect(JSON.stringify(page)).not.toMatch(/password|token|email|credential/i);expect(await graphDigest()).toBe(before);
 await unchanged(()=>readRestrictedCash(actor(g.driver),{limit:51}));await unchanged(()=>readRestrictedCash(actor(g.staff),{orderId:g.orderId}));await unchanged(()=>readRestrictedCash({...actor(g.driver),companyMembershipId:g.staff.companyMembershipId},{}));
});

import {fork,type ChildProcess} from "node:child_process";
import path from "node:path";
const WebSocket=require("ws");
type Peer = {
    child: ChildProcess;
    port: number;
    emit: (notificationId: string) => Promise<void>;
    close: () => Promise<void>;
};
async function startSocketPeer(): Promise<Peer> {
    const env: NodeJS.ProcessEnv = { NODE_ENV: "test", JWT_SECRET: process.env.JWT_SECRET, CARGOPILOT_WORKER_TEST_DATABASE_URL: url, CARGOPILOT_WORKER_RUN_ID: run };
    for (const key of ["PATH", "SystemRoot", "TEMP", "TMP", "USERPROFILE", "APPDATA", "LOCALAPPDATA"])
        if (process.env[key])
            env[key] = process.env[key];
    const child = fork(path.join(__dirname, "socket-session-process.ts"), [], { execArgv: ["-r", "ts-node/register/transpile-only"], env, stdio: ["ignore", "pipe", "pipe", "ipc"] });
    // Bounded diagnostic capture without printing credentials/query arguments.
    let diagnosticBytes = 0;
    for (const stream of [child.stdout, child.stderr])
        stream?.on("data", buffer => { diagnosticBytes += buffer.length; if (diagnosticBytes > 65536)
            child.kill(); });
    const waitMessage = (predicate: (m: any) => boolean, ms: number) => new Promise<any>((resolve, reject) => {
        const timer = setTimeout(() => { cleanup(); reject(Error("Socket process deadline")); }, ms);
        const onMessage = (m: any) => { if (m?.kind === 'startup-failed' || m?.kind === 'failed') {
            cleanup();
            reject(Error("Socket process failed"));
        }
        else if (predicate(m)) {
            cleanup();
            resolve(m);
        } };
        const onExit = () => { cleanup(); reject(Error("Socket process exited")); };
        const cleanup = () => { clearTimeout(timer); child.off("message", onMessage); child.off("exit", onExit); };
        child.on("message", onMessage);
        child.on("exit", onExit);
    });
    const close = async () => { if (child.exitCode !== null)
        return; const ended = new Promise<void>(resolve => child.once("exit", () => resolve())); child.send({ kind: "shutdown" }); const timer = setTimeout(() => child.kill(), 5000); try {
        await ended;
    }
    finally {
        clearTimeout(timer);
    } };
    try {
        const ready = await waitMessage(m => m.kind === 'ready', 15000);
        return { child, port: ready.port, close, emit: async (notificationId: string) => { const request = randomUUID(), done = waitMessage(m => m.kind === 'done' && m.request === request, 10000); child.send({ kind: "emit-notification", request, notificationId }); await done; } };
    }
    catch (error) {
        await close();
        throw error;
    }
}
type Wire = {
    ws: any;
    events: any[];
    closed: Promise<void>;
};
async function connectWire(peer: Peer, token: string): Promise<Wire> {
    const ws = new WebSocket(`ws://127.0.0.1:${peer.port}/socket.io/?EIO=4&transport=websocket`), events: any[] = [];
    const closed = new Promise<void>(resolve => ws.once("close", () => resolve()));
    await new Promise<void>((resolve, reject) => {
        const timer = setTimeout(() => { ws.terminate(); reject(Error("Socket connection deadline")); }, 7000);
        ws.on("error", () => { clearTimeout(timer); reject(Error("Socket transport failure")); });
        ws.on("message", (buffer: any) => { const packet = buffer.toString(); if (packet.startsWith('0'))
            ws.send('40' + JSON.stringify({ token }));
        else if (packet === '2')
            ws.send('3');
        else if (packet.startsWith('42')) {
            const event = JSON.parse(packet.slice(2));
            events.push(event);
            if (event[0] === 'driver:realtime:ready') {
                clearTimeout(timer);
                resolve();
            }
        }
        else if (packet.startsWith('44')) {
            clearTimeout(timer);
            ws.terminate();
            reject(Error("Unauthorized socket"));
        } });
    });
    return { ws, events, closed };
}
async function awaitClosed(wire: Wire, ms = 7500) { let timer: NodeJS.Timeout | undefined; try {
    await Promise.race([wire.closed, new Promise((_, reject) => { timer = setTimeout(() => reject(Error("Revoked socket did not close")), ms); })]);
}
finally {
    if (timer)
        clearTimeout(timer);
} }
async function withSocketPeers(work: (peers: Peer[], wires: Wire[]) => Promise<void>) { const peers: Peer[] = [], wires: Wire[] = []; try {
    peers.push(await startSocketPeer());
    peers.push(await startSocketPeer());
    await work(peers, wires);
}
finally {
    for (const wire of wires)
        wire.ws.terminate();
    await Promise.all(peers.map(peer => peer.close()));
} }

it("cash-capability revocation disconnects established sockets in two actual processes; driver base remains",async()=>{
 const g=await pricedJourney(),login=await loginUser({email:(await mockDb.user.findUniqueOrThrow({where:{id:g.driver.userId}})).email,password});
 await withSocketPeers(async(peers,wires)=>{for(const peer of peers)wires.push(await connectWire(peer,login.token));
  const grant=(await pool.query('SELECT * FROM "CashCapabilityMembershipGrant" WHERE "membershipId"=$1',[g.driver.companyMembershipId])).rows[0];
  await revokeCashCapabilityGrant(mockDb,actor(g.checker),{operationId:randomUUID(),membershipId:g.driver.companyMembershipId,legalEntityId:g.entity.id,expectedAcceptanceId:grant.acceptedOperationId,reason:"Synthetic two-process revoke"});
  await Promise.all(wires.map(w=>awaitClosed(w)));
 });
 expect(await mockDb.companyDriverEligibility.findUnique({where:{membershipId:g.driver.companyMembershipId}})).toMatchObject({enabled:true});
});
it("capability replacement/revocation preserves another company membership and its live HTTP session",async()=>{
 const g=await cashGroup(),first=await accept(g,g.driver),email=(await mockDb.user.findUniqueOrThrow({where:{id:g.driver.userId}})).email;
 const sourceLogin=await loginUser({email,password}),other=await admin();await authorizeCompanyDelegator(mockDb,ownerRequest(other.companyMembershipId));
 const invitation=await createCompanyInvitation(mockDb,other.actor,{...inviteInput(),email});const joined=await acceptCompanyInvitation(mockDb,{operationId:randomUUID(),token:invitation.token},sourceLogin.token);
 const foreignLogin=await loginUser({email,password,companyMembershipId:joined.companyMembershipId}),foreignMembership=await mockDb.companyMembership.findUniqueOrThrow({where:{id:joined.companyMembershipId}}),foreignRoles=await mockDb.membershipRole.findMany({where:{membershipId:joined.companyMembershipId}});
 const p=await proposeCashCapabilityGrant(mockDb,actor(g.maker),proposal(g,g.driver,"local-driver-cash.v1",{warehouseIds:[g.warehouse.id,g.second.id],expectedAcceptanceId:first.result.acceptanceId}));const decision={operationId:randomUUID(),proposalId:p.proposalId,fingerprint:p.fingerprint,reason:"Synthetic replacement"};
 const r=await Promise.all([acceptCashCapabilityGrant(mockDb,actor(g.checker),decision),acceptCashCapabilityGrant(mockDb,actor(g.checker),decision)]);expect(r[0]).toEqual(r[1]);
 await revokeCashCapabilityGrant(mockDb,actor(g.maker),{operationId:randomUUID(),membershipId:g.driver.companyMembershipId,legalEntityId:g.entity.id,expectedAcceptanceId:decision.operationId,reason:"Synthetic selected-company removal"});
 expect(await mockDb.companyMembership.findUniqueOrThrow({where:{id:joined.companyMembershipId}})).toEqual(foreignMembership);expect(await mockDb.membershipRole.findMany({where:{membershipId:joined.companyMembershipId}})).toEqual(foreignRoles);
 const app=Fastify();app.get('/protected',{preHandler:fastifyAuth()},()=>({ok:true}));try{expect((await app.inject({method:'GET',url:'/protected',headers:{authorization:'Bearer '+foreignLogin.token}})).statusCode).toBe(200);}finally{await app.close();}
});
it("admitted cash work fences competing revoke; committed revoke rejects subsequent admission without partial effects",async()=>{
 const g=await pricedJourney(),base=mockDb,grant=(await pool.query('SELECT * FROM "CashCapabilityMembershipGrant" WHERE "membershipId"=$1',[g.driver.companyMembershipId])).rows[0];
 let release!:()=>void,signal!:()=>void;const gate=new Promise<void>(r=>{release=r}),locked=new Promise<void>(r=>{signal=r});let pid=0;
 mockDb=new Proxy(base,{get(target,key){if(key==='$transaction')return (work:any,options:any)=>base.$transaction(async tx=>{
  pid=Number((await tx.$queryRaw<any[]>`SELECT pg_backend_pid() AS pid`)[0].pid);
  const wrapped=new Proxy(tx,{get(value,name){if(name==='$queryRaw')return async(...args:any[])=>{const result=await (value.$queryRaw as any)(...args),text=Array.isArray(args[0])?args[0].join('?'):'';if(text.includes('FROM "Order"')&&text.includes('FOR UPDATE')){signal();await gate;}return result;};const v=(value as any)[name];return typeof v==='function'?v.bind(value):v;}});return work(wrapped);
 },options);const v=(target as any)[key];return typeof v==='function'?v.bind(target):v;}});
 const intent=cashIntent(g),business=executeRestrictedCash(actor(g.driver),'collect',intent);let revoke:Promise<any>|undefined;
 try{await locked;revoke=revokeCashCapabilityGrant(base,actor(g.checker),{operationId:randomUUID(),membershipId:g.driver.companyMembershipId,legalEntityId:g.entity.id,expectedAcceptanceId:grant.acceptedOperationId,reason:'Synthetic competing revoke'});
  let blocked=false;for(let i=0;i<30;i++){blocked=(await pool.query('SELECT EXISTS(SELECT 1 FROM pg_stat_activity WHERE $1::int=ANY(pg_blocking_pids(pid))) AS blocked',[pid])).rows[0].blocked;if(blocked)break;await new Promise(r=>setTimeout(r,30));}expect(blocked).toBe(true);release();expect(await business).toMatchObject({state:'held',amount:'100'});await revoke;
 }finally{release();await Promise.allSettled([business,...(revoke?[revoke]:[])]);mockDb=base;}
 expect(await mockDb.cashCollectionEvent.count({where:{cashCollection:{orderId:g.orderId}}})).toBe(2);await unchanged(()=>executeRestrictedCash(actor(g.driver),'collect',intent));
});
it("protected cash basis/receipts reject tampering and accepted retry retains original result",async()=>{
 const g=await pricedJourney(),intent=cashIntent(g),collected=await executeRestrictedCash(actor(g.driver),'collect',intent);
 for(const sql of ['UPDATE "RestrictedCashState" SET amount=amount+1','UPDATE "RestrictedCashReceipt" SET result=\'{}\'','DELETE FROM "RestrictedCashReceipt"','TRUNCATE "RestrictedCashReceipt"']){const before=await graphDigest();await expect(pool.query(sql)).rejects.toThrow();expect(await graphDigest()).toBe(before);}
 expect(await executeRestrictedCash(actor(g.driver),'collect',intent)).toEqual(collected);
});
import cashRoutes from "../../src/modules/orders-core/transport/routes/cash.routes";
it("actual restricted cash HTTP contracts need selected sessions and accepted capability, without broad shipment keys",async()=>{
 const g=await pricedJourney(),driverLogin=await loginUser({email:(await mockDb.user.findUniqueOrThrow({where:{id:g.driver.userId}})).email,password}),adminLogin=await loginUser({email:(await mockDb.user.findUniqueOrThrow({where:{id:g.userId}})).email,password});
 for(const key of ['shipment.view','shipment.update','shipment.assignCourier','cash.collect'])expect(driverLogin.user.permissionCodes).not.toContain(key);
 const app=Fastify();await app.register(cashRoutes,{prefix:'/api/orders'});const path='/api/orders/'+g.orderId+'/cash/collect',payload={operationId:randomUUID(),kind:'service_charge',obligationId:g.price.id};
 try{const before=await graphDigest();expect((await app.inject({method:'POST',url:path,payload})).statusCode).toBe(401);expect((await app.inject({method:'POST',url:path,payload,headers:{authorization:'Bearer '+adminLogin.token}})).statusCode).toBe(403);expect(await graphDigest()).toBe(before);
  const response=await app.inject({method:'POST',url:path,payload,headers:{authorization:'Bearer '+driverLogin.token}});expect(response.statusCode).toBe(200);expect(response.json()).toMatchObject({success:true,order:{amount:'100',holderMembershipId:g.driver.companyMembershipId}});
  const confirmed=await graphDigest(),retry=await app.inject({method:'POST',url:path,payload,headers:{authorization:'Bearer '+driverLogin.token}});expect(retry.json()).toEqual(response.json());expect(await graphDigest()).toBe(confirmed);
 }finally{await app.close();}
});
it("parcel reassignment does not strand the original recorded cash holder or silently move cash",async()=>{
 const g=await pricedJourney(),collected=await executeRestrictedCash(actor(g.driver),'collect',cashIntent(g));
 const invitation=await createCompanyDriverInvitation(mockDb,g.actor,{operationId:randomUUID(),email:randomUUID()+'@example.invalid',profileRevision:'local-driver.v1',reason:'Synthetic reassignment actor'}),replacement=await acceptCompanyDriverInvitation(mockDb,{operationId:randomUUID(),token:invitation.token,name:'Synthetic replacement driver',password});
 const o=await mockDb.order.findUniqueOrThrow({where:{id:g.orderId}});await assignDriversBulk({actor:actor(g.dispatcher),orderIds:[g.orderId],driverId:replacement.userId,type:'pickup',expectedStates:[{orderId:g.orderId,updatedAt:o.updatedAt.toISOString(),status:o.status,assignedDriverId:o.assignedDriverId,currentWarehouseId:o.currentWarehouseId}]});
 for(const status of ['pickup_in_progress','picked_up'])await updateDriverOrderStatus({operationId: require("node:crypto").randomUUID(), actor:actor(replacement),orderId:g.orderId,status:status as any});
 const s=await readWarehouseCustody(actor(replacement),g.orderId);await physical(g,replacement,'pickup-offer',{pickupTrackingId:s.pickupTrackingId,destinationWarehouseId:g.warehouse.id});
 expect((await mockDb.cashCollection.findUniqueOrThrow({where:{orderId_kind:{orderId:g.orderId,kind:'service_charge'}}})).currentHolderUserId).toBe(g.driver.userId);
 const offer=await executeRestrictedCash(actor(g.driver),'offer',cashIntent(g,{expectedEventId:collected.expectedEventId,recipientMembershipId:g.staff.companyMembershipId,recipientWarehouseId:g.warehouse.id}));
 const accepted=await executeRestrictedCash(actor(g.staff),'accept',cashIntent(g,{offerId:offer.offerId,expectedEventId:offer.expectedEventId}));expect(accepted).toMatchObject({holderMembershipId:g.staff.companyMembershipId,holderWarehouseId:g.warehouse.id,amount:'100'});
});

import {submitProofForActor} from "../../src/modules/orders-core/proofs/proof";
async function deliveryProof(g:any){const {PNG}=require("pngjs"),buffer=PNG.sync.write({width:2,height:2,data:Buffer.alloc(16,255)});const intent={actor:actor(g.driver),orderId:g.orderId,body:{submissionId:randomUUID(),stage:"delivery",signedBy:"Synthetic payer",clientCapturedAt:"2026-01-01T00:00:00.000Z",signaturePaths:["1,2;3,4"]},file:{buffer,size:buffer.length,mimetype:"image/png",originalname:"synthetic.png"}};const result=await submitProofForActor(intent);expect(await submitProofForActor(intent)).toEqual(result);return {intent,result};}
it("DOM-06 instruction fresh retries, conflicts, foreign bill-to and no creation-seeded collectible rows",async()=>{
 const g=await pricedJourney();expect(await bindServicePaymentInstruction(g.maker,g.instructionIntent)).toEqual(g.instruction);
 await unchanged(()=>bindServicePaymentInstruction(g.maker,{...g.instructionIntent,collectionParty:"RECIPIENT"}));await unchanged(()=>bindServicePaymentInstruction(actor(g.driver),g.instructionIntent));
 await unchanged(()=>bindServicePaymentInstruction(g.maker,{...g.instructionIntent,operationId:randomUUID(),billToId:randomUUID()}));
 expect(await mockDb.cashCollection.count({where:{orderId:g.orderId}})).toBe(1);expect(await mockDb.cashCollectionEvent.count({where:{cashCollection:{orderId:g.orderId},eventType:"expected"}})).toBe(1);
});
it("DOM-06 recipient timing permits scoped warehouse collection but denies early driver; sender cannot collect after pickup",async()=>{
 const g=await pricedJourney("RECIPIENT");await unchanged(()=>executeRestrictedCash(actor(g.driver),"collect",cashIntent(g)));
 await warehouseOffer(g);await physical(g,g.staff,"intake",{warehouseId:g.warehouse.id});const c=await executeRestrictedCash(actor(g.staff),"collect",cashIntent(g,{warehouseId:g.warehouse.id}));expect(c.amount).toBe("100");
 const settled=await executeRestrictedCash(actor(g.clerk),"settle",cashIntent(g,{expectedEventId:c.expectedEventId}));expect(settled.state).toBe("settled");
});
it("DOM-06 recipient delivery stays blocked until exact collection; wrong stage permission cannot collect",async()=>{
 const g=await pricedJourney("RECIPIENT");await warehouseOffer(g);await physical(g,g.staff,"intake",{warehouseId:g.warehouse.id});await physical(g,g.staff,"last-mile-offer",{warehouseId:g.warehouse.id,driverMembershipId:g.driver.companyMembershipId});await physical(g,g.driver,"last-mile-accept");
 const proof=await deliveryProof(g);await unchanged(()=>physical(g,g.driver,"deliver",{proofSubmissionId:proof.intent.body.submissionId}));
 const c=await executeRestrictedCash(actor(g.driver),"collect",cashIntent(g));await physical(g,g.driver,"deliver",{proofSubmissionId:proof.intent.body.submissionId});expect(c.amount).toBe("100");
});
async function revision(g:any){return acceptOrderPrice(g.maker,{orderId:g.orderId,operationId:randomUUID(),reason:"Synthetic reasoned price revision"});}
const revisionIntent=(g:any,p:any)=>({orderId:g.orderId,operationId:randomUUID(),snapshotId:p.id,contentHash:p.contentHash,reason:"Independent untouched revision"});
it("DOM-06 independently approved untouched revision preserves history and rejects obsolete collection/invoice authority",async()=>{
 const g=await pricedJourney(),p=await revision(g);expect(p.state).toBe("approval_required");const v=revisionIntent(g,p);await approveOrderPrice(g.pricingChecker,v);expect((await approveOrderPrice(g.pricingChecker,v)).id).toBe(p.id);
 await unchanged(()=>executeRestrictedCash(actor(g.driver),"collect",cashIntent(g)));await unchanged(()=>issueAcceptedOrderInvoice(g.maker,{orderId:g.orderId,operationId:randomUUID(),priceApprovalId:g.price.id,reason:"Obsolete invoice"}));
 const c=await executeRestrictedCash(actor(g.driver),"collect",cashIntent(g,{obligationId:p.id}));expect(c.amount).toBe("100");
 expect((await pool.query('SELECT count(*) FROM "OrderServiceCashObligation" WHERE "orderId"=$1',[g.orderId])).rows[0].count).toBe("2");expect((await acceptOrderPrice(g.maker,g.priceIntent)).id).toBe(g.price.id);
 await unchanged(()=>approveOrderPrice(g.pricingChecker,{...v,operationId:randomUUID()}));
});
it("DOM-06 revision versus collection serializes one monetary authority without partial approval or duplicate collection",async()=>{
 const g=await pricedJourney(),p=await revision(g),v=revisionIntent(g,p),r=await Promise.allSettled([approveOrderPrice(g.pricingChecker,v),executeRestrictedCash(actor(g.driver),"collect",cashIntent(g))]);expect(r.filter(x=>x.status==="fulfilled")).toHaveLength(1);
 const o=await mockDb.order.findUniqueOrThrow({where:{id:g.orderId}}),c=await mockDb.cashCollection.findUniqueOrThrow({where:{orderId_kind:{orderId:g.orderId,kind:"service_charge"}}});
 if(r[0].status==="fulfilled"){expect(o.currentPriceApprovalId).toBe(p.id);expect(c.status).toBe("expected");expect(await mockDb.cashCustodyOperation.count({where:{orderId:g.orderId}})).toBe(0);}else{expect(o.currentPriceApprovalId).toBe(g.price.id);expect(c.status).toBe("held");expect(await mockDb.orderPriceApproval.count({where:{snapshotId:p.id}})).toBe(0);}
});
it("DOM-06 pending reservation and uncertain attempt freeze revisions even without successful payment",async()=>{
 const g=await pricedJourney(),p=await revision(g);const config=await mockDb.paymentProviderConfig.create({data:{companyId:g.companyId,provider:"CLICK",environment:"TEST",secretEncrypted:"synthetic-unusable",secretMasked:"synthetic",callbackPath:"/synthetic",isEnabled:false}});
 const intent=await mockDb.paymentIntent.create({data:{companyId:g.companyId,orderId:g.orderId,provider:"CLICK",providerConfigId:config.id,environment:"TEST",amountMinor:10000n,currency:"UZS",idempotencyKey:randomUUID(),status:"PENDING"}});
 await unchanged(()=>approveOrderPrice(g.pricingChecker,revisionIntent(g,p)));
 // The pending durable reservation is sufficient even with no provider call/attempt.
 expect(await mockDb.paymentAttempt.count({where:{paymentIntentId:intent.id}})).toBe(0);
 await mockDb.paymentIntent.update({where:{id:intent.id},data:{status:"PROCESSING"}});await mockDb.paymentAttempt.create({data:{paymentIntentId:intent.id,provider:"CLICK",status:"ERROR",errorCode:"SYNTHETIC_UNCERTAIN_TRANSPORT"}});await unchanged(()=>approveOrderPrice(g.pricingChecker,revisionIntent(g,p)));
});
it("DOM-06 injected publication failure rolls back approval, obligation, mirrors, audit and pointer; original retry succeeds",async()=>{
 const g=await pricedJourney(),p=await revision(g),v=revisionIntent(g,p);
 await pool.query(`CREATE FUNCTION cp_service_fail() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'Synthetic obligation rollback'; END $$; CREATE TRIGGER cp_service_fail BEFORE INSERT ON "OrderServiceCashObligation" FOR EACH ROW EXECUTE FUNCTION cp_service_fail()`);
 try{await unchanged(()=>approveOrderPrice(g.pricingChecker,v));}finally{await pool.query('DROP TRIGGER cp_service_fail ON "OrderServiceCashObligation"; DROP FUNCTION cp_service_fail()');}
 expect((await approveOrderPrice(g.pricingChecker,v)).id).toBe(p.id);
});
it("DOM-06 zero accepted price publishes noncollectible source and no cash collection",async()=>{
 const g=await pricedJourney("SENDER",0);await unchanged(()=>issueAcceptedOrderInvoice(g.maker,{orderId:g.orderId,operationId:randomUUID(),priceApprovalId:g.price.id,reason:"Noncollectible invoice remains unavailable"}));expect(await mockDb.cashCollection.count({where:{orderId:g.orderId}})).toBe(0);await unchanged(()=>executeRestrictedCash(actor(g.driver),"collect",cashIntent(g)));await warehouseOffer(g);
 expect((await pool.query('SELECT amount,"collectionId" FROM "OrderServiceCashObligation" WHERE "orderId"=$1',[g.orderId])).rows[0]).toEqual({amount:"0.0000",collectionId:null});
});

import {importOrdersFromCsv} from "../../src/modules/orders-core/import/order-import";
it("DOM-06 normal import preserves row receipts without Float cash seeds or duplicate row effects",async()=>{
 const g=await pricedJourney();const fields=['senderName','senderPhone','receiverName','receiverPhone','pickupAddress','dropoffAddress','serviceType','currency','weightKg','customerEntityId','senderAddressId','receiverAddressId'];
 const row=['Synthetic importer','+998900000001','Synthetic recipient','+998900000002','Synthetic A','Synthetic B','DOOR_TO_DOOR','UZS','2',g.body.customerEntityId,g.body.addresses.senderAddressId,g.body.addresses.receiverAddressId];
 const csvText=fields.join(',')+'\n'+row.join(','),request={actor:g.maker,csvText,operationId:randomUUID()};
 const first=await importOrdersFromCsv(request);expect(first.count).toBe(1);const id=first.orders[0].id;expect(await mockDb.cashCollection.count({where:{orderId:id}})).toBe(0);
 const retry=await importOrdersFromCsv(request);expect(retry.orders.map(o=>o.id)).toEqual([id]);expect(retry.replayedRows).toBe(1);await unchanged(()=>importOrdersFromCsv({...request,csvText:csvText.replace('Synthetic importer','Conflicting importer')}));
 const billTo=await bindOrderBillTo(g.maker,{orderId:id,operationId:randomUUID(),payerCustomerEntityId:g.body.customerEntityId,evidence:"Synthetic imported payer",reason:"Synthetic imported payer"});
 await bindServicePaymentInstruction(g.maker,{orderId:id,operationId:randomUUID(),billToId:billTo.id,method:"CASH",collectionParty:"SENDER",evidence:"Synthetic imported instruction",reason:"Synthetic imported instruction"});
 const accepted=await acceptOrderPrice(g.maker,{orderId:id,operationId:randomUUID(),reason:"Synthetic imported price"});expect(accepted.total).toBe("100.0000");expect(await mockDb.cashCollection.count({where:{orderId:id}})).toBe(1);
});
it("DOM-06 sender pickup requires exact collection; legacy unproved obligations are not adopted",async()=>{
 const g=await pricedJourney();await updateDriverOrderStatus({operationId: require("node:crypto").randomUUID(), actor:actor(g.driver),orderId:g.orderId,status:"pickup_in_progress"});await unchanged(()=>updateDriverOrderStatus({operationId: require("node:crypto").randomUUID(), actor:actor(g.driver),orderId:g.orderId,status:"picked_up"}));
 const untouched=await createOrderForActor({user:g.maker,body:{...g.body,operationId:randomUUID()}}),id=untouched.payload.order.id;
 const b=await bindOrderBillTo(g.maker,{orderId:id,operationId:randomUUID(),payerCustomerEntityId:g.body.customerEntityId,evidence:"Synthetic legacy comparison",reason:"Synthetic legacy comparison"});
 await bindServicePaymentInstruction(g.maker,{orderId:id,operationId:randomUUID(),billToId:b.id,method:"CASH",collectionParty:"SENDER",evidence:"Synthetic cash",reason:"Synthetic cash"});
 // Deliberately invalid pre-upgrade row: negative test only, never a connected prerequisite.
 await mockDb.cashCollection.create({data:{orderId:id,kind:"service_charge",expectedAmount:100,currency:"UZS"}});
 await unchanged(()=>acceptOrderPrice(g.maker,{orderId:id,operationId:randomUUID(),reason:"Legacy must not be adopted"}));
});

it("DOM-06 concurrent instruction and initial acceptance publish one obligation; lost acknowledgement retries original result",async()=>{
 const g=await pricedJourney(),made=await createOrderForActor({user:g.maker,body:{...g.body,operationId:randomUUID()}}),orderId=made.payload.order.id;
 const billTo=await bindOrderBillTo(g.maker,{orderId,operationId:randomUUID(),payerCustomerEntityId:g.body.customerEntityId,evidence:"Synthetic duplicate payer",reason:"Synthetic duplicate payer"});
 const input={orderId,operationId:randomUUID(),billToId:billTo.id,method:"CASH",collectionParty:"SENDER",evidence:"Synthetic immutable instruction",reason:"Synthetic instruction"};
 const instructions=await Promise.all([bindServicePaymentInstruction(g.maker,input),bindServicePaymentInstruction(g.maker,input)]);expect(instructions[0]).toEqual(instructions[1]);
 const v={orderId,operationId:randomUUID(),reason:"Synthetic concurrent acceptance"},prices=await Promise.all([acceptOrderPrice(g.maker,v),acceptOrderPrice(g.maker,v)]);expect(prices[0]).toEqual(prices[1]);
 expect((await pool.query('SELECT count(*) FROM "OrderServiceCashObligation" WHERE "orderId"=$1',[orderId])).rows[0].count).toBe("1");expect(await mockDb.cashCollection.count({where:{orderId}})).toBe(1);
 const collect=cashIntent(g);let confirmed:any;await expect((async()=>{confirmed=await executeRestrictedCash(actor(g.driver),"collect",collect);throw Error("Synthetic lost acknowledgement");})()).rejects.toThrow("Synthetic lost acknowledgement");const before=await graphDigest();expect(await executeRestrictedCash(actor(g.driver),"collect",collect)).toEqual(confirmed);expect(await graphDigest()).toBe(before);
});
it("DOM-06 source constraints and append-only evidence reject tampering without certifying legacy state",async()=>{
 const g=await pricedJourney();for(const table of ["OrderServicePaymentInstruction","OrderServiceCashObligation"]){
  const change=table==="OrderServicePaymentInstruction"?"reason='changed'":"amount=1";await unchanged(()=>pool.query('UPDATE "'+table+'" SET '+change+' WHERE "orderId"=$1',[g.orderId]));await unchanged(()=>pool.query('DELETE FROM "'+table+'" WHERE "orderId"=$1',[g.orderId]));await unchanged(()=>pool.query('TRUNCATE "'+table+'" CASCADE'));
 }
 await unchanged(()=>pool.query('INSERT INTO "OrderServiceCashObligation" ("priceApprovalId","tenantId","companyId","legalEntityId","orderId","instructionId","billToId","payerCustomerEntityId","policyVersionId",amount,currency,"collectionId") SELECT $1,"tenantId","companyId","legalEntityId","orderId","instructionId","billToId","payerCustomerEntityId","policyVersionId",amount,currency,"collectionId" FROM "OrderServiceCashObligation" WHERE "orderId"=$2',[randomUUID(),g.orderId]));
 expect((await pool.query("SELECT convalidated FROM pg_constraint WHERE conname='RestrictedCashState_service_basis_fk'")).rows[0].convalidated).toBe(false);
 expect((await acceptOrderPrice(g.maker,g.priceIntent)).id).toBe(g.price.id);
});

// DOM-06 deadline evidence uses actual provisioning/business services, not direct state writes.
async function deadlinePolicy(g:any,fee="0",zero=false) {
 const p=await proposeBillingPolicy(g.maker,{operationId:randomUUID(),reason:"Explicit synthetic deadline-state calculation policy",content:syntheticBillingPolicy({
  billing:{mode:"manual",eligibleOrderStates:["pending","assigned","pickup_in_progress","picked_up","at_warehouse","in_transit","out_for_delivery","delivered"],dueDays:7,numberPrefix:"SYNTHETIC"},
  fees:fee==="0"?[]:[{service:"synthetic_explicit_fee",amount:fee}],discounts:zero?[{code:"synthetic_free",type:"percent",value:"100"}]:[],tax:{treatment:"exclusive_percent",rate:"0",authorityReference:"SYNTHETIC TEST ONLY"}})});
 await decideBillingPolicy(g.pricingChecker,{versionId:p.id,contentHash:p.contentHash,operationId:randomUUID(),decision:"approved",reason:"Independent synthetic deadline policy"});
}
async function deadlineTransition(g:any,party:string,existingProof?:any) {
 if(party==="SENDER")return updateDriverOrderStatus({operationId: require("node:crypto").randomUUID(), actor:actor(g.driver),orderId:g.orderId,status:"picked_up"});
 const proof=existingProof??await deliveryProof(g);return physical(g,g.driver,"deliver",{proofSubmissionId:proof.intent.body.submissionId});
}
async function beforeDeadline(g:any,party:string) {
 if(party==="SENDER"){await updateDriverOrderStatus({operationId: require("node:crypto").randomUUID(), actor:actor(g.driver),orderId:g.orderId,status:"pickup_in_progress"});return;}
 await warehouseOffer(g);await physical(g,g.staff,"intake",{warehouseId:g.warehouse.id});await physical(g,g.staff,"last-mile-offer",{warehouseId:g.warehouse.id,driverMembershipId:g.driver.companyMembershipId});await physical(g,g.driver,"last-mile-accept");
}
it.each(["SENDER","RECIPIENT"])("DOM-06 deadline zero %s rejects late positive revision; zero revisions and historical retries survive",async party=>{
 const g=await pricedJourney(party,0);await beforeDeadline(g,party);await deadlineTransition(g,party);await deadlinePolicy(g);
 const p=await revision(g),v=revisionIntent(g,p);
 await unchanged(async()=>{try{await approveOrderPrice(g.pricingChecker,v);}catch(error:any){expect(error.code).toBe("CASH_COLLECTION_WINDOW_CLOSED");throw error;}});
 expect((await mockDb.order.findUniqueOrThrow({where:{id:g.orderId}})).currentPriceApprovalId).toBe(g.price.id);
 expect(await mockDb.orderPriceApproval.count({where:{snapshotId:p.id}})).toBe(0);
 const before=await graphDigest();expect((await acceptOrderPrice(g.maker,g.priceIntent)).id).toBe(g.price.id);
 expect((await bindServicePaymentInstruction(g.maker,g.instructionIntent)).id).toBe(g.instruction.id);expect(await graphDigest()).toBe(before);
 await deadlinePolicy(g,"0",true);const zero=await revision(g),z=revisionIntent(g,zero);expect((await approveOrderPrice(g.pricingChecker,z)).total).toBe("0.0000");
 const confirmed=await graphDigest();expect((await approveOrderPrice(g.pricingChecker,z)).id).toBe(zero.id);expect(await graphDigest()).toBe(confirmed);
 expect(await mockDb.cashCollection.count({where:{orderId:g.orderId}})).toBe(0);
 expect((await pool.query('SELECT count(*) FROM "OrderServiceCashObligation" WHERE "orderId"=$1 AND amount>0',[g.orderId])).rows[0].count).toBe("0");
});
it.each(["SENDER","RECIPIENT"])("DOM-06 deadline late initial %s binding rejects before first cash acceptance",async party=>{
 const g=await pricedJourney(party,0,{tariffPrice:0}),made=await createOrderForActor({user:g.maker,body:{...g.body,operationId:randomUUID()}}),orderId=made.payload.order.id;
 const o=await mockDb.order.findUniqueOrThrow({where:{id:orderId}});expect(o.serviceCharge).toBeNull();expect(await mockDb.cashCollection.count({where:{orderId}})).toBe(0);
 await assignDriversBulk({actor:actor(g.dispatcher),orderIds:[orderId],driverId:g.driver.userId,type:"pickup",expectedStates:[{orderId,updatedAt:o.updatedAt.toISOString(),status:o.status,assignedDriverId:o.assignedDriverId,currentWarehouseId:o.currentWarehouseId}]});
 const work={...g,orderId};await beforeDeadline(work,party);await deadlineTransition(work,party);await deadlinePolicy(g,"100");
 const b=await bindOrderBillTo(g.maker,{orderId,operationId:randomUUID(),payerCustomerEntityId:g.body.customerEntityId,evidence:"Synthetic late payer",reason:"Synthetic late payer"});
 const input={orderId,operationId:randomUUID(),billToId:b.id,method:"CASH",collectionParty:party,evidence:"Synthetic late instruction",reason:"Synthetic late instruction"};
 await unchanged(async()=>{try{await bindServicePaymentInstruction(g.maker,input);}catch(error:any){expect(error.code).toBe("CASH_COLLECTION_WINDOW_CLOSED");throw error;}});
 expect((await pool.query('SELECT count(*) FROM "OrderServicePaymentInstruction" WHERE "orderId"=$1',[orderId])).rows[0].count).toBe("0");
 expect((await pool.query('SELECT count(*) FROM "OrderServiceCashObligation" WHERE "orderId"=$1',[orderId])).rows[0].count).toBe("0");
 expect((await mockDb.order.findUniqueOrThrow({where:{id:orderId}})).currentPriceApprovalId).toBeNull();
});

it.each(["SENDER","RECIPIENT"])("DOM-06 deadline timely initial %s instruction requires a first accepted basis before transition",async party=>{
 const g=await pricedJourney(party,0,{tariffPrice:0}),made=await createOrderForActor({user:g.maker,body:{...g.body,operationId:randomUUID()}}),orderId=made.payload.order.id;
 const o=await mockDb.order.findUniqueOrThrow({where:{id:orderId}});
 await assignDriversBulk({actor:actor(g.dispatcher),orderIds:[orderId],driverId:g.driver.userId,type:"pickup",expectedStates:[{orderId,updatedAt:o.updatedAt.toISOString(),status:o.status,assignedDriverId:o.assignedDriverId,currentWarehouseId:o.currentWarehouseId}]});
 const b=await bindOrderBillTo(g.maker,{orderId,operationId:randomUUID(),payerCustomerEntityId:g.body.customerEntityId,evidence:"Synthetic timely payer",reason:"Synthetic timely payer"});
 await bindServicePaymentInstruction(g.maker,{orderId,operationId:randomUUID(),billToId:b.id,method:"CASH",collectionParty:party,evidence:"Synthetic timely instruction",reason:"Synthetic timely instruction"});
 const work={...g,orderId};await beforeDeadline(work,party);const proof=party==="RECIPIENT"?await deliveryProof(work):undefined;
 await unchanged(async()=>{try{await deadlineTransition(work,party,proof);}catch(error:any){expect(error.code).toBe("CASH_SERVICE_OBLIGATION_REQUIRED");throw error;}});
 await deadlinePolicy(g,"100");const input={orderId,operationId:randomUUID(),reason:"Synthetic timely first acceptance"},price=await acceptOrderPrice(g.maker,input);
 expect(price.total).toBe("100.0000");expect((await acceptOrderPrice(g.maker,input)).id).toBe(price.id);
 await unchanged(async()=>{try{await deadlineTransition(work,party,proof);}catch(error:any){expect(error.code).toBe("CASH_SERVICE_COLLECTION_REQUIRED");throw error;}});
 expect((await pool.query('SELECT amount FROM "OrderServiceCashObligation" WHERE "orderId"=$1',[orderId])).rows[0].amount).toBe("100.0000");
});

it.each([["SENDER","publication"],["SENDER","transition"],["RECIPIENT","publication"],["RECIPIENT","transition"]])("DOM-06 deadline race %s %s locks first",async(party,first)=>{
 const g=await pricedJourney(party,0);await beforeDeadline(g,party);const proof=party==="RECIPIENT"?await deliveryProof(g):undefined;
 await deadlinePolicy(g);const p=await revision(g),v=revisionIntent(g,p),base=mockDb;
 const auditBefore=await mockDb.financeAuditEvent.count(),trackingBefore=await mockDb.tracking.count();
 let release!:()=>void,signal!:()=>void;const gate=new Promise<void>(r=>{release=r}),locked=new Promise<void>(r=>{signal=r});let paused=false,pid=0;
 mockDb=new Proxy(base,{get(target,key){if(key==='$transaction')return (work:any,options:any)=>base.$transaction(async tx=>{
  const wrapped=new Proxy(tx,{get(value,name){if(name==='$queryRaw')return async(...args:any[])=>{const result=await (value.$queryRaw as any)(...args),text=Array.isArray(args[0])?args[0].join('?'):args[0]?.sql??'';
   if(!paused&&text.includes('FROM "Order"')&&text.includes('FOR UPDATE')){paused=true;pid=Number((await value.$queryRaw<any[]>`SELECT pg_backend_pid() AS pid`)[0].pid);signal();await gate;}return result;};const valueFn=(value as any)[name];return typeof valueFn==='function'?valueFn.bind(value):valueFn;}});return work(wrapped);
 },options);const value=(target as any)[key];return typeof value==='function'?value.bind(target):value;}});
 const publication=()=>approveOrderPrice(g.pricingChecker,v),transition=()=>deadlineTransition(g,party,proof);
 const settled=(work:()=>Promise<any>)=>work().then(value=>({ok:true,value,error:null as any}),error=>({ok:false,value:null,error}));
 const leader=settled(first==="publication"?publication:transition);let follower:Promise<any>|undefined,timer:NodeJS.Timeout|undefined;
 try{
  await Promise.race([locked,new Promise((_,reject)=>{timer=setTimeout(()=>reject(Error("Deadline Order lock barrier timeout")),4000);})]);clearTimeout(timer);
  follower=settled(first==="publication"?transition:publication);let blocked=false;
  for(let i=0;i<40;i++){blocked=(await pool.query('SELECT EXISTS(SELECT 1 FROM pg_stat_activity WHERE $1::int=ANY(pg_blocking_pids(pid))) AS blocked',[pid])).rows[0].blocked;if(blocked)break;await new Promise(r=>setTimeout(r,15));}
  expect(blocked).toBe(true);release();const a=await leader,b=await follower;expect(a.ok).toBe(true);expect(b.ok).toBe(false);
  const order=await base.order.findUniqueOrThrow({where:{id:g.orderId}}),deadline=party==="SENDER"?"picked_up":"delivered",before=party==="SENDER"?"pickup_in_progress":"out_for_delivery";
  if(first==="transition"){
   expect(b.error.code).toBe("CASH_COLLECTION_WINDOW_CLOSED");expect(order.status).toBe(deadline);expect(order.currentPriceApprovalId).toBe(g.price.id);
   expect(await base.orderPriceApproval.count({where:{snapshotId:p.id}})).toBe(0);expect(await base.financeAuditEvent.count()).toBe(auditBefore);expect(await base.cashCollection.count({where:{orderId:g.orderId}})).toBe(0);
  }else{
   expect(order.status).toBe(before);expect(order.currentPriceApprovalId).toBe(p.id);expect(await base.tracking.count()).toBe(trackingBefore);
   expect(await base.cashCollection.count({where:{orderId:g.orderId,status:"expected"}})).toBe(1);
   await unchanged(()=>deadlineTransition(g,party,proof)); // A fresh expected-state read still cannot bypass uncollected positive money.
  }
  expect((await pool.query('SELECT count(*) FROM "OrderServiceCashObligation" WHERE "orderId"=$1 AND amount>0',[g.orderId])).rows[0].count).toBe(first==="publication"?"1":"0");
 }finally{clearTimeout(timer);release();await Promise.allSettled([leader,...(follower?[follower]:[])]);mockDb=base;}
});


// Administration-only actual HTTP injection + PostgreSQL. No cash execution,
// real owner key, network listener or browser. Existing fixture entrypoints
// provision synthetic prerequisites; roles/scopes are compared after every change.
import identityRoutes from "../../src/modules/identity-access/transport/fastify-routes";
import pricingRoutes from "../../src/modules/pricing-core/transport/fastify-routes";
import { loadAccessSnapshot } from "../../src/modules/identity-access/access-control";
let ui:any,uiApp:ReturnType<typeof Fastify>,uiMakerToken:string,uiCheckerToken:string;
const cashRead=(view:string,kind="proposer",extra="")=>`/api/auth/company-cash-capabilities?view=${view}&kind=${kind}${extra}`;
async function cashHttp(url:string,token?:string,body?:any){const r=await uiApp.inject({method:body?"POST":"GET",url,headers:token?{authorization:`Bearer ${token}`}:{},...(body?{payload:body}:{})});return {status:r.statusCode,data:r.json(),cache:r.headers["cache-control"]};}
async function cashReadUnchanged(url:string,token?:string,status=200){const before=await graphDigest(),r=await cashHttp(url,token);expect(r.status).toBe(status);expect(await graphDigest()).toBe(before);if(status===200)expect(r.cache).toBe("no-store");expect(JSON.stringify(r.data)).not.toMatch(/passwordHash|tokenHash|operatorKeyFingerprint|publicKeyPem|"token"/);return r.data;}
async function cashDenied(url:string,token:string,body:any,status:number){const before=await graphDigest(),r=await cashHttp(url,token,body);expect(r.status).toBe(status);expect(await graphDigest()).toBe(before);return r.data;}
const cashPost="/api/auth/company-cash-capabilities/proposals",cashAccept="/api/auth/company-cash-capabilities/accept",cashRevoke="/api/auth/company-cash-capabilities/revoke";
async function uiLogin(m:any,pass:string){const u=await mockDb.user.findUniqueOrThrow({where:{id:m.userId}}),r=await cashHttp("/api/auth/login",undefined,{email:u.email,password:pass,companyMembershipId:m.companyMembershipId});expect(r.status).toBe(200);return r.data.token;}
let uiProposal:any,uiAcceptance:any,uiBase:any;
it("cash UI HTTP: accepted ceiling, named resources, eligible profiles and no read writes",async()=>{
 ui=await cashGroup();await cashOwner(ui,ui.maker,"checker",[ui.warehouse.id,ui.second.id]);uiApp=Fastify({logger:false});await uiApp.register(identityRoutes,{prefix:"/api/auth",rateLimiter:{consume:async({limit,windowMs}:any)=>({allowed:true,count:1,remaining:limit-1,limit,resetAfterMs:windowMs,backend:"local"})}} as any);await uiApp.ready();
 uiMakerToken=await uiLogin(ui.maker,ui.makerPassword);uiCheckerToken=await uiLogin(ui.checker,ui.checkerPassword);
 const c=await cashReadUnchanged(cashRead("ceiling"),uiMakerToken);expect(c.revision).toBe("cash-delegation.v1");expect(c.legalEntity.id).toBe(ui.entity.id);expect(c.warehouses.map((x:any)=>x.name)).toContain(ui.warehouse.name);expect(c.profiles).toHaveLength(3);
 const r=await cashReadUnchanged(cashRead("recipients"),uiMakerToken),driver=r.items.find((x:any)=>x.membershipId===ui.driver.companyMembershipId),staff=r.items.find((x:any)=>x.membershipId===ui.staff.companyMembershipId);
 expect(driver.profiles.map((x:any)=>x.revision)).toEqual(["local-driver-cash.v1"]);expect(staff.profiles.find((x:any)=>x.revision==="warehouse-cash.v1").warehouseIds).toEqual([ui.warehouse.id]);expect(r.items.some((x:any)=>x.membershipId===ui.maker.companyMembershipId)).toBe(false);
 uiBase={roles:await mockDb.membershipRole.findMany({orderBy:[{membershipId:"asc"},{roleId:"asc"}]}),scopes:await mockDb.membershipScope.findMany({orderBy:{id:"asc"}})};
},30000);
it("cash UI HTTP: ordinary authority, foreign cursor, unknown fields and bounded pagination deny",async()=>{
 const root=await uiLogin(ui,password);await cashReadUnchanged(cashRead("ceiling"),root,403);await cashReadUnchanged(cashRead("ceiling"),undefined,401);await cashReadUnchanged(cashRead("ceiling")+"&companyId="+ui.companyId,uiMakerToken,400);await cashReadUnchanged(cashRead("recipients")+"&limit=51",uiMakerToken,400);
 const p=await cashReadUnchanged(cashRead("recipients")+"&limit=1",uiMakerToken);expect(p.nextCursor).toBeTruthy();await cashReadUnchanged(cashRead("recipients")+"&cursor="+encodeURIComponent(p.nextCursor),uiCheckerToken,403);await cashReadUnchanged(cashRead("grants","checker")+"&cursor="+encodeURIComponent(p.nextCursor),uiCheckerToken,400);
 const foreign=await cashGroup(),foreignToken=await uiLogin(foreign.maker,foreign.makerPassword);expect((await cashReadUnchanged(cashRead("proposals"),foreignToken)).items).toHaveLength(0);await cashReadUnchanged(cashRead("recipients")+"&cursor="+encodeURIComponent(p.nextCursor),foreignToken,400);
 // Additional prerequisites do not form part of the original base comparison.
 uiBase={roles:await mockDb.membershipRole.findMany({orderBy:[{membershipId:"asc"},{roleId:"asc"}]}),scopes:await mockDb.membershipScope.findMany({orderBy:{id:"asc"}})};
 ui.foreign=foreign;
},30000);
it("cash UI HTTP: foreign resources, wrong base and rejected proposal leave complete graph unchanged",async()=>{
 await cashDenied(cashPost,uiMakerToken,proposal(ui,ui.foreign.driver),403);await cashDenied(cashPost,uiMakerToken,proposal(ui,ui.driver,"local-driver-cash.v1",{legalEntityId:ui.foreign.entity.id}),403);await cashDenied(cashPost,uiMakerToken,proposal(ui,ui.driver,"local-driver-cash.v1",{warehouseIds:[ui.foreign.warehouse.id]}),403);await cashDenied(cashPost,uiMakerToken,proposal(ui,ui.staff),403);await cashDenied(cashPost,uiMakerToken,proposal(ui,ui.driver,"warehouse-cash.v1"),403);await cashDenied(cashPost,uiMakerToken,proposal(ui,ui.driver,"local-driver-cash.v1",{kinds:["cod"]}),403);
});
it("cash UI HTTP: exact proposal, matching/conflicting retry and independent inspection",async()=>{
 const v=proposal(ui,ui.driver),r=await cashHttp(cashPost,uiMakerToken,v);expect(r.status).toBe(201);uiProposal={...r.data,input:v};const before=await graphDigest();expect((await cashHttp(cashPost,uiMakerToken,v)).data).toEqual(r.data);expect(await graphDigest()).toBe(before);expect((await cashDenied(cashPost,uiMakerToken,{...v,reason:"Conflicting content"},409)).code).toBe("CASH_CAPABILITY_INTENT_CONFLICT");
 const queue=await cashReadUnchanged(cashRead("proposals","checker"),uiCheckerToken),p=queue.items.find((x:any)=>x.proposalId===r.data.proposalId);expect(p.independent).toBe(true);expect(p.profileRevisions).toEqual(v.profileRevisions);expect(p.warehouseIds).toEqual(v.warehouseIds);expect(p.kinds).toEqual(v.kinds);expect(p.fingerprint).toBe(r.data.fingerprint);expect(p.expectedAcceptanceId).toBeNull();expect(p.state).toBe("pending");
});
it("cash UI HTTP: self approval denied, independent acceptance and managed read preserve base",async()=>{
 const v={operationId:randomUUID(),proposalId:uiProposal.proposalId,fingerprint:uiProposal.fingerprint,reason:"Independent synthetic decision"};expect((await cashDenied(cashAccept,uiMakerToken,v,403)).code).toBe("CASH_CAPABILITY_INDEPENDENT_CHECKER_REQUIRED");const r=await cashHttp(cashAccept,uiCheckerToken,v);expect(r.status).toBe(201);uiAcceptance=r.data;const before=await graphDigest();expect((await cashHttp(cashAccept,uiCheckerToken,v)).data).toEqual(r.data);expect(await graphDigest()).toBe(before);await cashDenied(cashAccept,uiCheckerToken,{...v,reason:"Different retry"},409);
 expect((await cashReadUnchanged(cashRead("grants"),uiMakerToken)).items.find((x:any)=>x.membershipId===ui.driver.companyMembershipId)).toMatchObject({acceptanceId:v.operationId,enabled:true});expect(await requireAcceptedDriver(mockDb,ui,ui.driver.companyMembershipId,"local")).toMatchObject({userId:ui.driver.userId});
 expect(await mockDb.membershipRole.findMany({orderBy:[{membershipId:"asc"},{roleId:"asc"}]})).toEqual(uiBase.roles);expect(await mockDb.membershipScope.findMany({orderBy:{id:"asc"}})).toEqual(uiBase.scopes);
});
it("cash UI HTTP: warehouse and settlement supplements, independently accepted replacement and revocation",async()=>{
 for(const [target,profile] of [[ui.staff,"warehouse-cash.v1"],[ui.clerk,"cash-settlement-checker.v1"]]){const p=await cashHttp(cashPost,uiMakerToken,proposal(ui,target,profile as string));expect(p.status).toBe(201);expect((await cashHttp(cashAccept,uiCheckerToken,{operationId:randomUUID(),...p.data,reason:"Independent supplement"})).status).toBe(201);}
 const p=await cashHttp(cashPost,uiMakerToken,proposal(ui,ui.driver,"local-driver-cash.v1",{warehouseIds:[ui.second.id],expectedAcceptanceId:uiAcceptance.acceptanceId}));expect(p.status).toBe(201);expect((await cashReadUnchanged(cashRead("grants"),uiMakerToken)).items.find((x:any)=>x.membershipId===ui.driver.companyMembershipId).acceptanceId).toBe(uiAcceptance.acceptanceId);
 const replaced=await cashHttp(cashAccept,uiCheckerToken,{operationId:randomUUID(),...p.data,reason:"Independent replacement"});expect(replaced.status).toBe(201);
 const v={operationId:randomUUID(),membershipId:ui.driver.companyMembershipId,legalEntityId:ui.entity.id,expectedAcceptanceId:replaced.data.acceptanceId,reason:"Immediate controlled revoke"};expect((await cashHttp(cashRevoke,uiMakerToken,v)).status).toBe(200);const before=await graphDigest();expect((await cashHttp(cashRevoke,uiMakerToken,v)).status).toBe(200);expect(await graphDigest()).toBe(before);
 expect((await cashReadUnchanged(cashRead("grants"),uiMakerToken)).items.find((x:any)=>x.membershipId===ui.driver.companyMembershipId).enabled).toBe(false);expect(await mockDb.membershipRole.findMany({orderBy:[{membershipId:"asc"},{roleId:"asc"}]})).toEqual(uiBase.roles);expect(await mockDb.membershipScope.findMany({orderBy:{id:"asc"}})).toEqual(uiBase.scopes);
});
it("cash UI HTTP: revoked accepted authority invalidates session and fresh reads/retries deny",async()=>{
 await cashOwner(ui,ui.maker,"proposer",[ui.warehouse.id,ui.second.id],undefined,"operator-revoke");await cashReadUnchanged(cashRead("ceiling"),uiMakerToken,401);uiMakerToken=await uiLogin(ui.maker,ui.makerPassword);await cashReadUnchanged(cashRead("ceiling"),uiMakerToken,403);await cashDenied(cashPost,uiMakerToken,uiProposal.input,403);await uiApp.close();
});

// Pricing UI: actual HTTP + PostgreSQL; existing controlled provisioning helper
// uses test-only owner keys and independently accepted financial profiles.
let pricingUi:any,pricingMakerToken:string,pricingCheckerToken:string,pricingOrder:string,pricingPayer:any,pricingBasis:any,pricingApproval:any,pricingPolicy:any;
const workflow=(view:string,permission="pricing.read",extra="")=>`/api/pricing/workflow?view=${view}&permission=${permission}${extra}`;
it("pricing UI HTTP: controlled actors publish tariff/policy and create normal order before payer and exact CASH basis",async()=>{
 pricingUi=await pricedJourney();
 uiApp=Fastify({logger:false});await uiApp.register(identityRoutes,{prefix:"/api/auth",rateLimiter:{consume:async({limit,windowMs}:any)=>({allowed:true,count:1,remaining:limit-1,limit,resetAfterMs:windowMs,backend:"local"})}} as any);await uiApp.register(pricingRoutes,{prefix:"/api/pricing"});await uiApp.ready();
 pricingMakerToken=await uiLogin({userId:pricingUi.maker.id,companyMembershipId:pricingUi.maker.companyMembershipId},pricingUi.pricingMakerPassword);
 pricingCheckerToken=await uiLogin({userId:pricingUi.pricingChecker.id,companyMembershipId:pricingUi.pricingChecker.companyMembershipId},pricingUi.pricingCheckerPassword);
 const draft={name:"Synthetic UI tariff",code:"UI-"+randomUUID().slice(0,8),description:"Explicit synthetic only",status:"draft",serviceType:"DOOR_TO_DOOR",priceType:"bucket",pricingStrategy:"FIXED_LANE",coverageType:"domestic",transportMode:"ROAD",originCountryCode:null,destinationCountryCode:null,routeTemplateId:null,currency:"UZS",priority:2,isDefault:true,customerEntityId:null,rates:[{zone:1,weightFromKg:0.01,weightToKg:100,price:150}],transitLegRates:[]};
 const created=await cashHttp("/api/pricing/tariff-plans",pricingMakerToken,draft);expect(created.status).toBe(201);const plan=created.data;
 const proposed={operationId:randomUUID(),expectedGeneration:plan.contentGeneration,reason:"Synthetic immutable tariff"},v=await cashHttp(`/api/pricing/tariff-plans/${plan.id}/versions`,pricingMakerToken,proposed);expect(v.status).toBe(201);
 expect((await cashHttp(`/api/pricing/tariff-plans/${plan.id}/versions`,pricingMakerToken,proposed)).data).toEqual(v.data);
 await cashDenied(`/api/pricing/tariff-plans/${plan.id}/versions/${v.data.id}/decision`,pricingMakerToken,{operationId:randomUUID(),contentSha256:v.data.contentSha256,decision:"approved",reason:"Forbidden self approval"},403);
 const d={operationId:randomUUID(),contentSha256:v.data.contentSha256,decision:"approved",reason:"Independent synthetic tariff"};expect((await cashHttp(`/api/pricing/tariff-plans/${plan.id}/versions/${v.data.id}/decision`,pricingCheckerToken,d)).status).toBe(201);
 const p={operationId:randomUUID(),reason:"Explicit synthetic zero tax policy",content:syntheticBillingPolicy({fees:[],discounts:[],tax:{treatment:"not_applicable",authorityReference:"SYNTHETIC ONLY"},billing:{mode:"manual",eligibleOrderStates:["pending","assigned","delivered"],dueDays:7,numberPrefix:"SYNTHETIC"}})};
 const policy=await cashHttp("/api/pricing/billing-policies",pricingMakerToken,p);expect(policy.status).toBe(201);pricingPolicy=policy.data;expect((await cashHttp("/api/pricing/billing-policies",pricingMakerToken,p)).data).toEqual(policy.data);
 await cashDenied("/api/pricing/billing-policies/decision",pricingMakerToken,{operationId:randomUUID(),versionId:policy.data.id,contentHash:policy.data.contentHash,decision:"approved",reason:"Forbidden self"},403);
 expect((await cashHttp("/api/pricing/billing-policies/decision",pricingCheckerToken,{operationId:randomUUID(),versionId:policy.data.id,contentHash:policy.data.contentHash,decision:"approved",reason:"Independent synthetic policy"})).status).toBe(201);
 const made=await createOrderForActor({user:pricingUi.maker,body:{...pricingUi.body,operationId:randomUUID()}});pricingOrder=made.payload.order.id;
 pricingPayer={operationId:randomUUID(),payerCustomerEntityId:pricingUi.body.customerEntityId,evidence:"Synthetic bill-to consent",reason:"Explicit payer"};const bill=await cashHttp(`/api/pricing/orders/${pricingOrder}/bill-to`,pricingMakerToken,pricingPayer);expect(bill.status).toBe(201);
 const instruction={operationId:randomUUID(),billToId:bill.data.id,method:"CASH",collectionParty:"SENDER",evidence:"Synthetic CASH consent",reason:"Explicit sender timing"};expect((await cashHttp(`/api/pricing/orders/${pricingOrder}/service-payment-instruction`,pricingMakerToken,instruction)).status).toBe(201);
 pricingBasis={operationId:randomUUID(),reason:"Exact approved standard"};const price=await cashHttp(`/api/pricing/orders/${pricingOrder}/price-acceptance`,pricingMakerToken,pricingBasis);expect(price.status).toBe(201);expect(price.data).toMatchObject({total:"150.0000",state:"accepted"});pricingApproval=price.data;
 const state=await cashReadUnchanged(workflow("order","billing.payers.bind","&id="+pricingOrder),pricingMakerToken);expect(state.obligation).toMatchObject({amount:"150.0000",currency:"UZS",priceApprovalId:price.data.id});expect(state.order.currentPriceApprovalId).toBe(price.data.id);
});
it("pricing UI HTTP: bounded owned version/policy/template/order reads are no-store and make no writes",async()=>{
 const plans=(await cashHttp("/api/pricing/tariff-plans?limit=20",pricingMakerToken)).data.data;const plan=plans.find((p:any)=>p.name==="Synthetic UI tariff");
 const v=await cashReadUnchanged(workflow("tariffs","pricing.read","&id="+plan.id),pricingMakerToken);expect(v.items[0]).toMatchObject({contentSha256:expect.any(String),independent:false,decision:{decision:"approved"}});expect(v.plan.approvedVersionId).toBe(v.items[0].id);
 const p=await cashReadUnchanged(workflow("policies","pricing.read","&limit=1"),pricingMakerToken);expect(p.nextCursor).toBeTruthy();await cashReadUnchanged(workflow("policies","pricing.read","&limit=1&cursor="+encodeURIComponent(p.nextCursor)),pricingMakerToken);
 await cashReadUnchanged(workflow("templates"),pricingMakerToken);expect((await cashReadUnchanged(workflow("orders","billing.payers.bind"),pricingMakerToken)).items.some((r:any)=>r.id===pricingOrder)).toBe(true);
 await cashReadUnchanged(workflow("policies","pricing.read","&cursor="+encodeURIComponent(p.nextCursor)),pricingCheckerToken,400);
 await cashReadUnchanged(workflow("policies","pricing.read","&limit=21"),pricingMakerToken,400);await cashReadUnchanged(workflow("orders","pricing.read"),pricingMakerToken,400);await cashReadUnchanged(workflow("orders","billing.payers.bind","&tenantId="+pricingUi.tenantId),pricingMakerToken,400);
});
it("pricing UI HTTP: matching receipts/conflicts and published draft mutation remain protected",async()=>{
 const before=await graphDigest();expect((await cashHttp(`/api/pricing/orders/${pricingOrder}/bill-to`,pricingMakerToken,pricingPayer)).status).toBe(201);expect((await cashHttp(`/api/pricing/orders/${pricingOrder}/price-acceptance`,pricingMakerToken,pricingBasis)).data).toEqual(pricingApproval);expect(await graphDigest()).toBe(before);
 await cashDenied(`/api/pricing/orders/${pricingOrder}/price-acceptance`,pricingMakerToken,{...pricingBasis,reason:"Changed original intent"},409);
 await cashDenied(`/api/pricing/orders/${pricingOrder}/bill-to`,pricingMakerToken,{...pricingPayer,paid:true},400);
 const foreign=await pricedJourney();const token=await uiLogin({userId:foreign.maker.id,companyMembershipId:foreign.maker.companyMembershipId},foreign.pricingMakerPassword);await cashReadUnchanged(workflow("order","billing.payers.bind","&id="+pricingOrder),token,404);
 expect((await cashReadUnchanged(workflow("orders","billing.payers.bind"),token)).items.some((o:any)=>o.id===pricingOrder)).toBe(false);
 await cashDenied(`/api/pricing/orders/${pricingOrder}/bill-to`,token,{...pricingPayer,operationId:randomUUID()},404);
 await cashDenied(`/api/pricing/orders/${pricingOrder}/bill-to`,pricingMakerToken,{...pricingPayer,payerCustomerEntityId:foreign.body.customerEntityId,operationId:randomUUID()},404);
 const foreignPlan=await mockDb.tariffPlan.findFirstOrThrow({where:{tenantId:foreign.tenantId}});await cashReadUnchanged(workflow("tariffs","pricing.read","&id="+foreignPlan.id),pricingMakerToken,404);
 await cashReadUnchanged(workflow("order","billing.payers.bind","&id="+pricingOrder),undefined,401);
});

it("pricing UI HTTP: draft create/update/delete, immutable publication and bounded shared reference reads",async()=>{
 const source=await mockDb.tariffPlan.findFirstOrThrow({where:{tenantId:pricingUi.tenantId,name:"Synthetic UI tariff"},include:{rates:true}});
 const body={name:"Synthetic editable UI draft",code:null,description:null,status:"draft",serviceType:source.serviceType,priceType:"bucket",pricingStrategy:"FIXED_LANE",coverageType:"domestic",transportMode:"ROAD",originCountryCode:null,destinationCountryCode:null,routeTemplateId:null,currency:"UZS",priority:0,isDefault:false,customerEntityId:null,rates:[{zone:0,weightFromKg:0,weightToKg:10,price:20}],transitLegRates:[]};
 const created=await cashHttp("/api/pricing/tariff-plans",pricingMakerToken,body);expect(created.status).toBe(201);
 const update=await uiApp.inject({method:"PUT",url:"/api/pricing/tariff-plans/"+created.data.id,headers:{authorization:"Bearer "+pricingMakerToken},payload:{...body,name:"Updated synthetic UI draft"}});expect(update.statusCode).toBe(200);
 const before=await graphDigest(),denied=await uiApp.inject({method:"PUT",url:"/api/pricing/tariff-plans/"+source.id,headers:{authorization:"Bearer "+pricingMakerToken},payload:body});expect(denied.statusCode).toBe(409);expect(await graphDigest()).toBe(before);
 const removed=await uiApp.inject({method:"DELETE",url:"/api/pricing/tariff-plans/"+created.data.id,headers:{authorization:"Bearer "+pricingMakerToken}});expect(removed.statusCode).toBe(200);expect(removed.json()).toMatchObject({deleted:true,id:created.data.id});expect(await mockDb.tariffPlan.findUnique({where:{id:created.data.id}})).toBeNull();
 for(const view of ["regions","zones","sla"])await cashReadUnchanged(workflow(view),pricingMakerToken);
});

it("pricing UI HTTP: a separately accepted billing-only operator discovers and prepares without shipment.view",async()=>{
 // Explicit synthetic pre-existing eligible identity/company scope. There is no
 // finance-only invitation contract; the UI never provisions this prerequisite.
 const identity=await mockDb.user.create({data:{email:randomUUID()+"@example.invalid",name:"Synthetic billing-only prerequisite",password:credentialHash}});
 const tenant=await mockDb.tenantMembership.create({data:{tenantId:pricingUi.tenantId,userId:identity.id,status:"active"}});
 const membership=await mockDb.companyMembership.create({data:{tenantId:pricingUi.tenantId,companyId:pricingUi.companyId,userId:identity.id,tenantMembershipId:tenant.id,status:"active",scopes:{create:{scopeType:"company",scopeRefId:pricingUi.companyId}}}});
 const operator={accepted:{userId:identity.id,companyMembershipId:membership.id,tenantMembershipId:tenant.id,tenantId:pricingUi.tenantId,companyId:pricingUi.companyId},pass:password},p=await proposeFinancialGrant(mockDb,pricingUi.actor,{operationId:randomUUID(),membershipId:membership.id,legalEntityId:pricingUi.entity.id,profileRevisions:["billing-operator.v1"],expectedAcceptanceId:null,reason:"Synthetic narrow operator"});await acceptFinancialGrant(mockDb,actor(pricingUi.checker),{operationId:randomUUID(),proposalId:p.proposalId,fingerprint:p.fingerprint,reason:"Independent narrow operator"});
 const token=await uiLogin(operator.accepted,operator.pass);const snapshot=await loadAccessSnapshot({userId:operator.accepted.userId,membershipId:operator.accepted.companyMembershipId,companyMembershipId:operator.accepted.companyMembershipId,tenantMembershipId:operator.accepted.tenantMembershipId,tenantId:operator.accepted.tenantId,companyId:operator.accepted.companyId,requireFresh:true});
 expect(snapshot?.permissionCodes).not.toContain("shipment.view");const before=await graphDigest(),o=await createOrderForActor({user:pricingUi.maker,body:{...pricingUi.body,operationId:randomUUID()}});expect(before).not.toBe(await graphDigest());
 const id=o.payload.order.id;expect((await cashReadUnchanged(workflow("orders","billing.payers.bind"),token)).items.some((r:any)=>r.id===id)).toBe(true);await cashReadUnchanged(workflow("order","billing.payers.bind","&id="+id),token);
 const b=await cashHttp(`/api/pricing/orders/${id}/bill-to`,token,{...pricingPayer,operationId:randomUUID()});expect(b.status).toBe(201);const i=await cashHttp(`/api/pricing/orders/${id}/service-payment-instruction`,token,{operationId:randomUUID(),billToId:b.data.id,method:"CASH",collectionParty:"RECIPIENT",evidence:"Synthetic recipient consent",reason:"Explicit recipient timing"});expect(i.status).toBe(201);
 const price=await cashHttp(`/api/pricing/orders/${id}/price-acceptance`,token,{operationId:randomUUID(),reason:"Narrow operator standard price"});expect(price.status).toBe(201);expect(price.data.state).toBe("accepted");
 await cashReadUnchanged(workflow("policies"),token,403);
});
it("pricing UI HTTP: independently approved discount exception/revision and frozen/late changes",async()=>{
 const p=await cashHttp("/api/pricing/billing-policies",pricingMakerToken,{operationId:randomUUID(),reason:"Explicit synthetic discount",content:syntheticBillingPolicy({fees:[],discounts:[{code:"synthetic",type:"flat",value:"1"}],tax:{treatment:"not_applicable",authorityReference:"SYNTHETIC ONLY"},billing:{mode:"manual",eligibleOrderStates:["pending","assigned","picked_up","delivered"],dueDays:7,numberPrefix:"SYNTHETIC"}})});expect(p.status).toBe(201);
 expect((await cashHttp("/api/pricing/billing-policies/decision",pricingCheckerToken,{operationId:randomUUID(),versionId:p.data.id,contentHash:p.data.contentHash,decision:"approved",reason:"Independent discount policy"})).status).toBe(201);
 const v=await cashHttp(`/api/pricing/orders/${pricingOrder}/price-acceptance`,pricingMakerToken,{operationId:randomUUID(),reason:"Recomputed revision"});expect(v.status).toBe(201);expect(v.data.state).toBe("approval_required");
 const a={operationId:randomUUID(),snapshotId:v.data.id,contentHash:v.data.contentHash,reason:"Independent exact revision"};await cashDenied(`/api/pricing/orders/${pricingOrder}/price-approval`,pricingMakerToken,a,403);const approved=await cashHttp(`/api/pricing/orders/${pricingOrder}/price-approval`,pricingCheckerToken,a);expect(approved.status).toBe(201);expect(approved.data.total).toBe("149.0000");expect((await cashHttp(`/api/pricing/orders/${pricingOrder}/price-approval`,pricingCheckerToken,a)).data).toEqual(approved.data);
 const o=await mockDb.order.findUniqueOrThrow({where:{id:pricingOrder}});const provider=await mockDb.paymentProviderConfig.create({data:{companyId:pricingUi.companyId,provider:"CLICK",environment:"TEST",secretEncrypted:"synthetic-unusable",secretMasked:"synthetic",callbackPath:"/synthetic",isEnabled:false}});
 await mockDb.paymentIntent.create({data:{companyId:pricingUi.companyId,orderId:o.id,providerConfigId:provider.id,provider:"CLICK",environment:"TEST",amountMinor:14900n,currency:"UZS",status:"PENDING",idempotencyKey:randomUUID()}});
 const pending=await cashHttp(`/api/pricing/orders/${pricingOrder}/price-acceptance`,pricingMakerToken,{operationId:randomUUID(),reason:"Frozen revision"});expect(pending.status).toBe(201);const frozen=await cashDenied(`/api/pricing/orders/${pricingOrder}/price-approval`,pricingCheckerToken,{operationId:randomUUID(),snapshotId:pending.data.id,contentHash:pending.data.contentHash,reason:"Must freeze"},409);expect(frozen.code).toBe("CASH_BASIS_FROZEN");
 const late=await createOrderForActor({user:pricingUi.maker,body:{...pricingUi.body,operationId:randomUUID()}});await mockDb.order.update({where:{id:late.payload.order.id},data:{status:"picked_up"}});const bill=await cashHttp(`/api/pricing/orders/${late.payload.order.id}/bill-to`,pricingMakerToken,{...pricingPayer,operationId:randomUUID()});expect(bill.status).toBe(201);
 const denied=await cashDenied(`/api/pricing/orders/${late.payload.order.id}/service-payment-instruction`,pricingMakerToken,{operationId:randomUUID(),billToId:bill.data.id,method:"CASH",collectionParty:"SENDER",evidence:"Too late",reason:"No reopen"},409);expect(denied.code).toBe("CASH_COLLECTION_WINDOW_CLOSED");
 const h=await cashReadUnchanged(workflow("order","pricing.orders.approve","&id="+pricingOrder+"&limit=1"),pricingCheckerToken);expect(h.prices.nextCursor).toBeTruthy();const next=await cashReadUnchanged(workflow("order","pricing.orders.approve","&id="+pricingOrder+"&limit=1&cursor="+encodeURIComponent(h.prices.nextCursor)),pricingCheckerToken);expect(next.order.id).toBe(pricingOrder);expect(next.prices.items[0].id).not.toBe(h.prices.items[0].id);expect(next.prices.items[0].policy.content).toHaveProperty("rounding");
});

import cashActionRoutes from "../../src/modules/orders-core/transport/routes/cash.routes";
import invoiceWorkspaceRoutes from "../../src/modules/invoice-core/transport/fastify-routes";
let invoiceUi:any,invoiceToken:string,invoiceDriverToken:string,invoiceInput:any,invoiceConfirmed:any;
const invoiceRead=(view:string,extra="")=>`/api/invoices/workspace?view=${view}${extra}`;
it("invoice UI HTTP: actual owned named discovery/preflight is bounded no-store and read-only",async()=>{
 invoiceUi=await pricedJourney();uiApp=Fastify({logger:false});await uiApp.register(identityRoutes,{prefix:"/api/auth",rateLimiter:{consume:async({limit,windowMs}:any)=>({allowed:true,count:1,remaining:limit-1,limit,resetAfterMs:windowMs,backend:"local"})}} as any);await uiApp.register(invoiceWorkspaceRoutes,{prefix:"/api/invoices"});await uiApp.ready();
 invoiceToken=await uiLogin({userId:invoiceUi.maker.id,companyMembershipId:invoiceUi.maker.companyMembershipId},invoiceUi.pricingMakerPassword);invoiceDriverToken=await uiLogin(invoiceUi.driver,password);
 const page=await cashReadUnchanged(invoiceRead("orders"),invoiceToken);expect(page.items.map((o:any)=>o.id)).toContain(invoiceUi.orderId);
 const state=await cashReadUnchanged(invoiceRead("order","&id="+invoiceUi.orderId),invoiceToken);expect(state).toMatchObject({eligible:true,companyName:"Synthetic company",price:{id:invoiceUi.price.id,total:"100.0000",currency:"UZS"},payer:{name:"Synthetic cash payer"}});expect(state.reasons).toEqual([]);expect(JSON.stringify(state)).not.toMatch(/invoiceKey|paymentUrl|password|tokenHash/);
 await cashReadUnchanged(invoiceRead("orders","&limit=21"),invoiceToken,400);await cashReadUnchanged(invoiceRead("orders","&tenantId="+invoiceUi.tenantId),invoiceToken,400);
});
it("invoice UI HTTP: anonymous, nonissuer and foreign context are denied without business effects",async()=>{
 await cashReadUnchanged(invoiceRead("orders"),undefined,401);await cashReadUnchanged(invoiceRead("order","&id="+invoiceUi.orderId),invoiceDriverToken,403);
 const foreign=await pricedJourney(),token=await uiLogin({userId:foreign.maker.id,companyMembershipId:foreign.maker.companyMembershipId},foreign.pricingMakerPassword);
 await cashReadUnchanged(invoiceRead("order","&id="+invoiceUi.orderId),token,404);expect((await cashReadUnchanged(invoiceRead("orders"),token)).items.some((o:any)=>o.id===invoiceUi.orderId)).toBe(false);
 invoiceInput={operationId:randomUUID(),priceApprovalId:invoiceUi.price.id,reason:"Synthetic explicit manual invoice"};await cashDenied(`/api/invoices/orders/${invoiceUi.orderId}/issue`,invoiceDriverToken,invoiceInput,403);await cashDenied(`/api/invoices/orders/${invoiceUi.orderId}/issue`,token,invoiceInput,404);
});
it("invoice UI HTTP: current accepted source issues one same-currency invoice with held accounting fact",async()=>{
 const result=await cashHttp(`/api/invoices/orders/${invoiceUi.orderId}/issue`,invoiceToken,invoiceInput);expect(result.status).toBe(201);invoiceConfirmed=result.data;expect(result.data).toMatchObject({orderId:invoiceUi.orderId,amount:"100.0000",currency:"UZS",status:"issued",billing:{priceApprovalId:invoiceUi.price.id}});
 expect(await mockDb.invoice.count({where:{orderId:invoiceUi.orderId}})).toBe(1);expect(await mockDb.invoiceIssuanceReceipt.count({where:{orderId:invoiceUi.orderId}})).toBe(1);expect(await mockDb.billingInvoiceOutbox.findFirst({where:{orderId:invoiceUi.orderId}})).toMatchObject({state:"held_no_accounting_authority"});expect(await mockDb.financeSourceEvent.count()).toBe(0);
 const page=await cashReadUnchanged(invoiceRead("invoices"),invoiceToken);expect(page.items).toHaveLength(1);expect(page.items[0]).toMatchObject({invoiceNumber:result.data.invoiceNumber,orderNumber:expect.any(String),issuerName:expect.any(String),payer:{name:"Synthetic cash payer"},hasFile:false});expect(JSON.stringify(page)).not.toMatch(/invoiceKey|paymentUrl|password|tokenHash/);
 const detail=await cashReadUnchanged(invoiceRead("invoice","&id="+result.data.id),invoiceToken);expect(detail.invoiceNumber).toBe(result.data.invoiceNumber);
});
it("invoice UI HTTP: fresh matching retry deduplicates; conflicting intent and document authority stay contained",async()=>{
 const before=await graphDigest(),retry=await cashHttp(`/api/invoices/orders/${invoiceUi.orderId}/issue`,invoiceToken,invoiceInput);expect(retry.status).toBe(201);expect(retry.data).toEqual(invoiceConfirmed);expect(await graphDigest()).toBe(before);
 await cashDenied(`/api/invoices/orders/${invoiceUi.orderId}/issue`,invoiceToken,{...invoiceInput,reason:"Conflicting original reason"},409);await cashDenied(`/api/invoices/orders/${invoiceUi.orderId}/issue`,invoiceToken,{...invoiceInput,paid:true},400);
 const state=await cashReadUnchanged(invoiceRead("order","&id="+invoiceUi.orderId),invoiceToken);expect(state.eligible).toBe(false);expect(state.existing.invoiceNumber).toBe(invoiceConfirmed.invoiceNumber);
 await cashReadUnchanged(`/api/invoices/orders/${invoiceUi.orderId}/url`,invoiceDriverToken,403);expect(mockCashStorage).not.toHaveBeenCalled();
});
it("invoice UI HTTP: issuer-only selected membership needs no shipment access; pagination and cursors retain authority",async()=>{
 // Explicit synthetic identity/company-scope prerequisite, not an invitation or
 // automatic grant. The business profile is independently accepted below.
 const identity=await mockDb.user.create({data:{email:randomUUID()+"@example.invalid",name:"Synthetic narrow invoice issuer",password:credentialHash}});
 const tenant=await mockDb.tenantMembership.create({data:{tenantId:invoiceUi.tenantId,userId:identity.id,status:"active"}});
 const member=await mockDb.companyMembership.create({data:{tenantId:invoiceUi.tenantId,companyId:invoiceUi.companyId,userId:identity.id,tenantMembershipId:tenant.id,status:"active",scopes:{create:{scopeType:"company",scopeRefId:invoiceUi.companyId}}}});
 const p=await proposeFinancialGrant(mockDb,invoiceUi.actor,{operationId:randomUUID(),membershipId:member.id,legalEntityId:invoiceUi.entity.id,profileRevisions:["manual-invoice-issuer.v1"],expectedAcceptanceId:null,reason:"Synthetic narrow invoice issuer"});await acceptFinancialGrant(mockDb,actor(invoiceUi.checker),{operationId:randomUUID(),proposalId:p.proposalId,fingerprint:p.fingerprint,reason:"Independent narrow invoice issuer"});
 const token=await uiLogin({userId:identity.id,companyMembershipId:member.id},password),snapshot=await loadAccessSnapshot({userId:identity.id,membershipId:member.id,companyMembershipId:member.id,tenantMembershipId:tenant.id,tenantId:invoiceUi.tenantId,companyId:invoiceUi.companyId,requireFresh:true});expect(snapshot?.permissionCodes.sort()).toEqual(["customers.read","finance.invoices.issue","finance.invoices.read"].sort());
 await cashReadUnchanged(invoiceRead("invoice","&id="+invoiceConfirmed.id),token);await cashReadUnchanged(`/api/invoices/orders/${invoiceUi.orderId}/url`,token,403);
 const made=await createOrderForActor({user:invoiceUi.maker,body:{...invoiceUi.body,operationId:randomUUID()}}),page=await cashReadUnchanged(invoiceRead("orders","&limit=1"),token);expect(page.items).toHaveLength(1);expect(page.nextCursor).toBeTruthy();
 const next=await cashReadUnchanged(invoiceRead("orders","&limit=1&cursor="+encodeURIComponent(page.nextCursor)),token);expect(next.items).toHaveLength(1);expect(next.items[0].id).not.toBe(page.items[0].id);await cashReadUnchanged(invoiceRead("orders","&limit=1&cursor="+encodeURIComponent(page.nextCursor)),invoiceToken,400);
 const state=await cashReadUnchanged(invoiceRead("order","&id="+made.payload.order.id),token);expect(state.eligible).toBe(false);expect(state.reasons).toContain("A current accepted price is required.");
});
let actionsUi:any,actionsDriverToken:string,actionsStaffToken:string,actionsCheckerToken:string,actionsCollect:any,actionsOffer:any,actionsAccept:any;
const cashActionUrl=(suffix:string)=>`/api/orders/${actionsUi.orderId}/cash/${suffix}`;
it("cash actions UI HTTP: accepted supplement, bounded scoped discovery, named projections and no read effects",async()=>{
 actionsUi=await pricedJourney();
 uiApp=Fastify({logger:false});await uiApp.register(identityRoutes,{prefix:"/api/auth",rateLimiter:{consume:async({limit,windowMs}:any)=>({allowed:true,count:1,remaining:limit-1,limit,resetAfterMs:windowMs,backend:"local"})}} as any);await uiApp.register(cashActionRoutes,{prefix:"/api/orders"});await uiApp.ready();
 actionsDriverToken=await uiLogin(actionsUi.driver,password);actionsStaffToken=await uiLogin(actionsUi.staff,actionsUi.staffPassword);actionsCheckerToken=await uiLogin(actionsUi.clerk,actionsUi.clerkPassword);
 const access=await cashReadUnchanged("/api/orders/cash/access",actionsDriverToken);expect(access).toMatchObject({membershipId:actionsUi.driver.companyMembershipId,profileRevision:"local-driver-cash.v1",permissions:["cash.custody.read","cash.collect","cash.handoff"]});expect(access.warehouses).toEqual([{id:actionsUi.warehouse.id,name:"Synthetic cash warehouse"}]);
 const queue=await cashReadUnchanged("/api/orders/cash/queue?limit=1",actionsDriverToken);expect(queue.items).toHaveLength(1);expect(queue.items[0]).toMatchObject({orderId:actionsUi.orderId,obligationId:actionsUi.price.id,amount:"100.0000",collectionParty:"SENDER",holderMembershipId:null,offerId:null});
 await cashReadUnchanged(cashActionUrl("preflight"),actionsDriverToken);expect(await mockDb.membershipScope.count({where:{membershipId:actionsUi.driver.companyMembershipId}})).toBe(0);
});
it("cash actions UI HTTP: anonymous, ordinary and foreign actors denied; malformed pages and monetary fields have no effects",async()=>{
 await cashReadUnchanged("/api/orders/cash/access",undefined,401);const ordinary=await uiLogin(actionsUi.maker,actionsUi.pricingMakerPassword);await cashReadUnchanged("/api/orders/cash/access",ordinary,403);
 await cashDenied(cashActionUrl("collect"),ordinary,{operationId:randomUUID(),kind:"service_charge",obligationId:actionsUi.price.id},403);
 const before=await graphDigest();const bad=await cashHttp(cashActionUrl("collect"),actionsDriverToken,{operationId:randomUUID(),kind:"service_charge",obligationId:actionsUi.price.id,amount:1});expect(bad.status).toBe(400);expect(bad.data.error).toBe("CASH_INPUT_INVALID");expect(await graphDigest()).toBe(before);
 const foreign=await pricedJourney(),token=await uiLogin(foreign.driver,password);await cashReadUnchanged(cashActionUrl("preflight"),token,404);await cashReadUnchanged(cashActionUrl("recipients")+`?warehouseId=${actionsUi.warehouse.id}`,token,404);
 await cashDenied(cashActionUrl("collect"),token,{operationId:randomUUID(),kind:"service_charge",obligationId:actionsUi.price.id},403);
});
it("cash actions UI HTTP: collection and immutable matching/conflicting receipts preserve exact authority",async()=>{
 actionsCollect={operationId:randomUUID(),kind:"service_charge",obligationId:actionsUi.price.id,note:"Synthetic physical collection"};const r=await cashHttp(cashActionUrl("collect"),actionsDriverToken,actionsCollect);expect(r.status).toBe(200);expect(r.data.order).toMatchObject({amount:"100",currency:"UZS",state:"held",holderMembershipId:actionsUi.driver.companyMembershipId});actionsCollect.result=r.data.order;
 const before=await graphDigest();expect((await cashHttp(cashActionUrl("collect"),actionsDriverToken,Object.fromEntries(Object.entries(actionsCollect).filter(([k])=>k!=="result")))).data).toEqual(r.data);expect(await graphDigest()).toBe(before);
 await cashDenied(cashActionUrl("collect"),actionsDriverToken,{...Object.fromEntries(Object.entries(actionsCollect).filter(([k])=>k!=="result")),note:"Changed intent"},409);
 const rows=(await cashReadUnchanged(cashActionUrl("preflight"),actionsDriverToken)).items;expect(rows[0]).toMatchObject({holderName:"Synthetic cash driver",holderMembershipId:actionsUi.driver.companyMembershipId});
});
it("cash actions UI HTTP: authoritative destination selectors reject fabricated handover; parcel intake retains cash holder",async()=>{
 const empty=await cashReadUnchanged(cashActionUrl("recipients")+`?warehouseId=${actionsUi.warehouse.id}`,actionsDriverToken);expect(empty.items).toEqual([]);
 await warehouseOffer(actionsUi);await physical(actionsUi,actionsUi.staff,"intake",{warehouseId:actionsUi.warehouse.id});expect((await mockDb.order.findUniqueOrThrow({where:{id:actionsUi.orderId}})).assignedDriverId).toBeNull();
 const r=await cashReadUnchanged(cashActionUrl("recipients")+`?warehouseId=${actionsUi.warehouse.id}&limit=1`,actionsDriverToken);let items=r.items,next=r.meta.nextCursor;let pages=0;
 while(next){if(++pages>10)throw Error("Unbounded candidates");const p=await cashReadUnchanged(cashActionUrl("recipients")+`?warehouseId=${actionsUi.warehouse.id}&limit=1&cursor=${next}`,actionsDriverToken);items.push(...p.items);next=p.meta.nextCursor;}
 expect(items).toEqual([{membershipId:actionsUi.staff.companyMembershipId,name:"Synthetic recipient",profileRevision:"warehouse-cash.v1",warehouseId:actionsUi.warehouse.id}]);
 if(r.meta.nextCursor)await cashReadUnchanged(cashActionUrl("recipients")+`?warehouseId=${actionsUi.warehouse.id}&limit=2&cursor=${r.meta.nextCursor}`,actionsDriverToken,400);
 const state=await cashReadUnchanged(cashActionUrl("preflight"),actionsDriverToken);expect(state.items[0].holderMembershipId).toBe(actionsUi.driver.companyMembershipId);
});
it("cash actions UI HTTP: handoff offer retains holder; exact recipient accepts and retries do not duplicate custody",async()=>{
 actionsOffer={operationId:randomUUID(),kind:"service_charge",expectedEventId:actionsCollect.result.expectedEventId,recipientMembershipId:actionsUi.staff.companyMembershipId,recipientWarehouseId:actionsUi.warehouse.id};
 const offered=await cashHttp(cashActionUrl("handoff"),actionsDriverToken,actionsOffer);expect(offered.status).toBe(200);expect(offered.data.order).toMatchObject({state:"offered",holderMembershipId:actionsUi.driver.companyMembershipId});
 const before=await graphDigest();expect((await cashHttp(cashActionUrl("handoff"),actionsDriverToken,actionsOffer)).data).toEqual(offered.data);expect(await graphDigest()).toBe(before);
 const duplicateBefore=await graphDigest();const second=await cashHttp(cashActionUrl("handoff"),actionsDriverToken,{...actionsOffer,operationId:randomUUID()});expect(second.status).not.toBe(200);expect(await graphDigest()).toBe(duplicateBefore);
 const snapshot=await cashReadUnchanged(cashActionUrl("preflight"),actionsStaffToken);expect(snapshot.items.find((x:any)=>x.offerId===offered.data.order.offerId)).toMatchObject({recipientName:"Synthetic recipient",recipientWarehouseName:"Synthetic cash warehouse",holderName:"Synthetic cash driver",offerId:offered.data.order.offerId});
 actionsAccept={operationId:randomUUID(),kind:"service_charge",expectedEventId:actionsCollect.result.expectedEventId,offerId:offered.data.order.offerId};
 await cashDenied(cashActionUrl("handoff/accept"),actionsDriverToken,actionsAccept,403);
 const accepted=await cashHttp(cashActionUrl("handoff/accept"),actionsStaffToken,actionsAccept);expect(accepted.status).toBe(200);expect(accepted.data.order).toMatchObject({state:"held",holderMembershipId:actionsUi.staff.companyMembershipId,holderWarehouseId:actionsUi.warehouse.id});actionsAccept.result=accepted.data.order;
 const graph=await graphDigest();expect((await cashHttp(cashActionUrl("handoff/accept"),actionsStaffToken,Object.fromEntries(Object.entries(actionsAccept).filter(([k])=>k!=="result")))).data).toEqual(accepted.data);expect(await graphDigest()).toBe(graph);
});
it("cash actions UI HTTP: separate checker settles warehouse-held cash; matching retry leaves no duplicate or accounting/invoice effect",async()=>{
 const intent={operationId:randomUUID(),kind:"service_charge",expectedEventId:actionsAccept.result.expectedEventId};await cashDenied(cashActionUrl("settle"),actionsStaffToken,intent,403);
 const r=await cashHttp(cashActionUrl("settle"),actionsCheckerToken,intent);expect(r.status).toBe(200);expect(r.data.order).toMatchObject({amount:"100",currency:"UZS",state:"settled",holderMembershipId:null});
 const before=await graphDigest();expect((await cashHttp(cashActionUrl("settle"),actionsCheckerToken,intent)).data).toEqual(r.data);expect(await graphDigest()).toBe(before);
 const collection=await mockDb.cashCollection.findUniqueOrThrow({where:{orderId_kind:{orderId:actionsUi.orderId,kind:"service_charge"}},include:{events:true}});expect(collection).toMatchObject({status:"settled",currentHolderType:"finance",collectedAmount:100});expect(collection.events).toHaveLength(4);expect(await mockDb.cashCustodyOperation.count({where:{orderId:actionsUi.orderId}})).toBe(3);expect(await mockDb.financeSourceEvent.count()).toBe(0);expect(await mockDb.invoice.count({where:{orderId:actionsUi.orderId}})).toBe(0);
});
it("cash actions UI HTTP: revoked supplement invalidates session and fresh authority; base driver eligibility remains",async()=>{
 await revokeCashCapabilityGrant(mockDb,actor(actionsUi.checker),{operationId:randomUUID(),membershipId:actionsUi.driver.companyMembershipId,legalEntityId:actionsUi.entity.id,expectedAcceptanceId:(await acceptedCashCapability(mockDb,actor(actionsUi.driver))).acceptedOperationId,reason:"Synthetic immediate revocation"});
 await cashReadUnchanged("/api/orders/cash/access",actionsDriverToken,401);const token=await uiLogin(actionsUi.driver,password);await cashReadUnchanged("/api/orders/cash/access",token,403);expect(await requireAcceptedDriver(mockDb,actionsUi,actionsUi.driver.companyMembershipId,"local")).toMatchObject({userId:actionsUi.driver.userId});await uiApp.close();
});
import warehouseCustodyRoutes from "../../src/modules/orders-core/transport/routes/warehouse-custody.routes";
import warehouseUiRoutes from "../../src/modules/warehouse-core/transport/fastify-routes";
let warehouseUi:any,warehouseUiToken:string,warehouseUiDriverToken:string,warehouseUiIntake:any,warehouseUiResult:any,warehouseUiLinehaul:any,warehouseUiLeg:any;
const warehouseUiPath=(suffix="custody")=>`/api/orders/${warehouseUi.orderId}/${suffix}`;
it("warehouse UI HTTP: restricted incoming discovery, exact scan/filter and named whole-parcel preflight are read-only",async()=>{
 warehouseUi=await pricedJourney("SENDER",0);await warehouseOffer(warehouseUi);
 uiApp=Fastify({logger:false});await uiApp.register(identityRoutes,{prefix:"/api/auth",rateLimiter:{consume:async({limit,windowMs}:any)=>({allowed:true,count:1,remaining:limit-1,limit,resetAfterMs:windowMs,backend:"local"})}} as any);await uiApp.register(warehouseCustodyRoutes,{prefix:"/api/orders"});await uiApp.register(warehouseUiRoutes,{prefix:"/api/warehouses"});await uiApp.ready();
 warehouseUiToken=await uiLogin(warehouseUi.staff,warehouseUi.staffPassword);warehouseUiDriverToken=await uiLogin(warehouseUi.driver,password);
 const scopes=await mockDb.membershipScope.findMany({where:{membershipId:warehouseUi.staff.companyMembershipId}});expect(scopes.map(s=>s.scopeType)).toEqual(["warehouse"]);
 const list=await cashReadUnchanged("/api/orders/custody-work?kind=warehouse&limit=1",warehouseUiToken);expect(list.items.map((r:any)=>r.orderId)).toEqual([warehouseUi.orderId]);
 const p=await cashReadUnchanged(warehouseUiPath(),warehouseUiToken);expect(p.actions).toEqual(["intake"]);expect(p.warehouses).toContainEqual({id:warehouseUi.warehouse.id,name:"Synthetic cash warehouse"});expect(p.parcels).toHaveLength(1);expect(p.parcels[0]).toMatchObject({pieceNo:1,pieceTotal:1,parcelCode:expect.any(String)});
 for(const search of [p.orderNumber,p.parcels[0].parcelCode])expect((await cashReadUnchanged(`/api/orders/custody-work?kind=warehouse&warehouseId=${warehouseUi.warehouse.id}&search=${encodeURIComponent(search)}`,warehouseUiToken)).items.map((r:any)=>r.orderId)).toEqual([warehouseUi.orderId]);
 expect((await cashReadUnchanged("/api/orders/custody-work?kind=warehouse&search=NO-SUCH-SYNTHETIC",warehouseUiToken)).items).toEqual([]);
 warehouseUiIntake={operationId:randomUUID(),action:"intake",expectedEventId:p.custody.id,expectedUpdatedAt:p.updatedAt,parcelIds:p.parcelIds,warehouseId:warehouseUi.warehouse.id};
});
it("warehouse UI HTTP: missing, foreign and wrong warehouse contexts cannot discover or preflight protected work",async()=>{
 await cashReadUnchanged(warehouseUiPath(),undefined,401);await cashReadUnchanged("/api/orders/custody-work?kind=warehouse",warehouseUiDriverToken,403);
 const other=await enrolled(warehouseUi,{profileRevision:"operational-warehouse.v1",warehouseIds:[warehouseUi.second.id]}),token=await uiLogin(other.accepted,other.pass);
 expect((await cashReadUnchanged("/api/orders/custody-work?kind=warehouse",token)).items).toEqual([]);await cashReadUnchanged(warehouseUiPath(),token,403);await cashReadUnchanged(`/api/orders/custody-work?kind=warehouse&warehouseId=${warehouseUi.warehouse.id}`,token,403);
 const foreign=await pricedJourney("SENDER",0),foreignToken=await uiLogin(foreign.staff,foreign.staffPassword);await cashReadUnchanged(warehouseUiPath(),foreignToken,403);expect((await cashReadUnchanged("/api/orders/custody-work?kind=warehouse",foreignToken)).items).toEqual([]);
 for(const q of ["limit=51","tenantId="+warehouseUi.tenantId,"cursor=invalid"])await cashReadUnchanged("/api/orders/custody-work?kind=warehouse&"+q,warehouseUiToken,400);
 await cashReadUnchanged(warehouseUiPath("custody-options")+"?kind=drivers&action=dispatch",token,403);
});
it("warehouse UI HTTP: intake enforces complete parcels and original expected state; matching retry creates one receipt",async()=>{
 await cashDenied(warehouseUiPath(),warehouseUiToken,{...warehouseUiIntake,parcelIds:[randomUUID()]},409);await cashDenied(warehouseUiPath(),warehouseUiDriverToken,warehouseUiIntake,403);
 const r=await cashHttp(warehouseUiPath(),warehouseUiToken,warehouseUiIntake);expect(r.status).toBe(200);warehouseUiResult=r.data;expect(r.data).toMatchObject({phase:"warehouse",status:"at_warehouse",currentWarehouseId:warehouseUi.warehouse.id});
 const before=await graphDigest();expect((await cashHttp(warehouseUiPath(),warehouseUiToken,warehouseUiIntake)).data).toEqual(r.data);expect(await graphDigest()).toBe(before);expect(await mockDb.orderCustodyAction.count({where:{orderId:warehouseUi.orderId,action:"intake"}})).toBe(1);
 await cashDenied(warehouseUiPath(),warehouseUiToken,{...warehouseUiIntake,operationId:randomUUID()},403);await cashDenied(warehouseUiPath(),warehouseUiToken,{...warehouseUiIntake,outgoingDriverReason:"Changed original content"},409);
});
it("warehouse UI HTTP: bounded selectors require exact action authority, accepted typed drivers and owned internal legs",async()=>{
 const owner=syntheticDriverOwner();try{await authorizeCompanyDriverDelegator(mockDb,owner.request(warehouseUi.companyMembershipId));for(const type of ["local-driver.v1","linehaul-driver.v1"]){const i=await createCompanyDriverInvitation(mockDb,warehouseUi.actor,{operationId:randomUUID(),email:randomUUID()+"@example.invalid",profileRevision:type,reason:"Synthetic selector prerequisite"});const accepted=await acceptCompanyDriverInvitation(mockDb,{operationId:randomUUID(),token:i.token,name:type==="local-driver.v1"?"Second local driver":"Synthetic linehaul driver",password});if(type==="linehaul-driver.v1")warehouseUiLinehaul=accepted;}}finally{owner.cleanup();}
 // Synthetic planned internal route prerequisite, not evidence of a restored planning UI or new permission grant.
 const leg=await mockDb.orderLeg.create({data:{orderId:warehouseUi.orderId,sequence:1,fromWarehouseId:warehouseUi.warehouse.id,toWarehouseId:warehouseUi.second.id}});warehouseUiLeg=leg;
 const url=warehouseUiPath("custody-options"),page=await cashReadUnchanged(url+"?kind=drivers&action=last-mile-offer&limit=1",warehouseUiToken);expect(page.items).toHaveLength(1);expect(page.nextCursor).toBeTruthy();
 const next=await cashReadUnchanged(url+"?kind=drivers&action=last-mile-offer&limit=1&cursor="+encodeURIComponent(page.nextCursor),warehouseUiToken);expect(next.items).toHaveLength(1);expect(next.items[0].id).not.toBe(page.items[0].id);
 await cashReadUnchanged(url+"?kind=drivers&action=dispatch&limit=1&cursor="+encodeURIComponent(page.nextCursor),warehouseUiToken,400);
 const drivers=await cashReadUnchanged(url+"?kind=drivers&action=dispatch",warehouseUiToken);expect(drivers.items.map((r:any)=>r.name)).toEqual(["Synthetic linehaul driver"]);
 const legs=await cashReadUnchanged(url+"?kind=legs&action=dispatch",warehouseUiToken);expect(legs.items).toEqual([{id:leg.id,name:"Leg 1 → Synthetic other warehouse",destinationWarehouseId:warehouseUi.second.id}]);expect(JSON.stringify(legs)).not.toMatch(/metadata|carrierRef|bookingError/);
 await cashReadUnchanged(url+"?kind=legs&action=last-mile-offer",warehouseUiToken,400);await cashReadUnchanged(url+"?kind=drivers&action=dispatch&limit=21",warehouseUiToken,400);
});
it("warehouse UI HTTP: authoritative linehaul offer/acceptance/receipt and local nomination preserve custody and matching receipts",async()=>{
 const origin=await cashReadUnchanged(warehouseUiPath(),warehouseUiToken);expect(origin.actions).toEqual(["dispatch","last-mile-offer"]);
 const dispatch={operationId:randomUUID(),action:"dispatch",expectedEventId:origin.custody.id,expectedUpdatedAt:origin.updatedAt,parcelIds:origin.parcelIds,warehouseId:warehouseUi.warehouse.id,destinationWarehouseId:warehouseUi.second.id,driverMembershipId:warehouseUiLinehaul.companyMembershipId,legId:warehouseUiLeg.id};
 await cashDenied(warehouseUiPath(),warehouseUiToken,{...dispatch,driverMembershipId:warehouseUi.driver.companyMembershipId},403);
 const offered=await cashHttp(warehouseUiPath(),warehouseUiToken,dispatch);expect(offered.status).toBe(200);expect(offered.data).toMatchObject({phase:"transport-offered",status:"at_warehouse",currentWarehouseId:warehouseUi.warehouse.id});
 const before=await graphDigest();expect((await cashHttp(warehouseUiPath(),warehouseUiToken,dispatch)).data).toEqual(offered.data);expect(await graphDigest()).toBe(before);
 // Current offer recovery permits source-holder cancellation, never recipient acceptance.
 expect((await cashReadUnchanged(warehouseUiPath(),warehouseUiToken)).actions).toEqual(['cancel-offer']);
 await physical(warehouseUi,warehouseUiLinehaul,"transport-accept");await cashReadUnchanged(warehouseUiPath(),warehouseUiToken,403);
 const dest=await enrolled(warehouseUi,{profileRevision:"operational-warehouse.v1",warehouseIds:[warehouseUi.second.id]}),token=await uiLogin(dest.accepted,dest.pass),incoming=await cashReadUnchanged(warehouseUiPath(),token);expect(incoming.actions).toEqual(["receive"]);
 const receive={operationId:randomUUID(),action:"receive",expectedEventId:incoming.custody.id,expectedUpdatedAt:incoming.updatedAt,parcelIds:incoming.parcelIds,warehouseId:warehouseUi.second.id};
 await cashDenied(warehouseUiPath(),warehouseUiToken,receive,403);const received=await cashHttp(warehouseUiPath(),token,receive);expect(received.status).toBe(200);expect(received.data).toMatchObject({phase:"warehouse",status:"at_warehouse",currentWarehouseId:warehouseUi.second.id});
 const unchangedReceipt=await graphDigest();expect((await cashHttp(warehouseUiPath(),token,receive)).data).toEqual(received.data);expect(await graphDigest()).toBe(unchangedReceipt);
 const p=await cashReadUnchanged(warehouseUiPath(),token),intent={operationId:randomUUID(),action:"last-mile-offer",expectedEventId:p.custody.id,expectedUpdatedAt:p.updatedAt,parcelIds:p.parcelIds,warehouseId:warehouseUi.second.id,driverMembershipId:warehouseUi.driver.companyMembershipId};
 await cashDenied(warehouseUiPath(),token,{...intent,driverMembershipId:randomUUID()},403);
 const result=await cashHttp(warehouseUiPath(),token,intent);expect(result.status).toBe(200);expect(result.data).toMatchObject({phase:"last-mile-offered",status:"at_warehouse",currentWarehouseId:warehouseUi.second.id});
 const digest=await graphDigest();expect((await cashHttp(warehouseUiPath(),token,intent)).data).toEqual(result.data);expect(await graphDigest()).toBe(digest);expect((await cashReadUnchanged("/api/orders/custody-work?kind=warehouse",token)).items).toMatchObject([{orderId:warehouseUi.orderId,phase:"last-mile-offered"}]);expect((await cashReadUnchanged(warehouseUiPath(),token)).actions).toEqual(['cancel-offer']);
 await cashReadUnchanged(warehouseUiPath("custody-options")+"?kind=drivers&action=last-mile-offer",token,403);
 await physical(warehouseUi,warehouseUi.driver,"last-mile-accept");expect((await mockDb.order.findUniqueOrThrow({where:{id:warehouseUi.orderId}}))).toMatchObject({status:"out_for_delivery",currentWarehouseId:null});
});
it("warehouse UI HTTP: revoked staff cannot use original receipt or read selectors; rejects cause no business or external effects",async()=>{
 await mutateCompanyOperationalGrant(mockDb,warehouseUi.actor,{action:"revoke",profileRevision:"operational-warehouse.v1",warehouseIds:[warehouseUi.warehouse.id],operationId:randomUUID(),membershipId:warehouseUi.staff.companyMembershipId,reason:"Synthetic staff revocation"});
 await cashReadUnchanged(warehouseUiPath(),warehouseUiToken,401);await cashDenied(warehouseUiPath(),warehouseUiToken,warehouseUiIntake,401);expect(mockCashStorage).not.toHaveBeenCalled();
});

// Bounded native-driver integration evidence. All identities/configuration are synthetic;
// storage is the existing immutable mock, not S3 or native device evidence.
import driverOrdersRoutes from "../../src/modules/orders-core/transport/routes/orders.routes";
import driverProofRoutes from "../../src/modules/orders-core/transport/routes/proofs.routes";
import { validatorCompiler, serializerCompiler } from "@fastify/type-provider-zod";
import { mutateCompanyDriverEligibility } from "../../src/modules/identity-access/application/driver-delegation";
let driverUi:any,driverUiToken:string,driverUiOther:any,driverUiLinehaul:any,driverUiLinehaulToken:string,driverUiOffer:any,driverUiDelivered:any,driverUiProof:any;
const driverPath=(suffix="driver-work")=>`/api/orders/${driverUi.orderId}/${suffix}`;
async function driverProofHttp(token:string,stage:string,submissionId=randomUUID()) {
 const boundary="cp-synthetic-proof",{PNG}=require("pngjs"),buffer=PNG.sync.write({width:2,height:2,data:Buffer.alloc(16,255)});
 const fields={submissionId,stage,signedBy:"Synthetic consignee",clientCapturedAt:"2026-10-01T12:00:00.000Z",signaturePaths:JSON.stringify(["1,2;3,4"])};
 const parts=Object.entries(fields).map(([name,value])=>Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="${name}"\r\n\r\n${value}\r\n`));
 parts.push(Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="photo"; filename="proof.png"\r\nContent-Type: image/png\r\n\r\n`),buffer,Buffer.from(`\r\n--${boundary}--\r\n`));
 const r=await uiApp.inject({method:"POST",url:driverPath("proofs"),headers:{authorization:"Bearer "+token,"content-type":`multipart/form-data; boundary=${boundary}`},payload:Buffer.concat(parts)});
 return {status:r.statusCode,data:r.json()};
}
it("driver work UI HTTP: restricted initial discovery/preflight is read-only and exposes only business operational fields",async()=>{
 driverUi=await pricedJourney("SENDER",0);
 // Replace the fixture cash-enabled driver through normal invitation/assignment services: the journey actor has no supplemental cash authority.
 const owner=syntheticDriverOwner();try{await authorizeCompanyDriverDelegator(mockDb,owner.request(driverUi.companyMembershipId));const i=await createCompanyDriverInvitation(mockDb,driverUi.actor,{operationId:randomUUID(),email:randomUUID()+"@example.invalid",profileRevision:"local-driver.v1",reason:"Synthetic restricted non-cash journey"});driverUi.driver=await acceptCompanyDriverInvitation(mockDb,{operationId:randomUUID(),token:i.token,name:"Restricted pickup and delivery driver",password});}finally{owner.cleanup();}
 const initial=await mockDb.order.findUniqueOrThrow({where:{id:driverUi.orderId}});await assignDriversBulk({actor:actor(driverUi.dispatcher),orderIds:[driverUi.orderId],driverId:driverUi.driver.userId,type:"pickup",expectedStates:[{orderId:driverUi.orderId,updatedAt:initial.updatedAt.toISOString(),status:initial.status,assignedDriverId:initial.assignedDriverId,currentWarehouseId:initial.currentWarehouseId}]});
 uiApp=Fastify({logger:false});uiApp.setValidatorCompiler(validatorCompiler);uiApp.setSerializerCompiler(serializerCompiler);
 await uiApp.register(identityRoutes,{prefix:"/api/auth",rateLimiter:{consume:async({limit,windowMs}:any)=>({allowed:true,count:1,remaining:limit-1,limit,resetAfterMs:windowMs,backend:"local"})}} as any);
 await uiApp.register(warehouseCustodyRoutes,{prefix:"/api/orders"});await uiApp.register(driverOrdersRoutes,{prefix:"/api/orders"});await uiApp.register(driverProofRoutes,{prefix:"/api/orders"});await uiApp.register(cashActionRoutes,{prefix:"/api/orders"});await uiApp.ready();
 driverUiToken=await uiLogin(driverUi.driver,password);
 const member=await mockDb.companyMembership.findUniqueOrThrow({where:{id:driverUi.driver.companyMembershipId},include:{scopes:true,roles:{include:{role:{include:{rolePermissions:{include:{permission:true}}}}}}}});
 expect(member.scopes).toEqual([]);const permissions=member.roles.flatMap(r=>r.role.rolePermissions.map(p=>p.permission.key));expect(permissions).not.toEqual(expect.arrayContaining(["shipment.view"]));for(const key of ["shipment.view","shipment.update","shipment.assignCourier"])expect(permissions).not.toContain(key);
 const list=await cashReadUnchanged("/api/orders/custody-work?kind=driver&limit=1",driverUiToken);expect(list.items).toMatchObject([{orderId:driverUi.orderId,phase:"pickup-assigned"}]);
 const p=await cashReadUnchanged(driverPath(),driverUiToken);expect(p.driverActions).toEqual(["pickup_in_progress"]);expect(p.proofStages).toEqual(["pickup"]);expect(p.parcels).toHaveLength(1);expect(p.operational).toMatchObject({pickupAddress:expect.any(String),dropoffAddress:expect.any(String)});expect(JSON.stringify({...p,serviceCharge:undefined})).not.toMatch(/password|token|metadata|billTo|amount/i);expect(p.serviceCharge).toMatchObject({state:"no-collection-required",amount:"0",currency:"UZS"});
 await cashReadUnchanged(driverPath("pickup-destinations"),driverUiToken,403);
});
it("driver work UI HTTP: unrelated driver, foreign selected context, absent context and broad mutations fail without effects",async()=>{
 const owner=syntheticDriverOwner();try{await authorizeCompanyDriverDelegator(mockDb,owner.request(driverUi.companyMembershipId));for(const profile of ["local-driver.v1","linehaul-driver.v1"]){const i=await createCompanyDriverInvitation(mockDb,driverUi.actor,{operationId:randomUUID(),email:randomUUID()+"@example.invalid",profileRevision:profile,reason:"Synthetic driver UI prerequisite"});const a=await acceptCompanyDriverInvitation(mockDb,{operationId:randomUUID(),token:i.token,name:profile==="local-driver.v1"?"Unrelated local driver":"Nominated linehaul",password});if(profile==="local-driver.v1")driverUiOther=a;else driverUiLinehaul=a;}}finally{owner.cleanup();}
 const unrelated=await uiLogin(driverUiOther,password);driverUiLinehaulToken=await uiLogin(driverUiLinehaul,password);
 expect((await cashReadUnchanged("/api/orders/custody-work?kind=driver",unrelated)).items).toEqual([]);for(const token of [unrelated,driverUiLinehaulToken]){await cashReadUnchanged(driverPath(),token,403);await cashReadUnchanged(driverPath("pickup-destinations"),token,403);}
 const foreign=await admin(),foreignToken=await uiLogin({userId:foreign.actor.id,companyMembershipId:foreign.companyMembershipId},password);await cashReadUnchanged(driverPath(),foreignToken,403);await cashReadUnchanged(driverPath(),undefined,401);
 const current=await mockDb.order.findUniqueOrThrow({where:{id:driverUi.orderId}});
 await cashDenied("/api/orders/status-bulk",driverUiToken,{status:"delivered",orderIds:[driverUi.orderId],expectedStates:[{orderId:driverUi.orderId,updatedAt:current.updatedAt.toISOString(),status:current.status,assignedDriverId:current.assignedDriverId,currentWarehouseId:current.currentWarehouseId}]},403);
 await cashDenied(`/api/orders/${driverUi.orderId}/cash/collect`,driverUiToken,{operationId:randomUUID(),kind:"service_charge",obligationId:randomUUID()},403);
});
it("driver work UI HTTP: actual permitted pickup transitions and durable PNG pickup proof work without company scopes",async()=>{
 for(const status of ["pickup_in_progress","picked_up"]){const r=await cashHttp("/api/orders/driver-status",driverUiToken,{operationId:randomUUID(),orderId:driverUi.orderId,status});expect(r.status).toBe(200);expect(r.data).toMatchObject({success:true,order:{id:driverUi.orderId,status}});}
 const p=await cashReadUnchanged(driverPath(),driverUiToken);expect(p.driverActions).toEqual(["pickup-offer"]);expect(p.pickupTrackingId).toBeTruthy();
 const proof=await driverProofHttp(driverUiToken,"pickup");expect(proof.status).toBe(200);expect(proof.data).toMatchObject({success:true,proof:{stage:"pickup"}});
 const before=await graphDigest(),again=await driverProofHttp(driverUiToken,"pickup",proof.data.proof.submissionId);expect(again.data).toEqual(proof.data);expect(await graphDigest()).toBe(before);
 expect(await mockDb.proofSubmission.count({where:{orderId:driverUi.orderId,stage:"pickup",state:"confirmed"}})).toBe(1);
});
it("driver work UI HTTP: named bounded pickup destinations, original offer retry and conflicting intent are safe",async()=>{
 const p=await cashReadUnchanged(driverPath(),driverUiToken),page=await cashReadUnchanged(driverPath("pickup-destinations")+"?limit=1",driverUiToken);expect(page.items).toHaveLength(1);expect(page.items[0]).toEqual({id:expect.any(String),name:expect.any(String),location:expect.any(String),recommended:false});expect(page.nextCursor).toBeTruthy();
 const next=await cashReadUnchanged(driverPath("pickup-destinations")+"?limit=1&cursor="+encodeURIComponent(page.nextCursor),driverUiToken);expect(next.items[0].id).not.toBe(page.items[0].id);await cashReadUnchanged(driverPath("pickup-destinations")+"?limit=21",driverUiToken,400);await cashReadUnchanged(driverPath("pickup-destinations")+"?limit=2&cursor="+encodeURIComponent(page.nextCursor),driverUiToken,400);
 driverUiOffer={operationId:randomUUID(),action:"pickup-offer",expectedEventId:null,expectedUpdatedAt:p.updatedAt,parcelIds:p.parcelIds,pickupTrackingId:p.pickupTrackingId,destinationWarehouseId:driverUi.warehouse.id};
 await cashDenied(driverPath("custody"),await uiLogin(driverUiOther,password),driverUiOffer,403);
 const result=await cashHttp(driverPath("custody"),driverUiToken,driverUiOffer);expect(result.status).toBe(200);const before=await graphDigest();expect((await cashHttp(driverPath("custody"),driverUiToken,driverUiOffer)).data).toEqual(result.data);expect(await graphDigest()).toBe(before);
 await cashDenied(driverPath("custody"),driverUiToken,{...driverUiOffer,destinationWarehouseId:driverUi.second.id},409);
 expect((await cashReadUnchanged(driverPath(),driverUiToken)).driverActions).toEqual(["cancel-offer"]);
 await physical(driverUi,driverUi.staff,"intake",{warehouseId:driverUi.warehouse.id});await cashReadUnchanged(driverPath(),driverUiToken,403);
});
it("driver work UI HTTP: exact linehaul nomination accepts; wrong typed driver cannot, and destination staff receives",async()=>{
 // Existing synthetic planned internal leg prerequisite, not a new route-planning/provisioning workflow.
 const leg=await mockDb.orderLeg.create({data:{orderId:driverUi.orderId,sequence:1,fromWarehouseId:driverUi.warehouse.id,toWarehouseId:driverUi.second.id}});
 await physical(driverUi,driverUi.staff,"dispatch",{warehouseId:driverUi.warehouse.id,destinationWarehouseId:driverUi.second.id,driverMembershipId:driverUiLinehaul.companyMembershipId,legId:leg.id});
 const p=await cashReadUnchanged(driverPath(),driverUiLinehaulToken);expect(p.driverActions).toEqual(["transport-accept"]);expect(p.proofStages).toEqual([]);expect((await cashReadUnchanged("/api/orders/custody-work?kind=driver",driverUiLinehaulToken)).items).toMatchObject([{orderId:driverUi.orderId}]);
 const intent={operationId:randomUUID(),action:"transport-accept",expectedEventId:p.custody.id,expectedUpdatedAt:p.updatedAt,parcelIds:p.parcelIds};await cashDenied(driverPath("custody"),driverUiToken,intent,403);
 const result=await cashHttp(driverPath("custody"),driverUiLinehaulToken,intent);expect(result.status).toBe(200);expect(result.data).toMatchObject({phase:"transport",status:"in_transit"});const before=await graphDigest();expect((await cashHttp(driverPath("custody"),driverUiLinehaulToken,intent)).data).toEqual(result.data);expect(await graphDigest()).toBe(before);
 const dest=await enrolled(driverUi,{profileRevision:"operational-warehouse.v1",warehouseIds:[driverUi.second.id]});driverUi.dest=dest.accepted;await physical(driverUi,dest.accepted,"receive",{warehouseId:driverUi.second.id});await cashReadUnchanged(driverPath(),driverUiLinehaulToken,403);
});
it("driver work UI HTTP: exact local last-mile acceptance and confirmed immutable delivery proof permit delivery and original retry",async()=>{
 await physical(driverUi,driverUi.dest,"last-mile-offer",{warehouseId:driverUi.second.id,driverMembershipId:driverUi.driver.companyMembershipId});
 let p=await cashReadUnchanged(driverPath(),driverUiToken);expect(p.driverActions).toEqual(["last-mile-accept"]);expect(p.proofStages).toEqual([]);
 const accept={operationId:randomUUID(),action:"last-mile-accept",expectedEventId:p.custody.id,expectedUpdatedAt:p.updatedAt,parcelIds:p.parcelIds};expect((await cashHttp(driverPath("custody"),driverUiToken,accept)).status).toBe(200);
 p=await cashReadUnchanged(driverPath(),driverUiToken);expect(p.driverActions).toEqual(["deliver"]);expect(p.proofStages).toEqual(["delivery"]);
 driverUiDelivered={operationId:randomUUID(),action:"deliver",expectedEventId:p.custody.id,expectedUpdatedAt:p.updatedAt,parcelIds:p.parcelIds,proofSubmissionId:randomUUID()};await cashDenied(driverPath("custody"),driverUiToken,driverUiDelivered,409);
 driverUiProof=await driverProofHttp(driverUiToken,"delivery");expect(driverUiProof.status).toBe(200);driverUiDelivered.proofSubmissionId=driverUiProof.data.proof.submissionId;
 const result=await cashHttp(driverPath("custody"),driverUiToken,driverUiDelivered);expect(result.status).toBe(200);expect(result.data).toMatchObject({phase:"delivered",status:"delivered"});const before=await graphDigest();expect((await cashHttp(driverPath("custody"),driverUiToken,driverUiDelivered)).data).toEqual(result.data);expect((await driverProofHttp(driverUiToken,"delivery",driverUiProof.data.proof.submissionId)).data).toEqual(driverUiProof.data);expect(await graphDigest()).toBe(before);
 expect(await mockDb.orderCustodyAction.count({where:{orderId:driverUi.orderId,action:"deliver"}})).toBe(1);expect(await mockDb.proofSubmission.count({where:{orderId:driverUi.orderId,stage:"delivery"}})).toBe(1);expect(await mockDb.cashCollection.count({where:{orderId:driverUi.orderId}})).toBe(0);
});
it("driver work UI HTTP: driver revocation rejects old access, fresh context, historical retries and proof without effects",async()=>{
 await mutateCompanyDriverEligibility(mockDb,driverUi.actor,{operationId:randomUUID(),action:"revoke",membershipId:driverUi.driver.companyMembershipId,profileRevision:"local-driver.v1",reason:"Synthetic driver work revocation"});
 await cashReadUnchanged(driverPath(),driverUiToken,401);await cashDenied(driverPath("custody"),driverUiToken,driverUiDelivered,401);
 const user=await mockDb.user.findUniqueOrThrow({where:{id:driverUi.driver.userId}});expect((await cashHttp("/api/auth/login",undefined,{email:user.email,password,companyMembershipId:driverUi.driver.companyMembershipId})).status).toBe(403);
 await unchanged(()=>executeWarehouseCustody(actor(driverUi.driver),driverUi.orderId,driverUiOffer));
 const before=await graphDigest(),calls=mockCashStorage.mock.calls.length;expect((await driverProofHttp(driverUiToken,"delivery",driverUiProof.data.proof.submissionId)).status).toBe(401);expect(await graphDigest()).toBe(before);expect(mockCashStorage.mock.calls.length).toBe(calls);
});

// New receipt behavior; fixture is created by the restricted-driver UI setup case above.
let pickupStartIntent:any,pickupStartResult:any,pickupFinishIntent:any;
it("driver pickup reliability: missing identity, unrelated and foreign actors reject without facts",async()=>{
 const owner=syntheticDriverOwner();try{const i=await createCompanyDriverInvitation(mockDb,driverUi.actor,{operationId:randomUUID(),email:randomUUID()+"@example.invalid",profileRevision:"local-driver.v1",reason:"Synthetic unrelated pickup actor"});driverUiOther=await acceptCompanyDriverInvitation(mockDb,{operationId:randomUUID(),token:i.token,name:"Unrelated pickup actor",password});}finally{owner.cleanup();}
 await cashDenied("/api/orders/driver-status",driverUiToken,{orderId:driverUi.orderId,status:"pickup_in_progress"},400);
 await cashDenied("/api/orders/driver-status",await uiLogin(driverUiOther,password),{operationId:randomUUID(),orderId:driverUi.orderId,status:"pickup_in_progress"},404);
 const foreign=await pricedJourney("SENDER",0);await cashDenied("/api/orders/driver-status",await uiLogin(foreign.driver,password),{operationId:randomUUID(),orderId:driverUi.orderId,status:"pickup_in_progress"},404);
});
it("driver pickup reliability: concurrent matching requests and lost acknowledgement produce one atomic result",async()=>{
 pickupStartIntent={operationId:randomUUID(),orderId:driverUi.orderId,status:"pickup_in_progress"};
 const before=await counts(),results=await Promise.all([cashHttp("/api/orders/driver-status",driverUiToken,pickupStartIntent),cashHttp("/api/orders/driver-status",driverUiToken,pickupStartIntent)]);
 expect(results.map(r=>r.status)).toEqual([200,200]);expect(results[0].data).toEqual(results[1].data);pickupStartResult=results[0].data;
 const after=await counts();expect(after.OrderPickupReceipt-before.OrderPickupReceipt).toBe(1);expect(after.Tracking-before.Tracking).toBe(1);expect(after.AnalyticsDomainEventOutbox-before.AnalyticsDomainEventOutbox).toBe(1);expect(after.UserNotification-before.UserNotification).toBe(1);
 expect(pickupStartResult.order).toMatchObject({operationId:pickupStartIntent.operationId,orderId:driverUi.orderId,eventId:expect.any(String),status:"pickup_in_progress"});
 // Treat the successful first response as lost; retry only the original identity/content.
 const digest=await graphDigest();expect((await cashHttp("/api/orders/driver-status",driverUiToken,pickupStartIntent)).data).toEqual(pickupStartResult);expect(await graphDigest()).toBe(digest);
});
it("driver pickup reliability: normalized optional nulls match but conflicting target or content do not",async()=>{
 const before=await graphDigest();expect((await cashHttp("/api/orders/driver-status",driverUiToken,{...pickupStartIntent,note:null,region:null,reasonCode:null})).data).toEqual(pickupStartResult);expect(await graphDigest()).toBe(before);
 for(const patch of [{note:"Changed intent"},{status:"picked_up"},{orderId:randomUUID()}])await cashDenied("/api/orders/driver-status",driverUiToken,{...pickupStartIntent,...patch},409);
});
it("driver pickup reliability: receipt failure rolls back order tracking notification analytics and audit receipt",async()=>{
 pickupFinishIntent={operationId:randomUUID(),orderId:driverUi.orderId,status:"picked_up"};
 await pool.query(`CREATE FUNCTION cp_pickup_test_fail() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'Synthetic pickup receipt rollback'; END $$; CREATE TRIGGER cp_pickup_test_fail BEFORE INSERT ON "OrderPickupReceipt" FOR EACH ROW EXECUTE FUNCTION cp_pickup_test_fail()`);
 try{await cashDenied("/api/orders/driver-status",driverUiToken,pickupFinishIntent,500);}finally{await pool.query('DROP TRIGGER cp_pickup_test_fail ON "OrderPickupReceipt"; DROP FUNCTION cp_pickup_test_fail()');}
 expect((await mockDb.order.findUniqueOrThrow({where:{id:driverUi.orderId}})).status).toBe("pickup_in_progress");expect(await mockDb.orderPickupReceipt.count({where:{operationId:pickupFinishIntent.operationId}})).toBe(0);
});
it("driver pickup reliability: competing distinct identities admit one legal transition and preserve historical retries",async()=>{
 const requests=[pickupFinishIntent,{...pickupFinishIntent,operationId:randomUUID()}],before=await counts();
 const results=await Promise.all(requests.map(body=>cashHttp("/api/orders/driver-status",driverUiToken,body)));expect(results.filter(r=>r.status===200)).toHaveLength(1);expect(results.filter(r=>r.status===400)).toHaveLength(1);
 const after=await counts();for(const table of ["OrderPickupReceipt","Tracking","AnalyticsDomainEventOutbox","UserNotification"])expect(after[table]-before[table]).toBe(1);
 const digest=await graphDigest();expect((await cashHttp("/api/orders/driver-status",driverUiToken,pickupStartIntent)).data).toEqual(pickupStartResult);expect(await graphDigest()).toBe(digest);
 expect((await mockDb.order.findUniqueOrThrow({where:{id:driverUi.orderId}})).status).toBe("picked_up");
});
it("driver pickup reliability: current exact sender cash deadline remains enforced without a receipt on rejection",async()=>{
 const g=await pricedJourney("SENDER",100);await updateDriverOrderStatus({operationId:randomUUID(),actor:actor(g.driver),orderId:g.orderId,status:"pickup_in_progress"});
 const op=randomUUID();await unchanged(()=>updateDriverOrderStatus({operationId:op,actor:actor(g.driver),orderId:g.orderId,status:"picked_up"}));expect(await mockDb.orderPickupReceipt.count({where:{operationId:op}})).toBe(0);expect((await mockDb.order.findUniqueOrThrow({where:{id:g.orderId}})).status).toBe("pickup_in_progress");
});
it("driver pickup reliability: pickup proof preflight and actual PNG submission remain supported",async()=>{
 const p=await cashReadUnchanged(driverPath(),driverUiToken);expect(p.proofStages).toContain("pickup");const proof=await driverProofHttp(driverUiToken,"pickup");expect(proof.status).toBe(200);expect(proof.data.proof.stage).toBe("pickup");
});
it("driver pickup reliability: append-only protection rejects update delete and truncate",async()=>{
 for(const sql of ["UPDATE \"OrderPickupReceipt\" SET \"intentHash\"=repeat('0',64)",'DELETE FROM "OrderPickupReceipt"','TRUNCATE "OrderPickupReceipt"']){const before=await graphDigest();await expect(pool.query(sql)).rejects.toThrow("append-only");expect(await graphDigest()).toBe(before);}
});
it("driver pickup reliability: reassignment and revoked eligibility deny even original confirmed receipt",async()=>{
 await mockDb.order.update({where:{id:driverUi.orderId},data:{assignedDriverId:driverUiOther.userId}});
 await cashDenied("/api/orders/driver-status",driverUiToken,pickupStartIntent,403);
 await mockDb.order.update({where:{id:driverUi.orderId},data:{assignedDriverId:driverUi.driver.userId}});
 await mutateCompanyDriverEligibility(mockDb,driverUi.actor,{operationId:randomUUID(),action:"revoke",membershipId:driverUi.driver.companyMembershipId,profileRevision:"local-driver.v1",reason:"Synthetic receipt revocation"});
 await cashDenied("/api/orders/driver-status",driverUiToken,pickupStartIntent,401);await unchanged(()=>updateDriverOrderStatus({...pickupStartIntent,actor:actor(driverUi.driver)}));await uiApp.close();
});

// Finite native Service Cash acceptance: fresh disposable fixtures only.
async function nativeCashHttpApp(){
 await uiApp?.close();uiApp=Fastify({logger:false});
 await uiApp.register(identityRoutes,{prefix:'/api/auth',rateLimiter:{consume:async({limit,windowMs}:any)=>({allowed:true,count:1,remaining:limit-1,limit,resetAfterMs:windowMs,backend:'local'})}} as any);
 await uiApp.register(cashActionRoutes,{prefix:'/api/orders'});await uiApp.register(warehouseCustodyRoutes,{prefix:'/api/orders'});await uiApp.ready();
}
it('native Service Cash HTTP: fresh sender obligation, wrong obligation/actor, exact retry and holder transitions through settlement',async()=>{
 const g=await pricedJourney('SENDER');await nativeCashHttpApp();const driver=await uiLogin(g.driver,password),staff=await uiLogin(g.staff,g.staffPassword),checker=await uiLogin(g.clerk,g.clerkPassword);
 const path=(suffix:string)=>`/api/orders/${g.orderId}/${suffix}`;
 expect((await cashReadUnchanged(path('cash/preflight'),driver)).items[0].payerName).toBe('Synthetic cash payer');const p=await cashReadUnchanged(path('driver-work'),driver);expect(p.serviceCharge).toMatchObject({state:'collection-due',amount:'100',currency:'UZS',collectionParty:'SENDER',payerName:'Synthetic cash payer'});
 await cashDenied(path('cash/collect'),driver,{operationId:randomUUID(),kind:'service_charge',obligationId:randomUUID()},409);
 await cashDenied(path('cash/collect'),staff,{operationId:randomUUID(),kind:'service_charge',obligationId:g.price.id},403);
 const original={operationId:randomUUID(),kind:'service_charge',obligationId:g.price.id};const collected=await cashHttp(path('cash/collect'),driver,original);expect(collected.status).toBe(200);
 const digest=await graphDigest();expect((await cashHttp(path('cash/collect'),driver,original)).data).toEqual(collected.data);expect(await graphDigest()).toBe(digest);
 await cashDenied(path('cash/collect'),driver,{...original,note:'Conflicting retry'},409);
 expect((await cashReadUnchanged(path('driver-work'),driver)).serviceCharge.state).toBe('collected');
 await warehouseOffer(g);await physical(g,g.staff,'intake',{warehouseId:g.warehouse.id});
 const recipients=await cashReadUnchanged(path('cash/recipients')+`?warehouseId=${g.warehouse.id}`,driver);expect(recipients.items.some((r:any)=>r.membershipId===g.staff.companyMembershipId)).toBe(true);
 const offered=await cashHttp(path('cash/handoff'),driver,{operationId:randomUUID(),kind:'service_charge',expectedEventId:collected.data.order.expectedEventId,recipientMembershipId:g.staff.companyMembershipId,recipientWarehouseId:g.warehouse.id});expect(offered.status).toBe(200);expect(offered.data.order.holderMembershipId).toBe(g.driver.companyMembershipId);
 const acceptance={operationId:randomUUID(),kind:'service_charge',expectedEventId:collected.data.order.expectedEventId,offerId:offered.data.order.offerId};await cashDenied(path('cash/handoff/accept'),driver,acceptance,403);
 const accepted=await cashHttp(path('cash/handoff/accept'),staff,acceptance);expect(accepted.status).toBe(200);expect(accepted.data.order.holderWarehouseId).toBe(g.warehouse.id);
 const financeBefore={invoices:await mockDb.invoice.count(),documents:await mockDb.financeDocument.count(),journals:await mockDb.financeJournalEntry.count()};
 const settlement={operationId:randomUUID(),kind:'service_charge',expectedEventId:accepted.data.order.expectedEventId};await cashDenied(path('cash/settle'),staff,settlement,403);
 expect((await cashHttp(path('cash/settle'),checker,settlement)).data.order.state).toBe('settled');expect({invoices:await mockDb.invoice.count(),documents:await mockDb.financeDocument.count(),journals:await mockDb.financeJournalEntry.count()}).toEqual(financeBefore);
},120000);
it('native Service Cash HTTP: fresh recipient timing, delivery gate and accepted driver collection',async()=>{
 const g=await pricedJourney('RECIPIENT');await nativeCashHttpApp();const token=await uiLogin(g.driver,password),path=(suffix:string)=>`/api/orders/${g.orderId}/${suffix}`;
 const input={operationId:randomUUID(),kind:'service_charge',obligationId:g.price.id};await cashDenied(path('cash/collect'),token,input,409);
 await warehouseOffer(g);await physical(g,g.staff,'intake',{warehouseId:g.warehouse.id});await physical(g,g.staff,'last-mile-offer',{warehouseId:g.warehouse.id,driverMembershipId:g.driver.companyMembershipId});await physical(g,g.driver,'last-mile-accept');
 const preflight=await cashReadUnchanged(path('driver-work'),token);expect(preflight.serviceCharge).toMatchObject({state:'collection-due',collectionParty:'RECIPIENT',amount:'100',currency:'UZS'});
 const proof=await deliveryProof(g);await unchanged(()=>physical(g,g.driver,'deliver',{proofSubmissionId:proof.intent.body.submissionId}));
 const collected=await cashHttp(path('cash/collect'),token,{...input,operationId:randomUUID()});expect(collected.status).toBe(200);await physical(g,g.driver,'deliver',{proofSubmissionId:proof.intent.body.submissionId});
},120000);
it('native Service Cash HTTP: absent supplement, foreign order and revoked authority deny without business effects',async()=>{
 const g=await pricedJourney(),foreign=await pricedJourney();await nativeCashHttpApp();const token=await uiLogin(g.driver,password),ordinary=await uiLogin(g.maker,g.pricingMakerPassword),path=`/api/orders/${g.orderId}/cash/collect`;
 await cashReadUnchanged('/api/orders/cash/access',ordinary,403);await cashReadUnchanged(`/api/orders/${foreign.orderId}/cash/preflight`,token,404);
 await revokeCashCapabilityGrant(mockDb,actor(g.checker),{operationId:randomUUID(),membershipId:g.driver.companyMembershipId,legalEntityId:g.entity.id,expectedAcceptanceId:(await acceptedCashCapability(mockDb,actor(g.driver))).acceptedOperationId,reason:'Synthetic native cash revocation'});
 await cashReadUnchanged('/api/orders/cash/access',token,401);const fresh=await uiLogin(g.driver,password);await cashReadUnchanged('/api/orders/cash/access',fresh,403);await cashDenied(path,fresh,{operationId:randomUUID(),kind:'service_charge',obligationId:g.price.id},403);
},120000);

// Isolated recovery fixtures only: never touch the manual phone scenarios.
import { readParcelOfferOutcome } from "../../src/modules/orders-core/read/offer-outcome";
import { readRestrictedCashOfferOutcome } from "../../src/modules/orders-core/cash/restricted-cash.service";
async function pendingParcel(g:any){await warehouseOffer(g);const p=await readWarehouseCustody(actor(g.driver),g.orderId);const original=await mockDb.orderCustodyAction.findUniqueOrThrow({where:{id:p.custody!.id}});return {p,original,cancel:{operationId:randomUUID(),action:'cancel-offer',expectedEventId:p.custody!.id,expectedUpdatedAt:p.updatedAt,parcelIds:p.parcelIds}};}
it("offer recovery: pending parcel cancellation is immutable, retry-safe, scoped and permits a fresh destination",async()=>{
 const g=await pricedJourney('RECIPIENT'),{p,original,cancel}=await pendingParcel(g);
 expect(p.actions).toContain('cancel-offer');
 await unchanged(()=>executeWarehouseCustody(actor(g.staff),g.orderId,cancel));
 await unchanged(()=>executeWarehouseCustody({...actor(g.driver),companyId:randomUUID()},g.orderId,cancel));
 await unchanged(()=>executeWarehouseCustody(actor(g.driver),g.orderId,{...cancel,warehouseId:g.warehouse.id}));
 const cancelled=await executeWarehouseCustody(actor(g.driver),g.orderId,cancel);expect(cancelled).toMatchObject({phase:'pickup-held',status:'picked_up',currentWarehouseId:null});
 const digest=await graphDigest();expect(await executeWarehouseCustody(actor(g.driver),g.orderId,cancel)).toEqual(cancelled);expect(await graphDigest()).toBe(digest);
 await unchanged(()=>executeWarehouseCustody(actor(g.driver),g.orderId,{...cancel,parcelIds:[randomUUID()]}));
 expect(await readParcelOfferOutcome(actor(g.driver),g.orderId,original.operationId)).toMatchObject({status:'cancelled',canCancel:false});
 await unchanged(()=>readParcelOfferOutcome(actor(g.staff),g.orderId,original.operationId));
 await unchanged(()=>physical(g,g.driver,'pickup-offer',{pickupTrackingId:original.trackingId,destinationWarehouseId:randomUUID()}));
 const next=await readWarehouseCustody(actor(g.driver),g.orderId);await physical(g,g.driver,'pickup-offer',{pickupTrackingId:next.pickupTrackingId,destinationWarehouseId:g.warehouse.id});
 const o=await mockDb.order.findUniqueOrThrow({where:{id:g.orderId}});expect(o).toMatchObject({assignedDriverId:g.driver.userId,currentWarehouseId:null,status:'picked_up'});
 expect(await mockDb.cashCollection.findUniqueOrThrow({where:{orderId_kind:{orderId:g.orderId,kind:'service_charge'}}})).toMatchObject({status:'expected',currentHolderType:'none',collectedAmount:null});
 const before=await readWarehouseCustody(actor(g.staff),g.orderId),intake={operationId:randomUUID(),action:'intake',expectedEventId:before.custody!.id,expectedUpdatedAt:before.updatedAt,parcelIds:before.parcelIds,warehouseId:g.warehouse.id};
 const raced=await Promise.allSettled([executeWarehouseCustody(actor(g.driver),g.orderId,{...cancel,operationId:randomUUID(),expectedEventId:intake.expectedEventId,expectedUpdatedAt:intake.expectedUpdatedAt}),executeWarehouseCustody(actor(g.staff),g.orderId,intake)]);
 expect(raced.filter(r=>r.status==='fulfilled')).toHaveLength(1);expect(raced.filter(r=>r.status==='rejected')).toHaveLength(1);
});
it("offer recovery: accepted parcel cannot cancel and original offering holder can read actual outcome only",async()=>{
 const g=await pricedJourney('RECIPIENT'),{original,cancel}=await pendingParcel(g);await physical(g,g.staff,'intake',{warehouseId:g.warehouse.id});
 await unchanged(()=>executeWarehouseCustody(actor(g.driver),g.orderId,cancel));
 expect(await readParcelOfferOutcome(actor(g.driver),g.orderId,original.operationId)).toMatchObject({status:'accepted',currentHolderName:g.warehouse.name,canCancel:false});
 await unchanged(()=>readWarehouseCustody(actor(g.driver),g.orderId));
});
it("offer recovery: cash cancel/reoffer keeps physical holder and exact amount; acceptance races cancel once",async()=>{
 const g=await pricedJourney(),collected=await executeRestrictedCash(actor(g.driver),'collect',cashIntent(g));await warehouseOffer(g);
 const offered=await executeRestrictedCash(actor(g.driver),'offer',cashIntent(g,{expectedEventId:collected.expectedEventId,recipientMembershipId:g.staff.companyMembershipId,recipientWarehouseId:g.warehouse.id}));
 const cancel=cashIntent(g,{expectedEventId:offered.expectedEventId,offerId:offered.offerId});
 await unchanged(()=>executeRestrictedCash(actor(g.staff),'cancel',cancel));await unchanged(()=>executeRestrictedCash({...actor(g.driver),companyId:randomUUID()},'cancel',cancel));
 const withdrawn=await executeRestrictedCash(actor(g.driver),'cancel',cancel);expect(withdrawn).toMatchObject({action:'cancel',amount:'100',currency:'UZS',state:'held',holderMembershipId:g.driver.companyMembershipId,offerId:offered.offerId});expect(withdrawn.expectedEventId).not.toBe(offered.expectedEventId);
 const digest=await graphDigest();expect(await executeRestrictedCash(actor(g.driver),'cancel',cancel)).toEqual(withdrawn);expect(await graphDigest()).toBe(digest);
 await unchanged(()=>executeRestrictedCash(actor(g.driver),'cancel',{...cancel,note:'Changed retry'}));
 await unchanged(()=>executeRestrictedCash(actor(g.staff),'accept',cashIntent(g,{expectedEventId:offered.expectedEventId,offerId:offered.offerId})));
 expect(await readRestrictedCashOfferOutcome(actor(g.driver),g.orderId,offered.offerId!)).toMatchObject({status:'cancelled',canCancel:false});
 const c=await mockDb.cashCollection.findUniqueOrThrow({where:{orderId_kind:{orderId:g.orderId,kind:'service_charge'}},include:{events:true}});expect(c).toMatchObject({status:'held',collectedAmount:100,currentHolderUserId:g.driver.userId,currentHolderWarehouseId:null});expect(c.events.filter(e=>e.eventType==='offer_cancelled')).toHaveLength(1);
 const parcel=await mockDb.orderCustodyAction.findFirstOrThrow({where:{orderId:g.orderId},orderBy:{sequence:'desc'}});expect(parcel.phase).toBe('pickup-offered');
 const next=await executeRestrictedCash(actor(g.driver),'offer',cashIntent(g,{expectedEventId:withdrawn.expectedEventId,recipientMembershipId:g.staff.companyMembershipId,recipientWarehouseId:g.warehouse.id}));
 const raceCancel=cashIntent(g,{expectedEventId:next.expectedEventId,offerId:next.offerId}),acceptIntent=cashIntent(g,{expectedEventId:next.expectedEventId,offerId:next.offerId});
 const raced=await Promise.allSettled([executeRestrictedCash(actor(g.driver),'cancel',raceCancel),executeRestrictedCash(actor(g.staff),'accept',acceptIntent)]);expect(raced.filter(r=>r.status==='fulfilled')).toHaveLength(1);
 const resolution=await mockDb.$queryRaw<any[]>`SELECT action FROM "RestrictedCashReceipt" WHERE "transferOfferId"=${next.offerId}::uuid AND action IN ('accept','cancel')`;expect(resolution).toHaveLength(1);
 const last=await mockDb.cashCollection.findUniqueOrThrow({where:{id:c.id}});expect(last.collectedAmount).toBe(100);expect((await mockDb.orderCustodyAction.findFirstOrThrow({where:{orderId:g.orderId},orderBy:{sequence:'desc'}})).id).toBe(parcel.id);
});
it("offer recovery: accepted cash cannot cancel; exact original source sees confirmed receiver and revoked source is denied",async()=>{
 const g=await pricedJourney(),c=await executeRestrictedCash(actor(g.driver),'collect',cashIntent(g));await warehouseOffer(g);const offer=await executeRestrictedCash(actor(g.driver),'offer',cashIntent(g,{expectedEventId:c.expectedEventId,recipientMembershipId:g.staff.companyMembershipId,recipientWarehouseId:g.warehouse.id}));await executeRestrictedCash(actor(g.staff),'accept',cashIntent(g,{expectedEventId:offer.expectedEventId,offerId:offer.offerId}));
 await unchanged(()=>executeRestrictedCash(actor(g.driver),'cancel',cashIntent(g,{expectedEventId:offer.expectedEventId,offerId:offer.offerId})));
 expect(await readRestrictedCashOfferOutcome(actor(g.driver),g.orderId,offer.offerId!)).toMatchObject({status:'accepted',currentHolderName:g.warehouse.name,canCancel:false});
 await unchanged(()=>readRestrictedCashOfferOutcome(actor(g.clerk),g.orderId,offer.offerId!));
 await revokeCashCapabilityGrant(mockDb,actor(g.checker),{operationId:randomUUID(),membershipId:g.driver.companyMembershipId,legalEntityId:g.entity.id,expectedAcceptanceId:(await acceptedCashCapability(mockDb,actor(g.driver))).acceptedOperationId,reason:'Synthetic recovery revocation'});
 await unchanged(()=>readRestrictedCashOfferOutcome(actor(g.driver),g.orderId,offer.offerId!));
});

it("offer recovery HTTP: warehouse nomination cancellation, exact source-only outcomes and separate cash cancellation",async()=>{
 const g=await pricedJourney(),c=await executeRestrictedCash(actor(g.driver),'collect',cashIntent(g));await warehouseOffer(g);await physical(g,g.staff,'intake',{warehouseId:g.warehouse.id});
 await physical(g,g.staff,'last-mile-offer',{warehouseId:g.warehouse.id,driverMembershipId:g.driver.companyMembershipId});
 const p=await readWarehouseCustody(actor(g.staff),g.orderId);expect(p.actions).toContain('cancel-offer');
 uiApp=Fastify({logger:false});await uiApp.register(identityRoutes,{prefix:'/api/auth',rateLimiter:{consume:async({limit,windowMs}:any)=>({allowed:true,count:1,remaining:limit-1,limit,resetAfterMs:windowMs,backend:'local'})}} as any);await uiApp.register(warehouseCustodyRoutes,{prefix:'/api/orders'});await uiApp.register(cashRoutes,{prefix:'/api/orders'});await uiApp.ready();
 const staff=await uiLogin(g.staff,g.staffPassword),driver=await uiLogin(g.driver,password),path=`/api/orders/${g.orderId}`,intent={operationId:randomUUID(),action:'cancel-offer',expectedEventId:p.custody!.id,expectedUpdatedAt:p.updatedAt,parcelIds:p.parcelIds};
 await cashReadUnchanged(`${path}/custody-offer/${randomUUID()}`,undefined,401);await cashDenied(`${path}/custody`,driver,intent,403);
 const cancelled=await cashHttp(`${path}/custody`,staff,intent);expect(cancelled.status).toBe(200);expect(cancelled.data.phase).toBe('warehouse');const before=await graphDigest();expect((await cashHttp(`${path}/custody`,staff,intent)).data).toEqual(cancelled.data);expect(await graphDigest()).toBe(before);
 const next=await readWarehouseCustody(actor(g.staff),g.orderId);expect(next.actions).toContain('last-mile-offer');expect((await mockDb.order.findUniqueOrThrow({where:{id:g.orderId}}))).toMatchObject({currentWarehouseId:g.warehouse.id,assignedDriverId:null});
 const offer=await executeRestrictedCash(actor(g.driver),'offer',cashIntent(g,{expectedEventId:c.expectedEventId,recipientMembershipId:g.staff.companyMembershipId,recipientWarehouseId:g.warehouse.id}));
 const snapshot=await cashReadUnchanged(`${path}/cash/handoff/${offer.offerId}`,driver);expect(snapshot.status).toBe('pending');await cashReadUnchanged(`${path}/cash/handoff/${offer.offerId}`,staff,403);
 const cashCancel={operationId:randomUUID(),kind:'service_charge',expectedEventId:offer.expectedEventId,offerId:offer.offerId};await cashDenied(`${path}/cash/handoff/cancel`,staff,cashCancel,403);
 await revokeCashCapabilityGrant(mockDb,actor(g.checker),{operationId:randomUUID(),membershipId:g.staff.companyMembershipId,legalEntityId:g.entity.id,expectedAcceptanceId:(await acceptedCashCapability(mockDb,actor(g.staff))).acceptedOperationId,reason:'Synthetic recipient revocation before source withdrawal'});
 expect((await cashHttp(`${path}/cash/handoff/cancel`,driver,cashCancel)).status).toBe(200);
 const read=await cashReadUnchanged(`${path}/cash/preflight`,driver);expect(read.items[0]).toMatchObject({holderMembershipId:g.driver.companyMembershipId,amount:'100.0000',offerId:null});expect(read.items[0].eligibleWarehouses.map((w:any)=>w.id)).toEqual([g.warehouse.id]);
 await uiApp.close();
});
import { readReceivingScan, readReceivingReceipt } from '../../src/modules/orders-core/read/receiving-scan';
it('bulk receiving PostgreSQL: exact scans are read-only, incomplete acceptance fails; receipts reconcile without cash writes',async()=>{
 const g=await pricedJourney('RECIPIENT');
 const first=await mockDb.parcel.findFirstOrThrow({where:{orderId:g.orderId}});
 await mockDb.parcel.update({where:{id:first.id},data:{pieceTotal:2}});
 const second=await mockDb.parcel.create({data:{orderId:g.orderId,pieceNo:2,pieceTotal:2,parcelCode:'BULK-'+randomUUID()}});
 await warehouseOffer(g);
 const before=await graphDigest(),scan=await readReceivingScan(actor(g.staff),{warehouseId:g.warehouse.id,barcode:first.parcelCode});
 expect(scan).toMatchObject({parcelId:first.id,problem:null,action:'intake'});expect((scan as any).work.parcels).toHaveLength(2);expect(await graphDigest()).toBe(before);
 expect(await readReceivingScan(actor(g.staff),{warehouseId:g.warehouse.id,barcode:second.parcelCode})).toMatchObject({parcelId:second.id});
 expect(await readReceivingScan(actor(g.staff),{warehouseId:g.warehouse.id,barcode:'UNKNOWN-'+randomUUID()})).toMatchObject({problem:'unknown'});
 await unchanged(()=>readReceivingScan(actor(g.driver),{warehouseId:g.warehouse.id,barcode:first.parcelCode}));
 await unchanged(()=>readReceivingScan({...actor(g.staff),companyId:randomUUID()},{warehouseId:g.warehouse.id,barcode:first.parcelCode}));
 const p=(scan as any).work,body={operationId:randomUUID(),action:'intake',expectedEventId:p.custody.id,expectedUpdatedAt:p.updatedAt,warehouseId:g.warehouse.id,parcelIds:p.parcelIds};
 await unchanged(()=>executeWarehouseCustody(actor(g.staff),g.orderId,{...body,parcelIds:[first.id]}));
 const cashBefore=JSON.stringify(await mockDb.cashCollection.findMany({where:{orderId:g.orderId},include:{events:true}}));
 const result=await executeWarehouseCustody(actor(g.staff),g.orderId,body);expect(await executeWarehouseCustody(actor(g.staff),g.orderId,body)).toEqual(result);
 expect(await readReceivingReceipt(actor(g.staff),g.orderId,body.operationId)).toEqual({result});
 await unchanged(()=>readReceivingReceipt(actor(g.driver),g.orderId,body.operationId));
 expect(await readReceivingScan(actor(g.staff),{warehouseId:g.warehouse.id,barcode:first.parcelCode})).toMatchObject({problem:'already-received'});
 expect(JSON.stringify(await mockDb.cashCollection.findMany({where:{orderId:g.orderId},include:{events:true}}))).toBe(cashBefore);
},180000);

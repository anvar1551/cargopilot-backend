jest.mock("../../src/config/prismaClient", () => ({
  __esModule: true,
  default: new Proxy({}, { get: (_target, key) => {
    const value = (mockDb as any)[key];
    return typeof value === "function" ? value.bind(mockDb) : value;
  } }),
}));
jest.mock("../../src/config/redis", () => ({
  getRedisClient: async () => null,
  getRedisPrefix: () => "synthetic-bank-upgrade",
  withRedisTimeout: (_name: string, work: () => unknown) => work(),
}));
jest.mock("../../src/modules/identity-access/transport/fastify-auth", () => ({
  fastifyAuth: () => async (request: any) => { request.user = mockActor; },
}));

import { randomUUID } from "crypto";
import { PrismaPg } from "@prisma/adapter-pg";
import { PrismaClient } from "@prisma/client";
import Fastify from "fastify";
import { Pool } from "pg";
import financeRoutes from "../../src/modules/finance-core/transport/fastify-routes";
import { createTenantDemoFixture, TENANT_DEMO_IDS as ids } from "../../src/modules/tenancy/demo-fixtures";
import { persistTenantDemoFixture } from "../tenancy/postgres-fixture.persistence";

const url = process.env.CARGOPILOT_WORKER_TEST_DATABASE_URL;
const run = process.env.CARGOPILOT_WORKER_RUN_ID;
const stage = process.env.CARGOPILOT_BANK_DIGEST_TEST_STAGE;
if (!url || !run || !/^[a-f0-9]{12}$/.test(run) || !["baseline", "candidate", "rollback"].includes(stage ?? ""))
  throw new Error("Disposable bank upgrade identity required");
const target = new URL(url);
if (target.hostname !== "127.0.0.1" || target.username !== "cp_worker_it" || target.pathname !== `/cp_worker_${run}`)
  throw new Error("Refusing non-disposable database");

const pool = new Pool({ connectionString: url, max: 2, connectionTimeoutMillis: 3000, options: "-c statement_timeout=5000" });
const fixture = createTenantDemoFixture();
const selected = fixture.companyMemberships.find(m => m.id === ids.companyMemberships.makerTransAsiaUz)!;
const mockActor = { id: selected.userId, tenantId: selected.tenantId, companyId: selected.companyId,
  tenantMembershipId: selected.tenantMembershipId, companyMembershipId: selected.id, membershipId: selected.id };
const app = Fastify();
let mockDb: PrismaClient;

async function account(legalEntityId: string) {
  return mockDb.financeBankAccount.findFirstOrThrow({
    where: { legalEntityId, code: "SYN-BANK" }, select: { id: true, legalEntityId: true, accountIdentifierMasked: true },
  });
}

async function seed() {
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    await persistTenantDemoFixture(client, fixture);
    await client.query("COMMIT");
  } finally {
    await client.query("ROLLBACK");
    client.release();
  }
  const permissions = await Promise.all(["finance.treasury.read", "finance.treasury.manage", "finance.bankReconciliation.read"]
    .map(key => mockDb.permission.create({ data: { key, resource: "synthetic", action: "synthetic" } })));
  await mockDb.role.create({ data: {
    companyId: selected.companyId, code: "synthetic-bank-upgrade", name: "Synthetic bank reviewer",
    rolePermissions: { create: permissions.map(p => ({ permissionId: p.id })) },
    membershipRoles: { create: { membershipId: selected.id } },
  } });
  await mockDb.membershipScope.create({ data: { membershipId: selected.id, scopeType: "company", scopeRefId: selected.companyId } });
  for (const entity of fixture.financeLegalEntities) {
    const bankId = randomUUID();
    await pool.query(`INSERT INTO "FinanceBankAccount"
      (id,"legalEntityId",code,name,"bankName","accountIdentifierHash","accountIdentifierMasked",currency,
       "idempotencyKey","createdByUserId","updatedByUserId","updatedAt")
      VALUES ($1,$2,'SYN-BANK','Synthetic account','Synthetic bank',$3,$4,'UZS','synthetic-retry-key',$5,$5,now())`,
      [bankId, entity.id, "1".repeat(64), entity.id === ids.legalEntities.transAsiaUz ? "******0678" : "****4321", selected.userId]);
    const paymentRun = await mockDb.financePaymentRun.create({ data: {
      legalEntityId: entity.id, bankAccountId: bankId, runNumber: "SYN-RUN", paymentDate: new Date("2026-01-01"),
      currency: "UZS", totalAmount: "1.25", fxRate: "1", status: "draft", idempotencyKey: randomUUID(),
      payloadHash: "synthetic", createdByUserId: selected.userId,
    } });
    await mockDb.financeBankStatement.create({ data: {
      legalEntityId: entity.id, bankAccountId: bankId, statementNumber: "SYN-STMT",
      periodStart: new Date("2026-01-01"), periodEnd: new Date("2026-01-02"), currency: "UZS",
      openingBalance: "0", totalDebits: "0", totalCredits: "1.25", closingBalance: "1.25", status: "draft",
      idempotencyKey: randomUUID(), payloadHash: "synthetic", createdByUserId: selected.userId,
      lines: { create: { legalEntityId: entity.id, bankAccountId: bankId, sequence: 1, bookingDate: new Date("2026-01-02"),
        direction: "credit", amount: "1.25", currency: "UZS", paymentRunId: paymentRun.id } },
    } });
  }
}

async function snapshot() {
  const rows = await pool.query(`SELECT
    (SELECT jsonb_agg(to_jsonb(a) - 'accountIdentifierHash' ORDER BY id) FROM "FinanceBankAccount" a) AS banks,
    (SELECT jsonb_agg(to_jsonb(a) ORDER BY id) FROM "FinancePaymentRun" a) AS runs,
    (SELECT jsonb_agg(to_jsonb(a) ORDER BY id) FROM "FinanceBankStatement" a) AS statements,
    (SELECT jsonb_agg(to_jsonb(a) ORDER BY id) FROM "FinanceBankStatementLine" a) AS lines,
    (SELECT count(*) FROM "FinanceAuditEvent") AS audits,
    (SELECT count(*) FROM "FinanceDomainEventOutbox") AS outbox`);
  return rows.rows[0];
}

beforeAll(async () => {
  const marker = await pool.query('SELECT "runId" FROM "_CPDisposableRun"');
  if (marker.rows.length !== 1 || marker.rows[0].runId !== run) throw new Error("Disposable ownership mismatch");
  mockDb = new PrismaClient({ adapter: new PrismaPg({ connectionString: url, max: 3, connectionTimeoutMillis: 3000 }) });
  if (stage === "baseline") await seed();
  await app.register(financeRoutes);
});
afterAll(async () => { await app.close(); await mockDb?.$disconnect(); await pool.end(); });

it("preserves masks, IDs and linked reads and fences foreign legal entities", async () => {
  const bank = await account(ids.legalEntities.transAsiaUz);
  const responses: Record<string, unknown> = {};
  for (const [path, listKey] of [["/bank-accounts", "items"], ["/payment-runs", "items"], ["/bank-statements", "items"]] as const) {
    const reply = await app.inject({ method: "GET", url: path + "?limit=10" });
    expect(reply.statusCode).toBe(200);
    const body = reply.json();
    expect(body[listKey]).toHaveLength(1);
    expect(path === "/bank-accounts" ? body.items[0] : body.items[0].bankAccount)
      .toMatchObject({ id: bank.id, accountIdentifierMasked: "******0678" });
    expect(reply.body).not.toContain("accountIdentifierHash");
    responses[path] = body;
  }
  for (const foreignEntity of [ids.legalEntities.transAsiaDe, ids.legalEntities.unrelated]) {
    const foreign = await account(foreignEntity);
    const run = await mockDb.financePaymentRun.findFirstOrThrow({ where: { bankAccountId: foreign.id }, select: { id: true } });
    const statement = await mockDb.financeBankStatement.findFirstOrThrow({ where: { bankAccountId: foreign.id }, select: { id: true } });
    for (const path of [`/bank-accounts?limit=1&cursor=${foreign.id}`, `/payment-runs/${run.id}`, `/bank-statements/${statement.id}`])
      expect((await app.inject({ method: "GET", url: path })).statusCode).toBe(404);
  }
  const checkpoint = { responses, linked: await snapshot() };
  if (stage === "baseline") {
    await pool.query('INSERT INTO "_CPBankDigestEvidence" (snapshot) VALUES ($1)', [JSON.stringify(checkpoint)]);
  } else {
    const baseline = await pool.query('SELECT snapshot FROM "_CPBankDigestEvidence"');
    expect(baseline.rows).toHaveLength(1);
    expect(checkpoint).toEqual(baseline.rows[0].snapshot);
  }
});

it("preserves authorization and makes zero writes through the blocked HTTP routes", async () => {
  const before = await snapshot();
  const bank = await account(ids.legalEntities.transAsiaUz);
  const requests = [
    { method: "POST" as const, url: "/bank-accounts", payload: { idempotencyKey: "synthetic-post-key", code: "SYN-POST",
      name: "Synthetic account", bankName: "Synthetic bank", accountIdentifier: "SYNTHETIC-INPUT", currency: "UZS" } },
    { method: "PATCH" as const, url: `/bank-accounts/${bank.id}/status`, payload: { isActive: false } },
  ];
  for (const request of requests) {
    const reply = await app.inject(request);
    expect(reply.statusCode).toBe(409);
    expect(reply.json().code).toBe("FINANCE_BANK_CONFIGURATION_APPROVAL_REQUIRED");
  }
  expect(await snapshot()).toEqual(before);
});

it("drops just the identifier digest and keeps entity-scoped code and retry-key uniqueness", async () => {
  const catalog = await pool.query(`SELECT
    EXISTS (SELECT 1 FROM pg_attribute WHERE attrelid = 'public."FinanceBankAccount"'::regclass
      AND attname = 'accountIdentifierHash' AND NOT attisdropped) AS column_exists,
    to_regclass('public."FinanceBankAccount_legalEntityId_accountIdentifierHash_key"') IS NOT NULL AS index_exists`);
  expect(catalog.rows[0]).toEqual({ column_exists: stage === "baseline", index_exists: stage === "baseline" });
  if (stage === "baseline") return;
  const bank = await account(ids.legalEntities.transAsiaUz);
  const before = await snapshot();
  for (const [code, key, constraint] of [
    ["SYN-BANK", "different-key", "FinanceBankAccount_legalEntityId_code_key"],
    ["DIFFERENT-CODE", "synthetic-retry-key", "FinanceBankAccount_legalEntityId_idempotencyKey_key"],
  ]) {
    await expect(mockDb.financeBankAccount.create({ data: {
      legalEntityId: bank.legalEntityId, code, idempotencyKey: key, name: "Synthetic duplicate",
      bankName: "Synthetic bank", accountIdentifierMasked: bank.accountIdentifierMasked, currency: "UZS",
      createdByUserId: selected.userId, updatedByUserId: selected.userId,
    } })).rejects.toMatchObject({ code: "P2002", message: expect.stringContaining(constraint) });
  }
  expect(await snapshot()).toEqual(before);
});

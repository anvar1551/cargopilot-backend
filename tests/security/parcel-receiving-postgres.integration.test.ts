jest.mock("../../src/config/prismaClient", () => ({
  __esModule: true,
  default: new Proxy(
    {},
    {
      get: (_t, k) => {
        const v = (db as any)[k];
        return typeof v === "function" ? v.bind(db) : v;
      },
    },
  ),
}));
// Real PostgreSQL/auth round trips, not an in-memory unit test; keep test runner from
// abandoning a live transaction at its default five-second unit-test deadline.
jest.setTimeout(30000);
jest.mock("../../src/config/redis", () => ({
  getRedisClient: async () => null,
  getRedisPrefix: () => "disposable-parcel-receiving",
}));
import { PrismaClient } from "@prisma/client";
import { PrismaPg } from "@prisma/adapter-pg";
import { Pool } from "pg";
import { randomUUID } from "crypto";
import { createTenantDemoFixture } from "../../src/modules/tenancy/demo-fixtures";
import { persistTenantDemoFixture } from "../tenancy/postgres-fixture.persistence";
import { syntheticDriverOwner } from "./driver-provisioning.fixture";
import {
  authorizeCompanyDriverDelegator,
  createCompanyDriverInvitation,
  acceptCompanyDriverInvitation,
} from "../../src/modules/identity-access/application/driver-delegation";
import { requireCustodyActor } from "../../src/modules/orders-core/domain/custody-access";
import {
  receivingMutation,
  readReceiving,
} from "../../src/modules/orders-core/receiving/service";
import { executeWarehouseCustody } from "../../src/modules/orders-core/operations/warehouse-custody";
import { blockLegacyReceiving } from "../../src/modules/orders-core/receiving/guard";
import { maintainWarehouseIncidents } from "../../src/modules/orders-core/receiving/maintenance";
import { SYSTEM_PERMISSIONS } from "../../src/modules/identity-access/permission-registry";
import { uploadIncidentEvidence,readIncidentEvidence } from '../../src/modules/orders-core/receiving/evidence';
import { incidentQueue } from '../../src/modules/orders-core/receiving/discovery';
import { mkdtempSync,rmSync } from 'fs';
import { tmpdir } from 'os';
import path from 'path';
// pngjs is an existing runtime-only dependency; type only the fixture encoder used here.
const { PNG } = require('pngjs') as { PNG: { sync: { write(input: { width: number; height: number; data: Buffer }): Buffer } } };
const url = process.env.CARGOPILOT_WORKER_TEST_DATABASE_URL!,
  run = process.env.CARGOPILOT_WORKER_RUN_ID!;
if (
  !url ||
  !/^[a-f0-9]{12}$/.test(run) ||
  new URL(url).pathname !== "/cp_worker_" + run ||
  new URL(url).hostname !== "127.0.0.1"
)
  throw Error("Owned disposable database required");
let db: PrismaClient,
  owner: ReturnType<typeof syntheticDriverOwner>,
  staff: any,
  reviewer: any,
  fallback: any,
  driver: any;
let evidenceDirectory:string;const priorEvidence=process.env.CARGOPILOT_WAREHOUSE_EVIDENCE_DIRECTORY;
const fixture = createTenantDemoFixture(),
  base = fixture.companyMemberships[0],
  wh = fixture.warehouses[0].id,
  orderId = fixture.orders[0].id;
let parcels: string[], offerId: string;
const actor = (m: typeof base) => ({
  id: m.userId,
  membershipId: m.id,
  companyMembershipId: m.id,
  tenantMembershipId: m.tenantMembershipId,
  tenantId: m.tenantId,
  companyId: m.companyId,
});
async function grant(a: any, keys: string[]) {
  const role = await db.role.create({
    data: {
      companyId: a.companyId,
      code: randomUUID(),
      name: "Disposable receiving capability",
    },
  });
  for (const key of keys) {
    const p = await db.permission.upsert({
      where: { key },
      create: { key, resource: "synthetic", action: key },
      update: {},
    });
    await db.rolePermission.create({
      data: { roleId: role.id, permissionId: p.id },
    });
  }
  await db.membershipRole.create({
    data: { membershipId: a.companyMembershipId, roleId: role.id },
  });
  await db.membershipScope.createMany({
    data: [
      {
        membershipId: a.companyMembershipId,
        scopeType: "company",
        scopeRefId: a.companyId,
      },
      {
        membershipId: a.companyMembershipId,
        scopeType: "warehouse",
        scopeRefId: wh,
      },
    ],
    skipDuplicates: true,
  });
}
async function state() {
  return readReceiving(staff, orderId, wh);
}
async function prepare(ids: string[]) {
  const v = (await state()).version!;
  return (await receivingMutation(staff, orderId, "check", {
    operationId: randomUUID(),
    expectedVersion: v,
    warehouseId: wh,
    parcelIds: ids,
    method: "physical-recheck",
  })) as any;
}
function basis(version: number) {
  return {
    operationId: randomUUID(),
    expectedVersion: version,
    warehouseId: wh,
    ownerMembershipId: reviewer.companyMembershipId,
    fallbackMembershipId: fallback.companyMembershipId,
    followUpAt: new Date(Date.now() + 3600000).toISOString(),
  };
}
beforeAll(async () => {
  const pool = new Pool({ connectionString: url });
  const client = await pool.connect();
  try {
    await persistTenantDemoFixture(client, { ...fixture, invoices: [] });
  } finally {
    client.release();
    await pool.end();
  }
  db = new PrismaClient({
    adapter: new PrismaPg({ connectionString: url, max: 4 }),
  });
  await db.permission.createMany({
    data: SYSTEM_PERMISSIONS,
    skipDuplicates: true,
  });
  staff = actor(base);
  reviewer = actor(fixture.companyMemberships[3]);
  fallback = actor(fixture.companyMemberships[4]);
  await grant(staff, [
    "shipment.view",
    "shipment.custody.intake",
    "warehouse.incident.report",
    "memberships.invite",
    "membership.inviteDriver",
  ]);
  await grant(reviewer, [
    "shipment.view",
    "warehouse.incident.followUp",
    "warehouse.incident.review",
  ]);
  await grant(fallback, ["shipment.view", "warehouse.incident.followUp"]);
  owner = syntheticDriverOwner();
  await authorizeCompanyDriverDelegator(
    db,
    owner.request(staff.companyMembershipId),
  );
  const invitation = await createCompanyDriverInvitation(db, staff, {
    operationId: randomUUID(),
    email: "receiving-driver-" + run + "@example.invalid",
    profileRevision: "local-driver.v1",
    reason: "Disposable exact parcel receiving test",
  });
  const accepted = await acceptCompanyDriverInvitation(db, {
    token: invitation.token,
    operationId: randomUUID(),
    name: "Disposable recorded pickup driver",
    password: randomUUID() + "-disposable",
  });
  driver = {
    id: accepted.userId,
    membershipId: accepted.companyMembershipId,
    companyMembershipId: accepted.companyMembershipId,
    companyId: base.companyId,
    tenantId: base.tenantId,
    tenantMembershipId: (
      await db.companyMembership.findUniqueOrThrow({
        where: { id: accepted.companyMembershipId },
      })
    ).tenantMembershipId,
  };
  await db.order.update({
    where: { id: orderId },
    data: {
      status: "picked_up",
      assignedOrgId: base.companyId,
      currentWarehouseId: null,
      assignedDriverId: driver.id,
    },
  });
  parcels = [randomUUID(), randomUUID(), randomUUID()];
  await db.parcel.createMany({
    data: parcels.map((id, i) => ({
      id,
      orderId,
      parcelCode: "RECEIVING-" + run + "-" + (i + 1) + "/3",
      pieceNo: i + 1,
      pieceTotal: 3,
    })),
  });
  const tracking = await db.tracking.create({
      data: {
        orderId,
        status: "picked_up",
        actorId: driver.id,
        timestamp: new Date(),
      },
    }),
    operationId = randomUUID();
  offerId = randomUUID();
  await db.orderCustodyAction.create({
    data: {
      id: offerId,
      tenantId: base.tenantId,
      companyId: base.companyId,
      orderId,
      operationId,
      sequence: 1,
      action: "pickup-offer",
      phase: "pickup-offered",
      actorUserId: driver.id,
      companyMembershipId: driver.companyMembershipId,
      tenantMembershipId: driver.tenantMembershipId,
      intentHash: "a".repeat(64),
      intent: { disposable: true },
      destinationWarehouseId: wh,
      driverUserId: driver.id,
      driverMembershipId: driver.companyMembershipId,
      trackingId: tracking.id,
      beforeState: {},
      result: {},
    },
  });
  await db.orderCustodyParcel.createMany({
    data: parcels.map((parcelId) => ({ actionId: offerId, parcelId, orderId })),
  });
}, 60000);
afterAll(async () => {
  owner?.cleanup();
  await db?.$disconnect();
  if(evidenceDirectory&&path.dirname(evidenceDirectory)===path.resolve(tmpdir())&&path.basename(evidenceDirectory).startsWith('cp-receiving-evidence-'))rmSync(evidenceDirectory,{recursive:true});
  if(priorEvidence===undefined)delete process.env.CARGOPILOT_WAREHOUSE_EVIDENCE_DIRECTORY;else process.env.CARGOPILOT_WAREHOUSE_EVIDENCE_DIRECTORY=priorEvidence;
});
it("partial receipt changes only accepted parcels, atomically opens persistent shortage and rejects legacy whole-order actions", async () => {
  const checked = await prepare(parcels.slice(0, 2));
  const input = {
    ...basis(0),
    parcelIds: parcels.slice(0, 2),
    physicalCheckId: checked.physicalCheckId,
    reason: "Third parcel expected on a later arrival",
  };
  const result = await receivingMutation(staff, orderId, "receive", input);
  expect(await receivingMutation(staff, orderId, "receive", input)).toEqual(
    result,
  );
  const s = await state();
  expect(s.partial).toBe(true);
  expect(s.parcels?.filter((p) => p.warehouseId === wh)).toHaveLength(2);
  expect(
    s.parcels?.find((p) => p.parcelId === parcels[2])?.holderMembershipId,
  ).toBe(driver.companyMembershipId);
  expect(
    s.incidents?.filter((c) => c.kind === "shortage" && c.status === "open"),
  ).toHaveLength(1);
  expect(
    await db.order.findUnique({
      where: { id: orderId },
      select: { assignedDriverId: true, currentWarehouseId: true },
    }),
  ).toEqual({ assignedDriverId: driver.id, currentWarehouseId: null });
  await expect(
    blockLegacyReceiving(db as any, staff, orderId),
  ).rejects.toMatchObject({ statusCode: 409 });
  const o = await db.order.findUniqueOrThrow({ where: { id: orderId } });
  await expect(
    executeWarehouseCustody(staff, orderId, {
      operationId: randomUUID(),
      action: "intake",
      expectedEventId: offerId,
      expectedUpdatedAt: o.updatedAt.toISOString(),
      warehouseId: wh,
      parcelIds: parcels,
    }),
  ).rejects.toMatchObject({ statusCode: 409 });
  await expect(
    receivingMutation(staff, orderId, "receive", {
      ...input,
      parcelIds: [parcels[2]],
    }),
  ).rejects.toMatchObject({ statusCode: 409 });
});
it("wrong scope and revoked authority produce no writes; case remains visible when its owner loses eligibility", async () => {
  const before =
    await db.$queryRaw`SELECT count(*)::int AS n FROM "WarehouseOperation"`;
  await expect(
    readReceiving(actor(fixture.companyMemberships[2]), orderId, wh),
  ).rejects.toMatchObject({ statusCode: 403 });
  await db.membershipScope.deleteMany({
    where: {
      membershipId: reviewer.companyMembershipId,
      scopeType: "warehouse",
    },
  });
  expect((await state()).incidents?.[0].needsReassignment).toBe(true);
  expect(
    await db.$queryRaw`SELECT count(*)::int AS n FROM "WarehouseOperation"`,
  ).toEqual(before);
  await db.membershipScope.create({
    data: {
      membershipId: reviewer.companyMembershipId,
      scopeType: "warehouse",
      scopeRefId: wh,
    },
  });
});
it("damage remains present and separate from shortage; review changes neither holder nor release", async () => {
  const s = await state();
  await receivingMutation(staff, orderId, "report", {
    ...basis(s.version!),
    kind: "damage",
    parcelId: parcels[2],
    description: "Visible damage on the remaining carton",
    evidenceIds: [],
  });
  const current = await state(),
    damage = current.incidents!.find((c) => c.kind === "damage")!;
  await expect(
    receivingMutation(staff, orderId, "decision", {
      operationId: randomUUID(),
      expectedVersion: current.version,
      warehouseId: wh,
      incidentId: damage.id,
      expectedRevision: damage.revision,
      decision: "receipt-with-reservation",
      note: "Verified condition allows reserved warehouse receipt",
    }),
  ).rejects.toMatchObject({ statusCode: 403 });
  const request = {
    operationId: randomUUID(),
    expectedVersion: current.version,
    warehouseId: wh,
    incidentId: damage.id,
    expectedRevision: damage.revision,
    decision: "receipt-with-reservation",
    note: "Verified condition allows reserved warehouse receipt",
  };
  await receivingMutation(reviewer, orderId, "decision", request);
  await expect(
    receivingMutation(reviewer, orderId, "decision", {
      ...request,
      operationId: randomUUID(),
      decision: "hold",
    }),
  ).rejects.toMatchObject({ statusCode: 409 });
  expect(
    (await state()).parcels?.find((p) => p.parcelId === parcels[2])
      ?.holderMembershipId,
  ).toBe(driver.companyMembershipId);
});
it("late receipt resolves only its shortage; damage hold survives, aggregate completes, dispatch remains denied", async () => {
  const checked = await prepare([parcels[2]]),
    s = await state();
  await receivingMutation(staff, orderId, "receive", {
    operationId: randomUUID(), expectedVersion:s.version!, warehouseId:wh,
    parcelIds: [parcels[2]],
    physicalCheckId: checked.physicalCheckId,
    reason: "Missing parcel arrived with the recorded driver",
  });
  const after = await state();
  expect(after.completed).toBe(true);
  expect(after.incidents?.find((c) => c.kind === "shortage")?.status).toBe(
    "resolved",
  );
  expect(after.incidents?.find((c) => c.kind === "damage")?.dispatchHold).toBe(
    true,
  );
  await expect(
    blockLegacyReceiving(db as any, staff, orderId),
  ).rejects.toMatchObject({ statusCode: 409 });
});
it("scheduler recovers persisted deadlines and deduplicates alerts across restart/repeat", async () => {
  const s = await state(),
    c = s.incidents!.find((c) => c.kind === "damage")!;
  const now = new Date(Date.now() + 3 * 86400000);
  await maintainWarehouseIncidents(now);
  const count = await db.userNotification.count();
  expect(count).toBeGreaterThan(0);
  await maintainWarehouseIncidents(now);
  expect(await db.userNotification.count()).toBe(count);
  const oldNotice = await db.$queryRaw<{notificationId:string}[]>`SELECT "notificationId" FROM "WarehouseIncidentNotice" LIMIT 1`;
  await db.userNotification.delete({where:{id:oldNotice[0].notificationId}});
  await maintainWarehouseIncidents(now);
  expect(await db.userNotification.count()).toBe(count-1);
  expect((await db.$queryRaw<{count:bigint}[]>`SELECT count(*) AS count FROM "WarehouseIncidentNotice" WHERE "notificationId"=${oldNotice[0].notificationId}::uuid`)[0].count).toBe(1n);
});
async function freshIncoming() {
  const id = randomUUID(),
    parcelIds = [randomUUID(), randomUUID(), randomUUID()],
    offer = randomUUID();
  await db.order.create({
    data: {
      id,
      tenantId: base.tenantId,
      ownerOrgId: base.companyId,
      assignedOrgId: base.companyId,
      assignedDriverId: driver.id,
      customerId: fixture.orders[0].customerId,
      customerEntityId: fixture.orders[0].customerEntityId,
      orderNumber: "SYN-RECEIVING-" + id,
      pickupAddress: "Disposable pickup",
      dropoffAddress: "Disposable delivery",
      status: "picked_up",
    },
  });
  await db.parcel.createMany({
    data: parcelIds.map((pid, i) => ({
      id: pid,
      orderId: id,
      parcelCode: id + "-" + (i + 1) + "/3",
      pieceNo: i + 1,
      pieceTotal: 3,
    })),
  });
  const t = await db.tracking.create({
    data: { orderId: id, status: "picked_up", actorId: driver.id },
  });
  await db.orderCustodyAction.create({
    data: {
      id: offer,
      tenantId: base.tenantId,
      companyId: base.companyId,
      orderId: id,
      operationId: randomUUID(),
      sequence: 1,
      action: "pickup-offer",
      phase: "pickup-offered",
      actorUserId: driver.id,
      companyMembershipId: driver.companyMembershipId,
      tenantMembershipId: driver.tenantMembershipId,
      intentHash: "b".repeat(64),
      intent: { disposable: true },
      destinationWarehouseId: wh,
      driverUserId: driver.id,
      driverMembershipId: driver.companyMembershipId,
      trackingId: t.id,
      beforeState: {},
      result: {},
    },
  });
  await db.orderCustodyParcel.createMany({
    data: parcelIds.map((parcelId) => ({
      actionId: offer,
      parcelId,
      orderId: id,
    })),
  });
  const check = async (ids = parcelIds) =>
    (await receivingMutation(staff, id, "check", {
      operationId: randomUUID(),
      warehouseId: wh,
      expectedVersion: 0,
      method: "physical-recheck",
      parcelIds: ids,
    })) as any;
  return { id, parcelIds, offer, check };
}
it("normal complete legacy receipt remains supported with no incident workflow", async () => {
  const f = await freshIncoming(),
    o = await db.order.findUniqueOrThrow({ where: { id: f.id } });
  const result = await executeWarehouseCustody(staff, f.id, {
    operationId: randomUUID(),
    action: "intake",
    expectedEventId: f.offer,
    expectedUpdatedAt: o.updatedAt.toISOString(),
    warehouseId: wh,
    parcelIds: f.parcelIds,
  });
  expect(result).toMatchObject({ phase: "warehouse", currentWarehouseId: wh });
});
it("receipt, case and hold roll back together on a PostgreSQL failure", async () => {
  const f = await freshIncoming(),
    check = await f.check(f.parcelIds.slice(0, 2));
  await db.$executeRawUnsafe(
    `CREATE FUNCTION cp_receiving_fixture_fail() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'Disposable forced failure'; END $$`,
  );
  await db.$executeRawUnsafe(
    `CREATE TRIGGER cp_receiving_fixture_fail BEFORE INSERT ON "WarehouseIncident" FOR EACH ROW EXECUTE FUNCTION cp_receiving_fixture_fail()`,
  );
  try {
    await expect(
      receivingMutation(staff, f.id, "receive", {
        ...basis(0),
        parcelIds: f.parcelIds.slice(0, 2),
        physicalCheckId: check.physicalCheckId,
        reason: "Disposable missing carton report",
      }),
    ).rejects.toThrow();
  } finally {
    await db.$executeRawUnsafe(
      'DROP TRIGGER cp_receiving_fixture_fail ON "WarehouseIncident"',
    );
    await db.$executeRawUnsafe("DROP FUNCTION cp_receiving_fixture_fail()");
  }
  const s = await readReceiving(staff, f.id, wh);
  expect(s.version).toBe(0);
  expect(
    s.parcels?.every(
      (p) => p.holderMembershipId === driver.companyMembershipId,
    ),
  ).toBe(true);
  expect(s.incidents).toHaveLength(0);
});
it("acceptance racing cancellation commits only one outcome; accepted parcels cannot be cancelled", async () => {
  const f = await freshIncoming(),
    checked = await f.check();
  const responses = await Promise.allSettled([
    receivingMutation(staff, f.id, "receive", {
      ...basis(0),
      parcelIds: f.parcelIds,
      physicalCheckId: checked.physicalCheckId,
      reason: "All physical parcels received now",
    }),
    receivingMutation(driver, f.id, "cancel", {
      operationId: randomUUID(),
      expectedVersion: 0,
      offerId: f.offer,
      parcelIds: f.parcelIds,
    }),
  ]);
  expect(responses.filter((r) => r.status === "fulfilled")).toHaveLength(1);
  const s = await readReceiving(staff, f.id, wh);
  if (s.completed)
    await expect(
      receivingMutation(driver, f.id, "cancel", {
        operationId: randomUUID(),
        expectedVersion: s.version,
        offerId: f.offer,
        parcelIds: f.parcelIds,
      }),
    ).rejects.toThrow();
  else
    expect(
      s.parcels?.every(
        (p) =>
          p.holderMembershipId === driver.companyMembershipId &&
          p.pendingOfferId === null,
      ),
    ).toBe(true);
});
it("pending remainder cancels idempotently and reoffers only exact unaccepted parcels, without erasing shortage", async () => {
  const f = await freshIncoming(),
    checked = await f.check(f.parcelIds.slice(0, 2));
  await receivingMutation(staff, f.id, "receive", {
    ...basis(0),
    parcelIds: f.parcelIds.slice(0, 2),
    physicalCheckId: checked.physicalCheckId,
    reason: "One parcel expected on later trip",
  });
  const x = {
      operationId: randomUUID(),
      expectedVersion: 1,
      offerId: f.offer,
      parcelIds: [f.parcelIds[2]],
    },
    r = await receivingMutation(driver, f.id, "cancel", x);
  expect(await receivingMutation(driver, f.id, "cancel", x)).toEqual(r);
  await expect(
    receivingMutation(driver, f.id, "cancel", {
      ...x,
      operationId: randomUUID(),
      expectedVersion: 2,
      parcelIds: [f.parcelIds[0]],
    }),
  ).rejects.toThrow();
  await receivingMutation(driver, f.id, "reoffer", {
    operationId: randomUUID(),
    expectedVersion: 2,
    warehouseId: wh,
    parcelIds: [f.parcelIds[2]],
  });
  const s = await readReceiving(staff, f.id, wh);
  expect(s.parcels?.filter((p) => p.warehouseId === wh)).toHaveLength(2);
  expect(
    s.incidents?.filter((c) => c.kind === "shortage" && c.status === "open"),
  ).toHaveLength(1);
});
it("expired physical observations cannot authorize receipt and wrong warehouse cannot read or write", async () => {
  const f = await freshIncoming(),
    check = await f.check();
  const expired=randomUUID(),oldOperation=randomUUID();
  // Explicit disposable fixture for an old attestation; existing attestations are immutable.
  await db.$executeRaw`INSERT INTO "WarehouseOperation"("operationId","tenantId","companyId","orderId","actorMembershipId","intentHash",intent,kind,result) VALUES(${oldOperation}::uuid,${base.tenantId}::uuid,${base.companyId}::uuid,${f.id}::uuid,${staff.companyMembershipId}::uuid,${'c'.repeat(64)},'{}'::jsonb,'check','{}'::jsonb)`;
  await db.$executeRaw`INSERT INTO "WarehousePhysicalCheck"(id,"tenantId","companyId","orderId","warehouseId","actorMembershipId","expectedVersion","parcelIds",method,"operationId","createdAt") SELECT ${expired}::uuid,"tenantId","companyId","orderId","warehouseId","actorMembershipId","expectedVersion","parcelIds",method,${oldOperation}::uuid,clock_timestamp()-interval '6 minutes' FROM "WarehousePhysicalCheck" WHERE id=${check.physicalCheckId}::uuid`;
  await expect(
    receivingMutation(staff, f.id, "receive", {
      ...basis(0),
      parcelIds: f.parcelIds,
      physicalCheckId: expired,
      reason: "Expired presence must be rejected",
    }),
  ).rejects.toMatchObject({ statusCode: 409 });
  await expect(
    readReceiving(staff, f.id, fixture.warehouses[2].id),
  ).rejects.toMatchObject({ statusCode: 403 });
  const s = await readReceiving(staff, f.id, wh);
  expect(
    s.parcels?.every(
      (p) => p.holderMembershipId === driver.companyMembershipId,
    ),
  ).toBe(true);
});
it('secure evidence is normalized, immutable, scoped and new evidence invalidates the reviewed revision',async()=>{
 evidenceDirectory=mkdtempSync(path.join(tmpdir(),'cp-receiving-evidence-'));process.env.CARGOPILOT_WAREHOUSE_EVIDENCE_DIRECTORY=evidenceDirectory;
 const png=PNG.sync.write({width:2,height:2,data:Buffer.alloc(16,255)}),operationId=randomUUID();
 const receipt=await uploadIncidentEvidence(staff,orderId,parcels[2],operationId,png);expect(await uploadIncidentEvidence(staff,orderId,parcels[2],operationId,png)).toEqual(receipt);
 expect((await readIncidentEvidence(staff,orderId,operationId)).length).toBeGreaterThan(0);
 await expect(readIncidentEvidence(actor(fixture.companyMemberships[2]),orderId,operationId)).rejects.toMatchObject({statusCode:403});
 await expect(uploadIncidentEvidence(staff,orderId,parcels[2],randomUUID(),Buffer.from('not a real image'))).rejects.toMatchObject({statusCode:415});
 const s=await state(),c=s.incidents!.find(i=>i.kind==='damage')!;await receivingMutation(staff,orderId,'evidence',{operationId:randomUUID(),expectedVersion:s.version,warehouseId:wh,incidentId:c.id,expectedRevision:c.revision,evidenceIds:[operationId],note:'Additional observed carton evidence added'});
 const revised=(await state()).incidents!.find(i=>i.id===c.id)!;expect(revised.authorizedRevision).toBeNull();expect(revised.dispatchHold).toBe(true);expect(revised.revision).toBeGreaterThan(c.revision);
 await expect(receivingMutation(reviewer,orderId,'decision',{operationId:randomUUID(),expectedVersion:s.version,warehouseId:wh,incidentId:c.id,expectedRevision:c.revision,decision:'receipt-with-reservation',note:'Stale prior content cannot authorize new evidence'})).rejects.toMatchObject({statusCode:409});
});
it('no eligible owner or fallback does not hide or close a case, and follow-up never resets overdue history',async()=>{
 const before=(await state()).incidents!.find(c=>c.kind==='damage')!,now=new Date(Date.now()+4*86400000);await maintainWarehouseIncidents(now);
 await db.membershipScope.deleteMany({where:{membershipId:{in:[reviewer.companyMembershipId,fallback.companyMembershipId]},scopeType:'warehouse'}});
 try{const q=await incidentQueue(staff,{warehouseId:wh});expect(q.items.some((i:any)=>i.id===before.id&&i.needsReassignment)).toBe(true);const n=await db.userNotification.count();await maintainWarehouseIncidents(now);expect(await db.userNotification.count()).toBe(n);}finally{await db.membershipScope.createMany({data:[reviewer,fallback].map(a=>({membershipId:a.companyMembershipId,scopeType:'warehouse',scopeRefId:wh})),skipDuplicates:true});}
 const s=await state(),c=s.incidents!.find(i=>i.id===before.id)!;
 await receivingMutation(reviewer,orderId,'followUp',{...basis(s.version!),incidentId:c.id,expectedRevision:c.revision,note:'Explicit follow-up while retaining overdue history',followUpAt:new Date(Date.now()+5*86400000).toISOString()});
 const updated=(await state()).incidents!.find(i=>i.id===c.id)!;expect(updated.originalDueAt).toEqual(c.originalDueAt);expect(updated.firstOverdueAt).toEqual(c.firstOverdueAt);expect(updated.status).toBe('open');expect(updated.dispatchHold).toBe(true);
});

it('runtime allowlist grants only exact new-table operations and preserves append-only denial in PostgreSQL',async()=>{
 const {install,statements}=require('../../scripts/runtime-privileges.cjs');const pool=new Pool({connectionString:url,max:1}),client=await pool.connect();const role='cp_incident_rt_'+randomUUID().replace(/-/g,'');
 try{
  await client.query('CREATE ROLE "'+role+'" NOLOGIN NOSUPERUSER NOBYPASSRLS NOCREATEDB NOCREATEROLE');
  await client.query('GRANT USAGE ON SCHEMA public TO "'+role+'"'); // Foundational disposable role setup, not a feature installer grant.
  const before=await install(client,{profile:'warehouse-receiving.v1',role});expect(before.tables.some((t:any)=>t.missing.length)).toBe(true);
  await client.query('BEGIN');const result=await install(client,{profile:'warehouse-receiving.v1',role,apply:true});await client.query('COMMIT');expect(result.sequences).toEqual([]);expect(result.tables.every((t:any)=>!t.missing.length&&!t.excess.length)).toBe(true);
  await client.query('SET ROLE "'+role+'"');await client.query('SELECT count(*) FROM "WarehouseIncident"');await client.query('UPDATE "WarehouseReceiptSession" SET version=version+1 WHERE false');
  for(const sql of ['DELETE FROM "WarehouseIncident" WHERE false','TRUNCATE "WarehouseOperation"','UPDATE "WarehouseOperation" SET kind=kind WHERE false','ALTER TABLE "WarehouseIncident" ADD COLUMN unsafe_test text']){await expect(client.query(sql)).rejects.toMatchObject({code:'42501'});}
  await client.query('RESET ROLE');
  expect(statements('warehouse-receiving.v1',role).join(';')).not.toMatch(/ALL|SEQUENCE|SCHEMA public TO/);
 }finally{await client.query('RESET ROLE');for(const t of Object.keys(require('../../scripts/runtime-privileges.cjs').profiles['warehouse-receiving.v1']))await client.query('REVOKE SELECT,INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER ON TABLE public."'+t+'" FROM "'+role+'"');await client.query('REVOKE USAGE ON SCHEMA public FROM "'+role+'"');await client.query('DROP ROLE "'+role+'"');client.release();await pool.end();}
});

it('owner-only and reviewer-only profiles read scoped cases and private evidence without reporting or intake',async()=>{
 const {incidentDetail,incidentOwners}=await import('../../src/modules/orders-core/receiving/discovery');
 const record=(await state()).incidents!.find(i=>i.kind==='damage')!;
 const evidence=await db.$queryRaw<{id:string}[]>`SELECT id FROM "WarehouseEvidence" WHERE "incidentId"=${record.id}::uuid`;
 expect(evidence.length).toBeGreaterThan(0);
 for(const [person,key] of [[fallback,'warehouse.incident.followUp'],[reviewer,'warehouse.incident.review']] as const){
  const original=await db.membershipRole.findMany({where:{membershipId:person.companyMembershipId}});
  await db.membershipRole.deleteMany({where:{membershipId:person.companyMembershipId}});
  try{
   await grant(person,[key,'notifications.read']);
   expect((await incidentQueue(person,{warehouseId:wh})).items.some(i=>i.id===record.id)).toBe(true);
   expect((await incidentDetail(person,orderId,wh,record.id)).evidence.some(i=>i.id===evidence[0].id)).toBe(true);
   expect((await readIncidentEvidence(person,orderId,evidence[0].id)).length).toBeGreaterThan(0);
   if(key==='warehouse.incident.followUp')expect((await incidentOwners(person,wh)).items.length).toBeGreaterThan(0);
   await expect(requireCustodyActor(person,'warehouse.incident.report')).rejects.toMatchObject({statusCode:403});
   await expect(requireCustodyActor(person,'shipment.custody.intake')).rejects.toMatchObject({statusCode:403});
   await expect(incidentQueue(person,{warehouseId:randomUUID()})).rejects.toMatchObject({statusCode:403});
  }finally{
   await db.membershipRole.deleteMany({where:{membershipId:person.companyMembershipId}});
   await db.membershipRole.createMany({data:original});
  }
 }
});

it('complete receipt needs no case setup and retains its immutable retry identity',async()=>{
 const f=await freshIncoming(),check=await f.check();
 const input={operationId:randomUUID(),expectedVersion:0,warehouseId:wh,parcelIds:f.parcelIds,physicalCheckId:check.physicalCheckId};
 const result=await receivingMutation(staff,f.id,'receive',input);
 expect(await receivingMutation(staff,f.id,'receive',input)).toEqual(result);
 const current=await readReceiving(staff,f.id,wh);expect(current.completed).toBe(true);expect(current.incidents).toHaveLength(0);
 await expect(receivingMutation(staff,f.id,'receive',{...input,reason:'Conflicting optional content must not replace a receipt'})).rejects.toMatchObject({statusCode:409});
});
it('new shortages still require complete eligible setup and rejection writes nothing',async()=>{
 const f=await freshIncoming(),check=await f.check([f.parcelIds[0]]);
 const body={operationId:randomUUID(),expectedVersion:0,warehouseId:wh,parcelIds:[f.parcelIds[0]],physicalCheckId:check.physicalCheckId};
 const before=await db.$queryRaw`SELECT version FROM "WarehouseReceiptSession" WHERE "orderId"=${f.id}::uuid`;
 for(const input of [body,{...body,ownerMembershipId:reviewer.companyMembershipId}])await expect(receivingMutation(staff,f.id,'receive',input)).rejects.toThrow();
 expect(await db.$queryRaw`SELECT version FROM "WarehouseReceiptSession" WHERE "orderId"=${f.id}::uuid`).toEqual(before);
 expect(await db.$queryRaw`SELECT id FROM "WarehouseIncident" WHERE "orderId"=${f.id}::uuid`).toEqual([]);
 expect(await db.$queryRaw`SELECT "operationId" FROM "WarehouseOperation" WHERE "operationId"=${body.operationId}::uuid`).toEqual([]);
 expect((await readReceiving(staff,f.id,wh)).parcels?.every(p=>p.holderMembershipId===driver.companyMembershipId)).toBe(true);
 await expect(receivingMutation(staff,f.id,'receive',{...body,...basis(0),ownerMembershipId:randomUUID(),reason:'A new shortage needs an eligible named owner'})).rejects.toMatchObject({statusCode:403});
});
it('later partial receipts retain existing owners and deadlines without requiring new setup',async()=>{
 const f=await freshIncoming(),firstCheck=await f.check([f.parcelIds[0]]);
 await receivingMutation(staff,f.id,'receive',{...basis(0),parcelIds:[f.parcelIds[0]],physicalCheckId:firstCheck.physicalCheckId,reason:'Remaining parcels expected in a later arrival'});
 const before=await db.$queryRaw`SELECT id,"parcelId","ownerMembershipId","fallbackMembershipId","followUpAt","originalDueAt","firstOverdueAt" FROM "WarehouseIncident" WHERE "orderId"=${f.id}::uuid ORDER BY "parcelId"`;
 const current=await readReceiving(staff,f.id,wh),check=await receivingMutation(staff,f.id,'check',{operationId:randomUUID(),expectedVersion:current.version,warehouseId:wh,parcelIds:[f.parcelIds[1]],method:'physical-recheck'}) as any;
 await receivingMutation(staff,f.id,'receive',{operationId:randomUUID(),expectedVersion:current.version,warehouseId:wh,parcelIds:[f.parcelIds[1]],physicalCheckId:check.physicalCheckId});
 expect(await db.$queryRaw`SELECT id,"parcelId","ownerMembershipId","fallbackMembershipId","followUpAt","originalDueAt","firstOverdueAt" FROM "WarehouseIncident" WHERE "orderId"=${f.id}::uuid ORDER BY "parcelId"`).toEqual(before);
 const after=await readReceiving(staff,f.id,wh);expect(after.partial).toBe(true);expect(after.incidents?.find(i=>i.parcelId===f.parcelIds[1])?.status).toBe('resolved');expect(after.incidents?.find(i=>i.parcelId===f.parcelIds[2])?.status).toBe('open');
 const stale={operationId:randomUUID(),expectedVersion:after.version,warehouseId:wh,parcelIds:[f.parcelIds[2]],physicalCheckId:check.physicalCheckId};await expect(receivingMutation(staff,f.id,'receive',stale)).rejects.toMatchObject({statusCode:409});
});
import { warehouseHoldSummary } from '../../src/modules/orders-core/receiving/hold-summary';
import { readWarehouseCustody } from '../../src/modules/orders-core/operations/warehouse-custody';
it('operational hold summary identifies exact blocked parcels without exposing case content or other contexts',async()=>{
  const a=await requireCustodyActor(staff,'shipment.view');
  const before=await db.warehouseOperation.count();
  const holds=await warehouseHoldSummary(db,a,[orderId],[wh]);
  expect(holds.some(h=>h.kind==='damage'&&h.orderId===orderId)).toBe(true);
  expect(holds.every(h=>h.warehouseId===wh)).toBe(true);
  for(const h of holds)expect(Object.keys(h).sort()).toEqual(['incidentId','kind','orderId','parcelCode','warehouseId']);
  expect(await warehouseHoldSummary(db,{...a,scopes:[]},[orderId],[wh])).toEqual([]);
  expect(await warehouseHoldSummary(db,{...a,companyId:randomUUID()},[orderId],[wh])).toEqual([]);
  expect(await warehouseHoldSummary(db,{...a,tenantId:randomUUID()},[orderId],[wh])).toEqual([]);
  const detail=await readWarehouseCustody(staff,orderId);
  expect(detail.incidentHolds.some(h=>h.kind==='damage')).toBe(true);
  expect(detail.actions).not.toContain('dispatch');expect(detail.actions).not.toContain('last-mile-offer');
  expect(await db.warehouseOperation.count()).toBe(before);
});

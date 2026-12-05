import { withFreshnessCapture } from '../../src/modules/freshness-core/capture';
import { registerFreshnessPilot } from '../realtime/freshness-pilot.cases';
import { isAbsolute, dirname } from "path";
import { mkdirSync } from "fs";
import {
  authorizeCompanyDelegator,
  createCompanyInvitation,
  acceptCompanyInvitation,
} from "../../src/modules/identity-access/application/company-delegation";
import { delegationFingerprint } from "../../src/modules/identity-access/application/operational-profiles";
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

import { SYSTEM_PERMISSIONS } from "../../src/modules/identity-access/permission-registry";
import { PrismaClient } from "@prisma/client";
import { PrismaPg } from "@prisma/adapter-pg";
import { Pool } from "pg";
import { randomUUID, generateKeyPairSync, createHash, sign } from "crypto";
import { mkdtempSync, writeFileSync, unlinkSync, rmdirSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { createTenantDemoFixture } from "../../src/modules/tenancy/demo-fixtures";
import { persistTenantDemoFixture } from "../tenancy/postgres-fixture.persistence";
import { syntheticDriverOwner } from "./driver-provisioning.fixture";
import {
  authorizeCompanyDriverDelegator,
  createCompanyDriverInvitation,
  acceptCompanyDriverInvitation,
} from "../../src/modules/identity-access/application/driver-delegation";
import {
  canonicalOnboardingPermit,
  ONBOARDING_OPERATOR,
} from "../../src/modules/identity-access/application/tenant-onboarding";
import {
  authorizeLinehaulDelegation,
  normalizeLinehaulDelegationIntent,
  mutateLinehaulAccess,
} from "../../src/modules/linehaul-core/provisioning";
import {
  saveTripDraft,
  publishTrip,
  mutateTripProgress,
  tripDetail,
} from "../../src/modules/linehaul-core/service";
import { mutateTripCargo } from "../../src/modules/linehaul-core/custody";
import {
  saveLinehaulVehicle,
  discoverLinehaul,
} from "../../src/modules/linehaul-core/discovery";
import {
  receivingMutation,
  readReceiving,
} from "../../src/modules/orders-core/receiving/service";
import { blockLegacyReceiving } from "../../src/modules/orders-core/receiving/guard";
import { requireAcceptedDriver } from "../../src/modules/identity-access/application/driver-eligibility";
const url = process.env.CARGOPILOT_WORKER_TEST_DATABASE_URL!,
  run = process.env.CARGOPILOT_WORKER_RUN_ID!;
if (
  !url ||
  !/^[a-f0-9]{12}$/.test(run) ||
  new URL(url).hostname !== "127.0.0.1" ||
  new URL(url).pathname !== "/cp_worker_" + run
)
  throw Error("Owned disposable database required");
const f = createTenantDemoFixture(),
  base = f.companyMemberships[0],
  wh = f.warehouses[0].id,
  hub = f.warehouses[1].id,
  orderId = f.orders[0].id;
const extra1 = randomUUID(),
  extra2 = randomUUID(),
  whs = [wh, hub, extra1, extra2,...(process.env.CARGOPILOT_HANDLING_GROUP_FIXTURE==='true'?Array.from({length:10},()=>randomUUID()):[])];
const uiAccounts: Array<{
  email: string;
  password: string;
  profile: string;
  tripId?: string;
}> = [];
let boundsTripId: string, boundsFirstOrder: string;
let measuredQueryCount=0;
let db: PrismaClient,
  staff: any,
  maker: any,
  checker: any,
  planner: any,
  curator: any,
  driver: any,
  parcel: string,
  tripId: string,
  vehicleId: string,
  first: string,
  last: string;
const actor = (m: any): any => ({
  id: m.userId,
  membershipId: m.id,
  companyMembershipId: m.id,
  tenantMembershipId: m.tenantMembershipId,
  tenantId: m.tenantId,
  companyId: m.companyId,
});
async function identity(name: string) {
  const user = await db.user.create({
    data: {
      name,
      email: name + "-" + randomUUID() + "@example.invalid",
      password: "not-a-login-password",
    },
  });
  const tm = await db.tenantMembership.create({
    data: { tenantId: base.tenantId, userId: user.id, status: "active" },
  });
  return actor(
    await db.companyMembership.create({
      data: {
        tenantId: base.tenantId,
        tenantMembershipId: tm.id,
        userId: user.id,
        companyId: base.companyId,
        status: "active",
      },
    }),
  );
}
async function role(a: any, keys: string[]) {
  const r = await db.role.create({
    data: {
      companyId: a.companyId,
      code: randomUUID(),
      name: "Disposable explicit test role",
    },
  });
  for (const key of keys) {
    const p = await db.permission.upsert({
      where: { key },
      create: { key, resource: "synthetic", action: key },
      update: {},
    });
    await db.rolePermission.create({
      data: { roleId: r.id, permissionId: p.id },
    });
  }
  await db.membershipRole.create({
    data: { membershipId: a.companyMembershipId, roleId: r.id },
  });
  for (const id of whs)
    await db.membershipScope.create({
      data: {
        membershipId: a.companyMembershipId,
        scopeType: "warehouse",
        scopeRefId: id,
      },
    });
}
async function supplement(target: any, profile: string, warehouseIds=whs) {
  const current = await db.companyMembership.findUniqueOrThrow({
    where: { id: target.companyMembershipId },
  });
  const v = {
    operationId: randomUUID(),
    action: "propose",
    targetMembershipId: target.companyMembershipId,
    proposalId: null,
    approvalId: null,
    profile,
    warehouseIds,
    expectedVersion: current.authorizationVersion,
    reason: "Disposable independently accepted trip supplement",
  };
  const p: any = await mutateLinehaulAccess(db, maker, v);
  const c: any = await mutateLinehaulAccess(db, checker, {
    ...v,
    operationId: randomUUID(),
    action: "approve",
    proposalId: p.operationId,
  });
  return mutateLinehaulAccess(db, target, {
    ...v,
    operationId: randomUUID(),
    action: "accept",
    proposalId: p.operationId,
    approvalId: c.operationId,
  });
}
async function progress(kind: any) {
  const d = await tripDetail(driver, tripId);
  return mutateTripProgress(driver, tripId, kind, {
    operationId: randomUUID(),
    expectedVersion: d.trip.version,
    stopId: d.currentStopId,
  });
}
async function cargo(a: any, kind: any, stopId: string, offerId?: string) {
  const d = await tripDetail(a, tripId),
    e = d.entries.find((e) => e.parcelId === parcel)!;
  return mutateTripCargo(a, tripId, stopId, orderId, kind, {
    operationId: randomUUID(),
    expectedVersion: e.sessionVersion,
    expectedTripVersion: d.trip.version,
    parcelIds: [parcel],
    ...(offerId ? { offerId } : {}),
  });
}
beforeAll(async () => {
  const pool = new Pool({ connectionString: url });
  const c = await pool.connect();
  try {
    await persistTenantDemoFixture(c, { ...f, invoices: [] });
  } finally {
    c.release();
    await pool.end();
  }
  db = new PrismaClient({
    adapter: new PrismaPg({ connectionString: url, max: 4 }),
    log:[{emit:"event",level:"query"}],
  });
  db = withFreshnessCapture(db);
  (db as any).$on("query",()=>{measuredQueryCount++;});
  await db.warehouse.createMany({
    data: [
      {
        id: extra1,
        tenantId: base.tenantId,
        name: "Disposable Hub C",
        location: "Synthetic C",
      },
      {
        id: extra2,
        tenantId: base.tenantId,
        name: "Disposable Final D",
        location: "Synthetic D",
      },
    ],
  });
  if(whs.length>4)await db.warehouse.createMany({data:whs.slice(4).map((id,i)=>({id,tenantId:base.tenantId,name:'Disposable Group '+i,location:'Synthetic bounded group fixture'}))});
  await db.permission.createMany({
    data: SYSTEM_PERMISSIONS,
    skipDuplicates: true,
  });
  staff = actor(base);
  maker = actor(f.companyMemberships[3]);
  checker = actor(f.companyMemberships[4]);
  planner = await identity("Planner");
  curator = await identity("Vehicle curator");
  await role(staff, [
    "shipment.view",
    "shipment.custody.receive",
    "shipment.custody.dispatch",
    "warehouse.incident.report",
    "membership.inviteDriver",
    "memberships.invite",
  ]);
  await role(maker, ["shipment.view", "warehouse.incident.followUp"]);
  await role(checker, [
    "shipment.view",
    "warehouse.incident.followUp",
    "warehouse.incident.review",
  ]);
  await db.membershipScope.create({
    data: {
      membershipId: staff.companyMembershipId,
      scopeType: "company",
      scopeRefId: base.companyId,
    },
  });
  const owner = syntheticDriverOwner();
  try {
    await authorizeCompanyDriverDelegator(
      db,
      owner.request(staff.companyMembershipId),
    );
    const i = await createCompanyDriverInvitation(db, staff, {
      operationId: randomUUID(),
      email: "linehaul-" + run + "@example.invalid",
      profileRevision: "linehaul-driver.v1",
      reason: "Disposable linehaul driver invitation",
    });
    const a = await acceptCompanyDriverInvitation(db, {
      token: i.token,
      operationId: randomUUID(),
      name: "Named linehaul driver",
      password: randomUUID() + "-fixture",
    });
    driver = actor(
      await db.companyMembership.findUniqueOrThrow({
        where: { id: a.companyMembershipId },
      }),
    );
  } finally {
    owner.cleanup();
  }
  // Synthetic installation owner signs in memory only; production/local owner keys are never used.
  const keys = generateKeyPairSync("ed25519"),
    fingerprint = createHash("sha256")
      .update(keys.publicKey.export({ type: "spki", format: "der" }))
      .digest("hex"),
    dir = mkdtempSync(join(tmpdir(), "cp-linehaul-owner-")),
    file = join(dir, "registry.json"),
    prior = process.env.CARGOPILOT_ONBOARDING_REGISTRY_PATH;
  try {
    writeFileSync(
      file,
      JSON.stringify({
        version: 1,
        enabled: true,
        revoked: false,
        operatorId: ONBOARDING_OPERATOR,
        profileRevision: "linehaul-delegation.v1",
        keyFingerprint: fingerprint,
        publicKeyPem: keys.publicKey.export({ type: "spki", format: "pem" }),
      }),
    );
    process.env.CARGOPILOT_ONBOARDING_REGISTRY_PATH = file;
    for (const [a, delegationRole] of [
      [maker, "maker"],
      [checker, "checker"],
    ] as const) {
      const intent = {
        operationId: randomUUID(),
        profileRevision: "linehaul-delegation.v1",
        tenantId: a.tenantId,
        companyId: a.companyId,
        membershipId: a.companyMembershipId,
        userId: a.id,
        tenantMembershipId: a.tenantMembershipId,
        expectedBaseAuthorizationVersion: 1,
        expectedCeilingId: null,
        delegationRole,
        enabled: true,
        profiles: [
          "linehaul-planner.v1",
          "linehaul-vehicle-curator.v1",
          "linehaul-driver.v1",
          "linehaul-warehouse.v1",
        ],
        warehouseIds: whs,
        reason: "Disposable reviewed installation authority",
      };
      const n = normalizeLinehaulDelegationIntent(intent),
        permit = {
          version: 1,
          operatorId: ONBOARDING_OPERATOR,
          keyFingerprint: fingerprint,
          operationId: intent.operationId,
          intentFingerprint: n.fingerprint,
          profileRevision: "linehaul-delegation.v1",
          issuedAt: new Date().toISOString(),
          expiresAt: new Date(Date.now() + 240000).toISOString(),
        };
      await authorizeLinehaulDelegation(db, {
        intent,
        permit,
        signature: sign(
          null,
          Buffer.from(canonicalOnboardingPermit(permit)),
          keys.privateKey,
        ).toString("base64"),
      });
    }
  } finally {
    unlinkSync(file);
    rmdirSync(dir);
    if (prior === undefined)
      delete process.env.CARGOPILOT_ONBOARDING_REGISTRY_PATH;
    else process.env.CARGOPILOT_ONBOARDING_REGISTRY_PATH = prior;
  }
  await supplement(planner, "linehaul-planner.v1");
  await supplement(curator, "linehaul-vehicle-curator.v1");
  await supplement(staff, "linehaul-warehouse.v1");
  await supplement(driver, "linehaul-driver.v1");
  await db.order.update({
    where: { id: orderId },
    data: {
      status: "at_warehouse",
      assignedOrgId: base.companyId,
      currentWarehouseId: wh,
      assignedDriverId: null,
    },
  });
  parcel = randomUUID();
  await db.parcel.create({
    data: {
      id: parcel,
      orderId,
      parcelCode: "LH-" + run + "-1/1",
      pieceNo: 1,
      pieceTotal: 1,
    },
  });
  const tracking = await db.tracking.create({
      data: {
        orderId,
        status: "at_warehouse",
        warehouseId: wh,
        actorId: staff.id,
      },
    }),
    eventId = randomUUID();
  await db.orderCustodyAction.create({
    data: {
      id: eventId,
      tenantId: base.tenantId,
      companyId: base.companyId,
      orderId,
      operationId: randomUUID(),
      sequence: 1,
      action: "intake",
      phase: "warehouse",
      actorUserId: staff.id,
      companyMembershipId: staff.companyMembershipId,
      tenantMembershipId: staff.tenantMembershipId,
      intentHash: "a".repeat(64),
      intent: { disposable: true },
      warehouseId: wh,
      trackingId: tracking.id,
      beforeState: {},
      result: {},
    },
  });
  await db.orderCustodyParcel.create({
    data: { actionId: eventId, parcelId: parcel, orderId },
  });
  vehicleId = randomUUID();
  await saveLinehaulVehicle(curator, {
    operationId: randomUUID(),
    vehicleId,
    expectedVersion: 0,
    registrationRef: "SYN-TEST",
    label: "Disposable reference only",
    active: true,
  });
  tripId = randomUUID();
  await saveTripDraft(
    planner,
    tripId,
    {
      operationId: randomUUID(),
      expectedVersion: 0,
      routeMode: "direct",
      warehouseIds: [wh, hub],
      driverMembershipId: driver.companyMembershipId,
      vehicleId,
      plannedDepartureAt: new Date(Date.now() + 3600000).toISOString(),
      departureTimezone: "Asia/Tashkent",
      entries: [
        { orderId, parcelId: parcel, loadSequence: 1, unloadSequence: 2 },
      ],
    },
    true,
  );
}, 90000);
afterAll(async () => {
  const target = process.env.CARGOPILOT_LINEHAUL_UI_EVIDENCE_PATH;
  if (target) {
    if (
      !isAbsolute(target) ||
      !target.startsWith(join(process.env.LOCALAPPDATA!, "CargoPilotReview"))
    )
      throw Error("Private local evidence directory required");
    mkdirSync(dirname(target), { recursive: true });
    writeFileSync(target, JSON.stringify({ run, accounts: uiAccounts }), {
      flag: "wx",
      mode: 0o600,
    });
  }
  await db?.$disconnect();
});
it("accepted supplements preserve the exact base driver role and scope eligibility", async () => {
  expect(
    await db.membershipScope.count({
      where: { membershipId: driver.companyMembershipId },
    }),
  ).toBe(0);
  expect(
    (
      await requireAcceptedDriver(
        db as any,
        { tenantId: base.tenantId, companyId: base.companyId },
        driver.companyMembershipId,
        "linehaul",
      )
    ).id,
  ).toBe(driver.companyMembershipId);
});
it("publishes exact internal legs without provider effects, freezes plan and denies foreign/context access", async () => {
  const d = await tripDetail(planner, tripId),
    v = { operationId: randomUUID(), expectedVersion: d.trip.version };
  const r = await publishTrip(planner, tripId, v);
  expect(await publishTrip(planner, tripId, v)).toEqual(r);
  expect(await db.integrationOutbox.count()).toBe(0);
  expect(
    (await db.orderLeg.findMany({ where: { orderId } }))[0].planningSource,
  ).toBe("internal_trip");
  await expect(
    tripDetail(actor(f.companyMemberships[2]), tripId),
  ).rejects.toMatchObject({ statusCode: 403 });
  await expect(
    tripDetail({ ...planner, companyId: f.organizations[1].id }, tripId),
  ).rejects.toMatchObject({ statusCode: 403 });
  await expect(
    blockLegacyReceiving(db as any, staff, orderId),
  ).rejects.toMatchObject({ statusCode: 409 });
  await expect(
    db.$executeRaw`UPDATE "LinehaulTrip" SET "vehicleId"=NULL,version=version+1 WHERE id=${tripId}::uuid`,
  ).rejects.toBeDefined();
  expect((await discoverLinehaul(driver, "trips", {})).items).toHaveLength(1);
});
it("arrival and offers do not transfer custody; pending cancellation and original retries preserve identities", async () => {
  await progress("accept");
  await progress("arrive");
  const d = await tripDetail(driver, tripId);
  first = d.stops[0].id;
  last = d.stops[1].id;
  const offered: any = await cargo(staff, "offer-load", first);
  expect(
    (await db.warehouseParcelState.findFirst({ where: { parcelId: parcel } }))
      ?.warehouseId,
  ).toBe(wh);
  const e = await tripDetail(staff, tripId),
    v = {
      operationId: randomUUID(),
      expectedVersion: e.entries[0].sessionVersion,
      expectedTripVersion: e.trip.version,
      parcelIds: [parcel],
      offerId: offered.offerId,
    };
  await mutateTripCargo(staff, tripId, first, orderId, "cancel", v);
  expect(
    await mutateTripCargo(staff, tripId, first, orderId, "cancel", v),
  ).toMatchObject({ operationId: v.operationId });
  const again: any = await cargo(staff, "offer-load", first);
  await cargo(driver, "accept-load", first, again.offerId);
  expect(
    (await db.warehouseParcelState.findFirst({ where: { parcelId: parcel } }))
      ?.holderMembershipId,
  ).toBe(driver.companyMembershipId);
  expect(
    (await db.orderLeg.findFirst({ where: { orderId } }))?.actualDepartureAt,
  ).toBeNull();
  await expect(
    cargo(staff, "cancel", first, again.offerId),
  ).rejects.toMatchObject({ statusCode: 409 });
  await progress("depart");
  expect(
    (await db.orderLeg.findFirst({ where: { orderId } }))?.actualDepartureAt,
  ).toBeTruthy();
  await progress("arrive");
});
it("exact warehouse acceptance leaves independent damage hold but permits truck completion", async () => {
  await cargo(driver, "offer-unload", last);
  let state = await readReceiving(staff, orderId, hub);
  const s = await db.warehouseReceiptSession.findFirstOrThrow({
      where: { orderId, completed: false },
    }),
    incident = randomUUID(),
    due = new Date(Date.now() + 3600000);
  // Disposable fixture: an independently reviewed damage hold acquired in transit.
  await db.warehouseIncident.create({
    data: {
      id: incident,
      sessionId: s.id,
      tenantId: base.tenantId,
      companyId: base.companyId,
      orderId,
      parcelId: parcel,
      warehouseId: hub,
      kind: "damage",
      description: "Disposable inspected transit damage",
      ownerMembershipId: maker.companyMembershipId,
      fallbackMembershipId: checker.companyMembershipId,
      reporterMembershipId: staff.companyMembershipId,
      followUpAt: due,
      originalDueAt: due,
      authorizedRevision: 1,
    },
  });
  const check: any = await receivingMutation(staff, orderId, "check", {
    operationId: randomUUID(),
    expectedVersion: state.version,
    warehouseId: hub,
    parcelIds: [parcel],
    method: "physical-recheck",
  });
  await expect(progress("complete")).rejects.toMatchObject({ statusCode: 409 });
  await receivingMutation(staff, orderId, "receive", {
    operationId: randomUUID(),
    expectedVersion: state.version,
    warehouseId: hub,
    parcelIds: [parcel],
    physicalCheckId: check.physicalCheckId,
  });
  expect(
    (await db.warehouseIncident.findUniqueOrThrow({ where: { id: incident } }))
      .dispatchHold,
  ).toBe(true);
  expect((await tripDetail(driver, tripId)).blockers).toHaveLength(0);
  await progress("complete");
  expect((await tripDetail(driver, tripId)).trip.status).toBe("completed");
  expect(
    (await db.warehouseIncident.findUniqueOrThrow({ where: { id: incident } }))
      .status,
  ).toBe("open");
  await expect(
    blockLegacyReceiving(db as any, staff, orderId),
  ).rejects.toMatchObject({ statusCode: 409 });
});

async function freshShipment(count = 1, warehouse = wh) {
  const id = randomUUID(),
    number = "LH-SYN-" + randomUUID();
  await db.order.create({
    data: {
      ...f.orders[0],
      id,
      orderNumber: number,
      assignedOrgId: base.companyId,
      currentWarehouseId: warehouse,
      status: "at_warehouse",
      pickupAddress: "Synthetic pickup",
      dropoffAddress: "Synthetic dropoff",
    },
  });
  const ids = Array.from({ length: count }, () => randomUUID());
  await db.parcel.createMany({
    data: ids.map((parcelId, i) => ({
      id: parcelId,
      orderId: id,
      parcelCode: number + "-" + (i + 1) + "/" + count,
      pieceNo: i + 1,
      pieceTotal: count,
    })),
  });
  const track = await db.tracking.create({
      data: {
        orderId: id,
        status: "at_warehouse",
        warehouseId: warehouse,
        actorId: staff.id,
      },
    }),
    event = randomUUID();
  await db.orderCustodyAction.create({
    data: {
      id: event,
      tenantId: base.tenantId,
      companyId: base.companyId,
      orderId: id,
      operationId: randomUUID(),
      sequence: 1,
      action: "intake",
      phase: "warehouse",
      actorUserId: staff.id,
      companyMembershipId: staff.companyMembershipId,
      tenantMembershipId: staff.tenantMembershipId,
      intentHash: "a".repeat(64),
      intent: { disposable: true },
      warehouseId: warehouse,
      trackingId: track.id,
      beforeState: {},
      result: {},
    },
  });
  await db.orderCustodyParcel.createMany({
    data: ids.map((parcelId) => ({ actionId: event, parcelId, orderId: id })),
  });
  return { orderId: id, ids };
}
async function newDraft(
  shipments: {
    orderId: string;
    ids: string[];
    unload: number;
    load?: number;
  }[],
  stops = [wh, hub],
) {
  const id = randomUUID();
  await saveTripDraft(
    planner,
    id,
    {
      operationId: randomUUID(),
      expectedVersion: 0,
      routeMode: stops.length === 2 ? "direct" : "multiple",
      warehouseIds: stops,
      driverMembershipId: driver.companyMembershipId,
      vehicleId,
      plannedDepartureAt: new Date(Date.now() + 3600000).toISOString(),
      departureTimezone: "Asia/Tashkent",
      entries: shipments.flatMap((s) =>
        s.ids.map((parcelId) => ({
          orderId: s.orderId,
          parcelId,
          loadSequence: s.load ?? 1,
          unloadSequence: s.unload,
        })),
      ),
    },
    true,
  );
  await publishTrip(planner, id, {
    operationId: randomUUID(),
    expectedVersion: 0,
  });
  return id;
}
async function change(id: string, kind: any) {
  const d = await tripDetail(driver, id);
  return mutateTripProgress(driver, id, kind, {
    operationId: randomUUID(),
    expectedVersion: d.trip.version,
    stopId: d.currentStopId,
  });
}
async function moveCargo(
  id: string,
  order: string,
  a: any,
  kind: any,
  offerId?: string,
) {
  const d = await tripDetail(a, id),
    entries = d.entries.filter((e) => e.orderId === order);
  return mutateTripCargo(a, id, d.currentStopId, order, kind, {
    operationId: randomUUID(),
    expectedVersion: entries[0].sessionVersion,
    expectedTripVersion: d.trip.version,
    parcelIds: entries.map((e) => e.parcelId),
    ...(offerId ? { offerId } : {}),
  });
}
async function receiveAt(order: string, warehouseId: string) {
  const s = await readReceiving(staff, order, warehouseId),
    ids = s
      .parcels!.filter((p) => p.targetWarehouseId === warehouseId)
      .map((p) => p.parcelId);
  const check: any = await receivingMutation(staff, order, "check", {
    operationId: randomUUID(),
    expectedVersion: s.version,
    warehouseId,
    parcelIds: ids,
    method: "physical-recheck",
  });
  return receivingMutation(staff, order, "receive", {
    operationId: randomUUID(),
    expectedVersion: s.version,
    warehouseId,
    parcelIds: ids,
    physicalCheckId: check.physicalCheckId,
  });
}
if (process.env.CP_FRESHNESS_PILOT === '1') registerFreshnessPilot(() => ({ db, staff, planner, driver, maker, tripId, parcel, orderId, wh, hub, base, freshShipment, newDraft, change, moveCargo, receiveAt, identity, role, supplement, vehicleId, foreign: actor(f.companyMemberships[2]) }));

it("middle-stop accepted damage stays at the warehouse while through cargo remains with the truck", async () => {
  const a = await freshShipment(),
    b = await freshShipment(),
    c = await freshShipment(1, hub),
    id = await newDraft(
      [
        { ...a, unload: 2 },
        { ...b, unload: 4 },
        { ...c, load: 2, unload: 4 },
      ],
      [wh, hub, extra1, extra2],
    );
  await change(id, "accept");
  await change(id, "arrive");
  for (const s of [a, b]) {
    const offer: any = await moveCargo(id, s.orderId, staff, "offer-load");
    await moveCargo(id, s.orderId, driver, "accept-load", offer.offerId);
  }
  await change(id, "depart");
  await change(id, "arrive");
  let d = await tripDetail(driver, id);
  expect(d.keepOnboardCount).toBe(1);
  const due = new Date(Date.now() + 3600000).toISOString(),
    ctx = { tripId: id, stopId: d.currentStopId, parcelId: a.ids[0] },
    entry = d.entries.find((e) => e.orderId === a.orderId)!;
  const reported: any = await receivingMutation(
    driver,
    a.orderId,
    "report",
    {
      operationId: randomUUID(),
      expectedVersion: entry.sessionVersion,
      warehouseId: hub,
      kind: "damage",
      parcelId: a.ids[0],
      description: "Transit carton damage observed at the exact current stop",
      ownerMembershipId: maker.companyMembershipId,
      fallbackMembershipId: checker.companyMembershipId,
      followUpAt: due,
      evidenceIds: [],
    },
    ctx,
  );
  if (process.env.CP_FRESHNESS_PILOT === '1') {
    expect((await tripDetail(driver, id)).entries.find(e => e.id === entry.id)?.dispatchHeld).toBe(true);
    expect(await db.$queryRaw`
      SELECT c.event FROM freshness.change c JOIN freshness.capture_receipt r USING(event)
      WHERE r.operation=${reported.operationId}::uuid AND c.trips @> ARRAY[${id}::uuid]`).toHaveLength(1);
  }
  await moveCargo(id, a.orderId, driver, "offer-unload");
  const review = await readReceiving(checker, a.orderId, hub),
    incident = review.incidents!.find((i) => i.id === reported.incidentId)!;
  const reviewOperation = randomUUID();
  await receivingMutation(checker, a.orderId, "decision", {
    operationId: reviewOperation,
    expectedVersion: review.version,
    warehouseId: hub,
    incidentId: incident.id,
    expectedRevision: incident.revision,
    decision: "receipt-with-reservation",
    note: "Independent inspection permits warehouse receipt; damage hold remains",
  });
  if (process.env.CP_FRESHNESS_PILOT === '1') {
    expect((await tripDetail(driver, id)).entries.find(e => e.id === entry.id)?.sessionVersion).toBe(review.version! + 1);
    expect(await db.$queryRaw`
      SELECT c.event FROM freshness.change c JOIN freshness.capture_receipt r USING(event)
      WHERE r.operation=${reviewOperation}::uuid AND c.trips @> ARRAY[${id}::uuid]`).toHaveLength(1);
  }
  await receiveAt(a.orderId, hub);
  const collection: any = await moveCargo(id, c.orderId, staff, "offer-load");
  await moveCargo(id, c.orderId, driver, "accept-load", collection.offerId);
  d = await tripDetail(driver, id);
  expect(d.blockers).toHaveLength(0);
  expect(
    d.entries.find((e) => e.orderId === b.orderId)?.holderMembershipId,
  ).toBe(driver.companyMembershipId);
  await change(id, "depart");
  await change(id, "arrive");
  await change(id, "depart");
  await change(id, "arrive");
  for (const item of [b, c]) {
    await moveCargo(id, item.orderId, driver, "offer-unload");
    await receiveAt(item.orderId, extra2);
  }
  await change(id, "complete");
  expect(
    (
      await db.warehouseIncident.findUniqueOrThrow({
        where: { id: incident.id },
      })
    ).dispatchHold,
  ).toBe(true);
});

it("hub truck change uses a contiguous leg; completed unloading remains confirmed after another driver collects", async () => {
  const shipment = await freshShipment(),
    a = await newDraft([{ ...shipment, unload: 2 }]);
  await change(a, "accept");
  await change(a, "arrive");
  const out: any = await moveCargo(a, shipment.orderId, staff, "offer-load");
  await moveCargo(a, shipment.orderId, driver, "accept-load", out.offerId);
  await change(a, "depart");
  const invitation = await createCompanyDriverInvitation(db, staff, {
      operationId: randomUUID(),
      email: "driver-b-" + randomUUID() + "@example.invalid",
      profileRevision: "linehaul-driver.v1",
      reason: "Disposable separate hub truck-change driver",
    }),
    accepted = await acceptCompanyDriverInvitation(db, {
      token: invitation.token,
      operationId: randomUUID(),
      name: "Driver B",
      password: randomUUID() + "-fixture",
    }),
    b = actor(
      await db.companyMembership.findUniqueOrThrow({
        where: { id: accepted.companyMembershipId },
      }),
    );
  await supplement(b, "linehaul-driver.v1");
  const vehicleB = randomUUID();
  await saveLinehaulVehicle(curator, {
    operationId: randomUUID(),
    vehicleId: vehicleB,
    expectedVersion: 0,
    registrationRef: "SYN-B",
    label: "Second synthetic truck reference",
    active: true,
  });
  const candidates = await discoverLinehaul(planner, "parcels", {
      warehouseId: hub,
    }),
    candidate = candidates.items.find(
      (p: any) => p.id === shipment.ids[0],
    ) as any;
  expect(candidate?.predecessorEdgeId).toBeTruthy();
  expect(candidate.eligible).toBe(true);
  const tripB = randomUUID();
  await saveTripDraft(
    planner,
    tripB,
    {
      operationId: randomUUID(),
      expectedVersion: 0,
      routeMode: "direct",
      warehouseIds: [hub, extra2],
      driverMembershipId: b.companyMembershipId,
      vehicleId: vehicleB,
      plannedDepartureAt: new Date(Date.now() + 3600000).toISOString(),
      departureTimezone: "Asia/Tashkent",
      entries: [
        {
          orderId: shipment.orderId,
          parcelId: shipment.ids[0],
          loadSequence: 1,
          unloadSequence: 2,
          predecessorEdgeId: candidate.predecessorEdgeId,
        },
      ],
    },
    true,
  );
  await publishTrip(planner, tripB, {
    operationId: randomUUID(),
    expectedVersion: 0,
  });
  let bd = await tripDetail(b, tripB);
  await mutateTripProgress(b, tripB, "accept", {
    operationId: randomUUID(),
    expectedVersion: bd.trip.version,
  });
  bd = await tripDetail(b, tripB);
  await mutateTripProgress(b, tripB, "arrive", {
    operationId: randomUUID(),
    expectedVersion: bd.trip.version,
    stopId: bd.currentStopId,
  });
  await expect(
    moveCargo(tripB, shipment.orderId, staff, "offer-load"),
  ).rejects.toMatchObject({ statusCode: 409 });
  await change(a, "arrive");
  await moveCargo(a, shipment.orderId, driver, "offer-unload");
  await receiveAt(shipment.orderId, hub);
  const collect: any = await moveCargo(
    tripB,
    shipment.orderId,
    staff,
    "offer-load",
  );
  await moveCargo(tripB, shipment.orderId, b, "accept-load", collect.offerId);
  expect((await tripDetail(driver, a)).blockers).toHaveLength(0);
  await change(a, "complete");
  for (const action of ["depart", "arrive"] as const) {
    bd = await tripDetail(b, tripB);
    await mutateTripProgress(b, tripB, action, {
      operationId: randomUUID(),
      expectedVersion: bd.trip.version,
      stopId: bd.currentStopId,
    });
  }
  await moveCargo(tripB, shipment.orderId, b, "offer-unload");
  await receiveAt(shipment.orderId, extra2);
  bd = await tripDetail(b, tripB);
  await mutateTripProgress(b, tripB, "complete", {
    operationId: randomUUID(),
    expectedVersion: bd.trip.version,
    stopId: bd.currentStopId,
  });
  expect(
    (
      await db.orderLegParcel.findMany({
        where: { orderId: shipment.orderId },
        orderBy: { ordinal: "asc" },
      })
    ).map((e) => e.ordinal),
  ).toEqual([1, 2]);
}, 90000);

it("fresh narrow linehaul memberships use supported invitations and personal acceptance without changing legacy profiles", async () => {
  const factory = await identity("Disposable invitation factory");
  await db.membershipScope.create({
    data: {
      membershipId: factory.companyMembershipId,
      scopeType: "company",
      scopeRefId: factory.companyId,
    },
  });
  const keys = generateKeyPairSync("ed25519"),
    fingerprint = createHash("sha256")
      .update(keys.publicKey.export({ type: "spki", format: "der" }))
      .digest("hex"),
    dir = mkdtempSync(join(tmpdir(), "cp-linehaul-invite-")),
    file = join(dir, "registry.json"),
    prior = process.env.CARGOPILOT_ONBOARDING_REGISTRY_PATH;
  try {
    writeFileSync(
      file,
      JSON.stringify({
        version: 1,
        enabled: true,
        revoked: false,
        operatorId: ONBOARDING_OPERATOR,
        profileRevision: "initial-operational-admin.v2",
        keyFingerprint: fingerprint,
        publicKeyPem: keys.publicKey.export({ type: "spki", format: "pem" }),
      }),
    );
    process.env.CARGOPILOT_ONBOARDING_REGISTRY_PATH = file;
    const intent = {
        operationId: randomUUID(),
        membershipId: factory.companyMembershipId,
        action: "operator-authorize",
        warehouseIds: [...whs].sort(),
        ceilingRevision: "operational-delegation.v1",
        profileRevision: "initial-operational-admin.v2",
        reason: "Disposable explicit narrow profile invitation test",
      },
      permit = {
        version: 1,
        operatorId: ONBOARDING_OPERATOR,
        keyFingerprint: fingerprint,
        operationId: intent.operationId,
        intentFingerprint: delegationFingerprint("operator-authority", intent),
        profileRevision: "initial-operational-admin.v2",
        issuedAt: new Date().toISOString(),
        expiresAt: new Date(Date.now() + 240000).toISOString(),
      };
    await authorizeCompanyDelegator(db, {
      intent,
      permit,
      signature: sign(
        null,
        Buffer.from(canonicalOnboardingPermit(permit)),
        keys.privateKey,
      ).toString("base64"),
    });
  } finally {
    unlinkSync(file);
    rmdirSync(dir);
    if (prior === undefined)
      delete process.env.CARGOPILOT_ONBOARDING_REGISTRY_PATH;
    else process.env.CARGOPILOT_ONBOARDING_REGISTRY_PATH = prior;
  }
  for (const profile of [
    "linehaul-member.v1",
    "linehaul-warehouse-member.v1",
  ]) {
    const email = "narrow-" + randomUUID() + "@example.invalid",
      password = randomUUID() + "-fixture",
      invitation = await createCompanyInvitation(db, factory, {
        operationId: randomUUID(),
        email,
        profileRevision: profile,
        warehouseIds: profile === "linehaul-member.v1" ? [] : whs,
        reason: "Disposable approved narrow profile acceptance",
      }),
      accepted = await acceptCompanyInvitation(db, {
        operationId: randomUUID(),
        token: invitation.token,
        name: "Disposable narrow member",
        password,
      }),
      m = await db.companyMembership.findUniqueOrThrow({
        where: { id: accepted.companyMembershipId },
        include: {
          scopes: true,
          roles: {
            include: {
              role: {
                include: { rolePermissions: { include: { permission: true } } },
              },
            },
          },
        },
      });
    const keys = m.roles.flatMap((r) =>
      r.role.rolePermissions.map((p) => p.permission.key),
    );
    expect(keys).not.toContain("shipment.update");
    expect(keys).not.toContain("shipment.custody.intake");
    expect(keys).not.toContain("shipment.custody.last-mile-offer");
    if (profile === "linehaul-member.v1")
      expect(keys).toEqual(["notifications.read"]);
    else
      expect(m.scopes.map((s) => s.scopeRefId).sort()).toEqual([...whs].sort());
    await supplement(
      actor(m),
      profile === "linehaul-member.v1"
        ? "linehaul-planner.v1"
        : "linehaul-warehouse.v1",
    );
    uiAccounts.push({ email, password, profile });
    if (profile === "linehaul-member.v1") {
      const shipment = await freshShipment(3),
        draftId = randomUUID();
      await saveTripDraft(
        actor(m),
        draftId,
        {
          operationId: randomUUID(),
          expectedVersion: 0,
          routeMode: "multiple",
          warehouseIds: [wh, hub, extra1, extra2],
          driverMembershipId: null,
          vehicleId: null,
          plannedDepartureAt: null,
          departureTimezone: "Asia/Tashkent",
          entries: shipment.ids.map((parcelId) => ({
            orderId: shipment.orderId,
            parcelId,
            loadSequence: 1,
            unloadSequence: 4,
          })),
        },
        true,
      );
      uiAccounts[uiAccounts.length - 1].tripId = draftId;
    }
  }
});
it("publish tests the configured engineering bounds at 20 stops, 25 orders and 250 exact parcels", async () => {
  const shipments = [];
  for (let i = 0; i < 25; i++)
    shipments.push({ ...(await freshShipment(10)), unload: 20 });
  const stops = Array.from({ length: 20 }, (_, i) => (i % 2 ? hub : wh)),
    id = await newDraft(shipments, stops),
    detail = await tripDetail(planner, id);
  boundsTripId = id;
  boundsFirstOrder = shipments[0].orderId;
  expect(detail.entries).toHaveLength(250);
  expect(detail.stops).toHaveLength(20);
  const old = process.env.CARGOPILOT_LINEHAUL_MAX_PARCELS;
  try {
    process.env.CARGOPILOT_LINEHAUL_MAX_PARCELS = "1";
    expect((await tripDetail(planner, id)).trip.limits.parcels).toBe(250);
    await change(id, "accept");
  } finally {
    if (old === undefined) delete process.env.CARGOPILOT_LINEHAUL_MAX_PARCELS;
    else process.env.CARGOPILOT_LINEHAUL_MAX_PARCELS = old;
  }
}, 90000);

it("cancellation racing acceptance has one winner; retries return the original receipt without duplicate events", async () => {
  await change(boundsTripId, "arrive");
  const d = await tripDetail(driver, boundsTripId),
    offered: any = await moveCargo(
      boundsTripId,
      boundsFirstOrder,
      staff,
      "offer-load",
    ),
    fresh = await tripDetail(driver, boundsTripId),
    entries = fresh.entries.filter((e) => e.orderId === boundsFirstOrder),
    body = {
      expectedVersion: entries[0].sessionVersion,
      expectedTripVersion: fresh.trip.version,
      parcelIds: entries.map((e) => e.parcelId),
      offerId: offered.offerId,
    };
  const cancel = { ...body, operationId: randomUUID() },
    accept = { ...body, operationId: randomUUID() };
  const before = await db.warehouseParcelEvent.count(),
    r = await Promise.allSettled([
      mutateTripCargo(
        staff,
        boundsTripId,
        d.currentStopId,
        boundsFirstOrder,
        "cancel",
        cancel,
      ),
      mutateTripCargo(
        driver,
        boundsTripId,
        d.currentStopId,
        boundsFirstOrder,
        "accept-load",
        accept,
      ),
    ]);
  expect(r.filter((x) => x.status === "fulfilled")).toHaveLength(1);
  expect(await db.warehouseParcelEvent.count()).toBe(before + 10);
  const index = r[0].status === "fulfilled" ? 0 : 1,
    result = await mutateTripCargo(
      index === 0 ? staff : driver,
      boundsTripId,
      d.currentStopId,
      boundsFirstOrder,
      index === 0 ? "cancel" : "accept-load",
      index === 0 ? cancel : accept,
    );
  expect(result).toEqual((r[index] as PromiseFulfilledResult<any>).value);
  expect(await db.warehouseParcelEvent.count()).toBe(before + 10);
});
it("wrong stop, missing context and revoked exact driver access cause no new writes, including original retries", async () => {
  const d = await tripDetail(driver, boundsTripId),
    before = await db.warehouseOperation.count(),
    entries = d.entries.filter((e) => e.orderId === boundsFirstOrder);
  await expect(
    mutateTripCargo(
      driver,
      boundsTripId,
      d.stops[1].id,
      boundsFirstOrder,
      "offer-unload",
      {
        operationId: randomUUID(),
        expectedVersion: entries[0].sessionVersion,
        expectedTripVersion: d.trip.version,
        parcelIds: entries.map((e) => e.parcelId),
      },
    ),
  ).rejects.toMatchObject({ statusCode: 409 });
  await expect(
    tripDetail({ ...driver, tenantId: null }, boundsTripId),
  ).rejects.toMatchObject({ statusCode: 403 });
  expect(await db.warehouseOperation.count()).toBe(before);
  const member = await db.companyMembership.findUniqueOrThrow({
    where: { id: driver.companyMembershipId },
  });
  await mutateLinehaulAccess(db, maker, {
    operationId: randomUUID(),
    action: "revoke",
    targetMembershipId: driver.companyMembershipId,
    proposalId: null,
    approvalId: null,
    profile: "linehaul-driver.v1",
    warehouseIds: whs,
    expectedVersion: member.authorizationVersion,
    reason: "Disposable explicit supplement revocation test",
  });
  await expect(tripDetail(driver, boundsTripId)).rejects.toMatchObject({
    statusCode: 403,
  });
  expect(await db.warehouseOperation.count()).toBe(before);
});

async function newHandlingResources(){
 const invitation=await createCompanyDriverInvitation(db,staff,{operationId:randomUUID(),email:'handling-'+randomUUID()+'@example.invalid',profileRevision:'linehaul-driver.v1',reason:'Independent disposable handling scenario'});
 const accepted=await acceptCompanyDriverInvitation(db,{token:invitation.token,operationId:randomUUID(),name:'Disposable handling driver',password:randomUUID()+'-fixture'});
 const driver=actor(await db.companyMembership.findUniqueOrThrow({where:{id:accepted.companyMembershipId}}));await supplement(driver,'linehaul-driver.v1');
 const vehicleId=randomUUID();await saveLinehaulVehicle(curator,{operationId:randomUUID(),vehicleId,expectedVersion:0,registrationRef:'SYN-HANDLING-'+randomUUID().slice(0,12),label:'Disposable handling vehicle reference',active:true});
 return{driver,vehicleId};
}
async function newHandlingInspector(){const inspector=await identity('Shared opening inspector');await role(inspector,['shipment.view','warehouse.incident.report']);return inspector;}
import {registerConnectionRouteCases} from "./warehouse-connection-route.cases";
registerConnectionRouteCases({queryCount:()=>measuredQueryCount,db:()=>db,staff:()=>staff,planner:()=>planner,driver:()=>driver,vehicleId:()=>vehicleId,warehouses:whs,base,freshShipment,identity,supplement,newHandlingResources,newHandlingInspector});



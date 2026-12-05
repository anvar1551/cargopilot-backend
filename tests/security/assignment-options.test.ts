jest.mock("../../src/config/prismaClient", () => ({
  __esModule: true,
  default: require("./fixtures").database,
}));
jest.mock("../../src/modules/orders-core/domain/dispatch-authority", () => ({
  ...jest.requireActual(
    "../../src/modules/orders-core/domain/dispatch-authority",
  ),
  requireDispatchAuthority: jest.fn(),
}));
jest.mock(
  "../../src/modules/identity-access/application/driver-eligibility",
  () => ({ requireAcceptedDriver: jest.fn() }),
);
jest.mock(
  "../../src/modules/analytics-core/infrastructure/analyticsOutbox",
  () => ({ enqueueCargoPilotDomainEventsTx: jest.fn() }),
);
import { database as db } from "./fixtures";
import { readAssignmentOptions } from "../../src/modules/orders-core/read/assignment-options";
import { requireDispatchAuthority } from "../../src/modules/orders-core/domain/dispatch-authority";
import { requireAcceptedDriver } from "../../src/modules/identity-access/application/driver-eligibility";
import { assignDriversBulk } from "../../src/modules/orders-core/operations/order-status";
const id = (n: number) =>
  `a0000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const actor = {
  id: id(1),
  tenantId: id(2),
  companyId: id(3),
  membershipId: id(4),
  companyMembershipId: id(4),
  tenantMembershipId: id(5),
  permissionCodes: ["shipment.assignCourier"],
};
const order = {
  id: id(6),
  status: "pending",
  assignedDriverId: null,
  currentWarehouseId: null,
  updatedAt: new Date("2026-10-15T10:00:00.000Z"),
};
const input = { orderIds: [order.id], type: "pickup" };
beforeEach(() => {
  jest.clearAllMocks();
  (requireDispatchAuthority as jest.Mock).mockResolvedValue({
    actor,
    scope: { ownerOrgId: actor.companyId },
  });
  (requireAcceptedDriver as jest.Mock).mockImplementation(
    async (_tx, _ctx, membershipId) => ({ id: membershipId, userId: id(8) }),
  );
  db.$transaction.mockImplementation(async (fn: any) => fn(db));
  db.$executeRawUnsafe.mockResolvedValue(0);
  db.$queryRaw.mockResolvedValue([{ id: order.id }]);
  db.order.findMany.mockResolvedValue([order]);
  db.orderCustodyAction.count.mockResolvedValue(0);
  db.companyDriverEligibility.findMany.mockResolvedValue([
    {
      membershipId: id(7),
      member: { user: { name: "Synthetic pickup driver" } },
    },
  ]);
  db.companyMembership.findUnique.mockResolvedValue({ id: id(7) });
});
it("dispatcher without drivers.manage uses assignment capability and exact order scope; minimal named projection", async () => {
  const r = await readAssignmentOptions(actor, input);
  expect(requireDispatchAuthority).toHaveBeenCalledWith(
    actor,
    "shipment.assignCourier",
  );
  expect(db.order.findMany.mock.calls[0][0].where).toEqual({
    AND: [
      { ownerOrgId: actor.companyId },
      { tenantId: actor.tenantId },
      { id: { in: [order.id] } },
      {
        OR: [
          { ownerOrgId: actor.companyId },
          { assignedOrgId: actor.companyId },
        ],
      },
    ],
  });
  expect(r.items).toEqual([
    { membershipId: id(7), userId: id(8), name: "Synthetic pickup driver" },
  ]);
  expect(r.expectedStates[0]).toEqual({
    orderId: order.id,
    status: "pending",
    updatedAt: order.updatedAt.toISOString(),
    assignedDriverId: null,
    currentWarehouseId: null,
  });
  expect((requireAcceptedDriver as jest.Mock).mock.calls[0][0]).toBe(db);
  expect((requireAcceptedDriver as jest.Mock).mock.calls[0].slice(1)).toEqual([
    { tenantId: actor.tenantId, companyId: actor.companyId },
    id(7),
    "local",
    "shipment.changeStatus",
  ]);
  expect(db.companyDriverEligibility.findMany.mock.calls[0][0]).toMatchObject({
    where: {
      tenantId: actor.tenantId,
      companyId: actor.companyId,
      enabled: true,
      driverType: "local",
    },
    take: 21,
  });
});
it("unauthorized caller fails before candidate enumeration", async () => {
  (requireDispatchAuthority as jest.Mock).mockRejectedValue(
    Object.assign(Error("denied"), { statusCode: 403 }),
  );
  await expect(readAssignmentOptions(actor, input)).rejects.toMatchObject({
    statusCode: 403,
  });
  expect(db.companyDriverEligibility.findMany).not.toHaveBeenCalled();
});
it("foreign or partially scoped batch cannot enumerate drivers", async () => {
  db.order.findMany.mockResolvedValue([]);
  await expect(readAssignmentOptions(actor, input)).rejects.toMatchObject({
    statusCode: 403,
  });
  expect(db.companyDriverEligibility.findMany).not.toHaveBeenCalled();
});
it("wrong selected company never reuses the other company's order or driver scope", async () => {
  const foreign = { ...actor, companyId: id(90), tenantId: id(91) };
  (requireDispatchAuthority as jest.Mock).mockResolvedValue({
    actor: foreign,
    scope: { ownerOrgId: foreign.companyId },
  });
  db.order.findMany.mockResolvedValue([]);
  await expect(readAssignmentOptions(foreign, input)).rejects.toMatchObject({
    statusCode: 403,
  });
  expect(db.order.findMany.mock.calls[0][0].where.AND).toContainEqual({
    tenantId: foreign.tenantId,
  });
  expect(db.order.findMany.mock.calls[0][0].where.AND).toContainEqual({
    OR: [
      { ownerOrgId: foreign.companyId },
      { assignedOrgId: foreign.companyId },
    ],
  });
  expect(db.companyDriverEligibility.findMany).not.toHaveBeenCalled();
});
it("unaccepted, revoked or wrong-type memberships are excluded without masking infrastructure errors", async () => {
  (requireAcceptedDriver as jest.Mock).mockRejectedValue(
    Object.assign(Error("ineligible"), { statusCode: 403 }),
  );
  expect((await readAssignmentOptions(actor, input)).items).toEqual([]);
  (requireAcceptedDriver as jest.Mock).mockRejectedValue(
    Error("database unavailable"),
  );
  await expect(readAssignmentOptions(actor, input)).rejects.toThrow(
    "database unavailable",
  );
});
it.each(["delivered", "picked_up"])(
  "invalid stage %s is unavailable, not an empty directory",
  async (status) => {
    db.order.findMany.mockResolvedValue([{ ...order, status }]);
    await expect(readAssignmentOptions(actor, input)).rejects.toMatchObject({
      statusCode: 409,
    });
    expect(db.companyDriverEligibility.findMany).not.toHaveBeenCalled();
  },
);
it("custody-bound work stays in warehouse flow", async () => {
  db.orderCustodyAction.count.mockResolvedValue(1);
  await expect(readAssignmentOptions(actor, input)).rejects.toMatchObject({
    statusCode: 409,
  });
});
it("pagination is bounded and rejects changed order/context/task cursors", async () => {
  db.companyDriverEligibility.findMany.mockResolvedValue(
    Array.from({ length: 21 }, (_, i) => ({
      membershipId: id(20 + i),
      member: { user: { name: "Synthetic driver" } },
    })),
  );
  const r = await readAssignmentOptions(actor, input);
  expect(r.items).toHaveLength(20);
  expect(r.nextCursor).toBeTruthy();
  db.order.findMany.mockResolvedValue([
    { ...order, updatedAt: new Date(order.updatedAt.getTime() + 1) },
  ]);
  await expect(
    readAssignmentOptions(actor, { ...input, cursor: r.nextCursor }),
  ).rejects.toMatchObject({ statusCode: 409 });
});
it("eligibility revoked after lookup is freshly rejected by the real assignment writer with no effects", async () => {
  const r = await readAssignmentOptions(actor, input);
  (requireAcceptedDriver as jest.Mock).mockRejectedValue(
    Object.assign(Error("revoked"), { statusCode: 403 }),
  );
  await expect(
    assignDriversBulk({
      actor,
      orderIds: input.orderIds,
      expectedStates: r.expectedStates,
      driverId: r.items[0].userId,
      type: "pickup",
    }),
  ).rejects.toMatchObject({ statusCode: 403 });
  expect(db.order.updateMany).not.toHaveBeenCalled();
  expect(db.tracking.create).not.toHaveBeenCalled();
});

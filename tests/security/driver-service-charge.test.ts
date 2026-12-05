jest.mock("../../src/modules/pricing-core/repo/service-cash-basis", () => ({
  serviceInstruction: jest.fn(),
  currentServiceObligation: jest.fn(),
}));
import { driverServiceCharge } from "../../src/modules/orders-core/read/driver-service-charge";
import {
  serviceInstruction,
  currentServiceObligation,
} from "../../src/modules/pricing-core/repo/service-cash-basis";
const context = { tenantId: "tenant", companyId: "company" },
  instruction = { id: "instruction", ...context, collectionParty: "SENDER" },
  basis = {
    ...context,
    instructionId: "instruction",
    priceApprovalId: "approval",
    collectionId: "collection",
    legalEntityId: "entity",
    payerCustomerEntityId: "payer",
    amount: "100.0000",
    currency: "UZS",
  };
const db: any = {
  customerEntity: { findFirst: jest.fn() },
  $queryRaw: jest.fn(),
};
beforeEach(() => {
  jest.clearAllMocks();
  (serviceInstruction as jest.Mock).mockResolvedValue(instruction);
  (currentServiceObligation as jest.Mock).mockResolvedValue(basis);
  db.customerEntity.findFirst.mockResolvedValue({
    name: "Synthetic payer",
    companyName: null,
  });
  db.$queryRaw.mockResolvedValue([]);
});
it("missing explicit instruction is not configured, never inferred from legacy flags", async () => {
  (serviceInstruction as jest.Mock).mockResolvedValue(null);
  expect(await driverServiceCharge(db, "order", context)).toEqual({
    state: "not-configured",
    amount: null,
    currency: null,
    collectionParty: null,
    payerName: null,
  });
  expect(currentServiceObligation).not.toHaveBeenCalled();
});
it("instruction without accepted obligation remains not configured", async () => {
  (currentServiceObligation as jest.Mock).mockResolvedValue(null);
  expect((await driverServiceCharge(db, "order", context)).state).toBe(
    "not-configured",
  );
});
it("zero exact obligation is no collection required", async () => {
  (currentServiceObligation as jest.Mock).mockResolvedValue({
    ...basis,
    amount: "0.0000",
    collectionId: null,
  });
  expect(await driverServiceCharge(db, "order", context)).toMatchObject({
    state: "no-collection-required",
    amount: "0",
    currency: "UZS",
  });
});
it("positive obligation exposes exact payer and amount without declaring invoice paid", async () => {
  const r = await driverServiceCharge(db, "order", context);
  expect(r).toEqual({
    state: "collection-due",
    amount: "100",
    currency: "UZS",
    collectionParty: "SENDER",
    payerName: "Synthetic payer",
  });
  expect(Object.keys(r)).not.toContain("invoicePaid");
  expect(db.customerEntity.findFirst).toHaveBeenCalledWith({
    where: { id: "payer", tenantId: "tenant" },
    select: { name: true, companyName: true },
  });
});
it("receipt-bound exact collection confirms; wrong amount/currency cannot", async () => {
  db.$queryRaw.mockResolvedValue([
    { amount: "100", currency: "UZS", status: "held" },
  ]);
  expect((await driverServiceCharge(db, "order", context)).state).toBe(
    "collected",
  );
  for (const row of [
    { amount: "99", currency: "UZS" },
    { amount: "100", currency: "USD" },
  ]) {
    db.$queryRaw.mockResolvedValue([row]);
    expect((await driverServiceCharge(db, "order", context)).state).toBe(
      "collection-due",
    );
  }
});
it("foreign instruction or obligation does not expose payer or money", async () => {
  (serviceInstruction as jest.Mock).mockResolvedValue({
    ...instruction,
    tenantId: "foreign",
  });
  expect((await driverServiceCharge(db, "order", context)).amount).toBeNull();
  expect(db.customerEntity.findFirst).not.toHaveBeenCalled();
});

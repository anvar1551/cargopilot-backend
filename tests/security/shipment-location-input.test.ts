import { randomUUID } from "crypto";
import { mapCreateOrderDtoToRepoPayload, createOrderPayloadSchema } from "../../src/modules/orders-core/domain/orderCreate.mapper";
import { buildCreationRequest, assertCreationPayload } from "../../src/modules/orders-core/domain/creation-request";
import { coordinatePairSchema, creationHistoryNote } from "../../src/modules/orders-core/domain/location-input";
const input = (): any => ({ sender: {}, receiver: {}, addresses: { pickupAddress: "Synthetic pickup", dropoffAddress: "Synthetic delivery" }, shipment: { serviceType: "DOOR_TO_DOOR", pieceTotal: 3, weightKg: 1, codEnabled: false, currency: "UZS" } });
const actor: any = { id: randomUUID(), tenantId: randomUUID(), companyId: randomUUID(), tenantMembershipId: randomUUID(), companyMembershipId: randomUUID() }; actor.membershipId = actor.companyMembershipId;
it("keeps independent zero-valued pickup and delivery pairs", async () => {
  const v = input(); v.addresses.senderAddress = { latitude: 0, longitude: 0 }; v.addresses.receiverAddress = { latitude: 12, longitude: -10 };
  expect(await mapCreateOrderDtoToRepoPayload(v)).toMatchObject({ pickupLat: 0, pickupLng: 0, dropoffLat: 12, dropoffLng: -10 });
  expect(await mapCreateOrderDtoToRepoPayload(input())).toMatchObject({ pickupLat: null, pickupLng: null, dropoffLat: null, dropoffLng: null });
});
it.each([{ latitude: 10 }, { longitude: 10 }, { latitude: 91, longitude: 0 }, { latitude: 0, longitude: -181 }, { latitude: Infinity, longitude: 0 }, { latitude: NaN, longitude: 0 }])("rejects incomplete or invalid coordinates without writes", async point => {
  expect(coordinatePairSchema.safeParse(point).success).toBe(false);
  const v = input(); v.addresses.senderAddress = point; await expect(mapCreateOrderDtoToRepoPayload(v)).rejects.toThrow();
});
it.each([0, -1, 1.5, 101])("rejects invalid count %s", count => {
  const v = input(); v.shipment.pieceTotal = count; expect(createOrderPayloadSchema.safeParse(v).success).toBe(false);
});
it("requires explicit rows to agree with count and schedules to follow pickup", () => {
  const v = input(); v.shipment.parcels = [{}, {}]; expect(createOrderPayloadSchema.safeParse(v).success).toBe(false);
  v.shipment.parcels.push({}); expect(createOrderPayloadSchema.safeParse(v).success).toBe(true);
  v.schedule = { plannedPickupAt: "2026-10-27T12:00:00Z", plannedDeliveryAt: "2026-10-27T11:00:00Z" }; expect(createOrderPayloadSchema.safeParse(v).success).toBe(false);
});
it("retains v1 identity and binds operational notes only for explicitly versioned new requests", async () => {
  const op = randomUUID(), v = input(); const old = await mapCreateOrderDtoToRepoPayload(v), oldWithNote = await mapCreateOrderDtoToRepoPayload({ ...v, note: "Previously ignored note" });
  expect(buildCreationRequest(actor, op, "order", [oldWithNote])).toEqual(buildCreationRequest(actor, op, "order", [old]));
  const modern = await mapCreateOrderDtoToRepoPayload({ ...v, creationVersion: 2, note: "Synthetic instruction" });
  const request = buildCreationRequest(actor, op, "order", [modern]); expect(request.normalizationVersion).toBe(2);
  expect(() => assertCreationPayload(actor, request, 0, { ...modern, note: "Changed instruction" })).toThrow("conflicts");
  expect(creationHistoryNote({ ...modern, senderAddressSnapshot: { landmark: "Synthetic gate", apartment: "B" } })).toContain("Operational note:\nSynthetic instruction");
  expect(creationHistoryNote({ senderAddressSnapshot: { landmark: "Synthetic gate" } })).toContain("Landmark: Synthetic gate");
});

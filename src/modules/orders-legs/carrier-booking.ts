import { requireAuthorizedOrder } from "../orders-core/domain/order-access";
import { blockLegacyReceiving } from '../orders-core/receiving/guard';
import { requireActiveOrderOwnership } from "../orders-core/domain/worker-ownership";
import { TransportMode } from "@prisma/client";
import { randomUUID } from "crypto";
import prisma from "../../config/prismaClient";
import { orderError } from "../orders-core/shared";
import { enqueueCargoPilotDomainEventsTx } from "../analytics-core/infrastructure/analyticsOutbox";
import { resolveActorTenantScope, type Actor } from "./shared";

const db = prisma as any;

type BookCarrierForOrderLegInput = {
  orderId: string;
  legId: string;
  providerId: string;
  actor: Actor & { companyId?: string | null };
};

type CarrierLegCommandInput = {
  orderId: string;
  legId: string;
  actor: Actor & { companyId?: string | null };
};

type CancelCarrierForOrderLegInput = CarrierLegCommandInput & {
  reason?: string | null;
};

function firstString(...values: unknown[]) {
  for (const value of values) {
    if (typeof value === "string" && value.trim()) return value.trim();
    if (typeof value === "number" || typeof value === "bigint") return String(value);
  }
  return null;
}

function toMinor(value: unknown) {
  const numberValue =
    typeof value === "number"
      ? value
      : typeof value === "string" && value.trim()
        ? Number(value)
        : NaN;
  if (!Number.isFinite(numberValue) || numberValue <= 0) return undefined;
  return BigInt(Math.round(numberValue * 100)).toString();
}

function normalizeTransportMode(value: unknown) {
  const normalized = String(value || "").trim().toLowerCase();
  if (["road", "air", "rail", "sea", "multimodal"].includes(normalized)) return normalized;
  return "road";
}

function addressNode(args: {
  name?: string | null;
  phone?: string | null;
  address?: string | null;
  lat?: number | null;
  lng?: number | null;
}) {
  const name = firstString(args.name);
  const phone = firstString(args.phone);
  const address = firstString(args.address);
  if (!name || !phone || !address) return null;
  return {
    name,
    phone,
    address,
    ...(typeof args.lat === "number" ? { lat: args.lat } : {}),
    ...(typeof args.lng === "number" ? { lng: args.lng } : {}),
  };
}

function buildParcels(order: any) {
  const parcelRows = Array.isArray(order.parcels) ? order.parcels : [];
  const fromParcels = parcelRows
    .map((parcel: any) => {
      const weightKg = Number(parcel.weightKg);
      if (!Number.isFinite(weightKg) || weightKg <= 0) return null;
      return {
        weightKg,
        quantity: 1,
        description: firstString(parcel.parcelCode) ?? undefined,
      };
    })
    .filter(Boolean);

  if (fromParcels.length > 0) return fromParcels;

  const fallbackWeight = Number(order.weightKg);
  if (Number.isFinite(fallbackWeight) && fallbackWeight > 0) {
    return [{ weightKg: fallbackWeight, quantity: 1, description: order.orderNumber }];
  }

  return [];
}

async function isOrgInsideCompany(tx: any, orgId: string | null | undefined, companyId: string) {
  if (!orgId) return true;
  if (orgId === companyId) return true;

  let currentId: string | null = orgId;
  for (let depth = 0; currentId && depth < 16; depth += 1) {
    const org: { id: string; parentOrgId: string | null } | null = await tx.organization.findUnique({
      where: { id: currentId },
      select: { id: true, parentOrgId: true },
    });
    if (!org) return false;
    if (org.parentOrgId === companyId) return true;
    currentId = org.parentOrgId;
  }

  return false;
}

function buildCarrierCreateShipmentInput(order: any, leg: any) {
  const sender = addressNode({
    name: order.senderName ?? order.customer?.name,
    phone: firstString(order.senderPhone, order.senderPhone2, order.senderPhone3),
    address: firstString(order.senderAddress, order.pickupAddress),
    lat: order.pickupLat,
    lng: order.pickupLng,
  });
  const receiver = addressNode({
    name: order.receiverName,
    phone: firstString(order.receiverPhone, order.receiverPhone2, order.receiverPhone3),
    address: firstString(order.receiverAddress, order.dropoffAddress),
    lat: order.dropoffLat,
    lng: order.dropoffLng,
  });
  const parcels = buildParcels(order);

  if (!sender) throw orderError("Order is missing sender contact/address for carrier booking", 400);
  if (!receiver) throw orderError("Order is missing receiver contact/address for carrier booking", 400);
  if (parcels.length === 0) throw orderError("Order is missing parcel weight for carrier booking", 400);

  return {
    externalOrderId: order.orderNumber,
    sender,
    receiver,
    parcels,
    declaredValueMinor: toMinor(order.itemValue),
    currency: firstString(order.currency) ?? "UZS",
    transportMode: normalizeTransportMode(leg.mode ?? TransportMode.road),
    serviceCode: firstString(order.serviceType),
    metadata: {
      orderId: order.id,
      orderLegId: leg.id,
      orderNumber: order.orderNumber,
      legSequence: leg.sequence,
      fromCountry: leg.fromCountry ?? null,
      toCountry: leg.toCountry ?? null,
    },
  };
}

export async function bookCarrierForOrderLeg(input: BookCarrierForOrderLegInput) {
  await requireAuthorizedOrder(input.actor, input.orderId, "shipment.bookCarrier");
  const companyId = firstString(input.actor.companyId);
  if (!companyId) throw orderError("Active company membership is required", 403);

  return db.$transaction(async (tx: any) => {
    const locked=await tx.$queryRaw`SELECT id FROM "Order" WHERE id=${input.orderId}::uuid AND "tenantId"=${input.actor.tenantId}::uuid AND "ownerOrgId"=${companyId}::uuid FOR UPDATE`;
    if(locked.length!==1) throw orderError("Selected owning company required for carrier booking",403);
    await blockLegacyReceiving(tx,input.actor,input.orderId);
    await requireAuthorizedOrder(input.actor,input.orderId,"shipment.bookCarrier");
    if(await tx.orderCustodyAction.count({where:{orderId:input.orderId,legId:input.legId}})) throw orderError("Custody transport cannot be booked through provider mutation",409);
    const provider = await tx.integrationProvider.findFirst({
      where: {
        id: input.providerId,
        companyId,
        domain: "carrier",
        status: "active",
      },
      select: {
        id: true,
        companyId: true,
        providerCode: true,
        environment: true,
        timeoutMs: true,
      },
    });
    if (!provider) {
      throw orderError("Active carrier provider not found for this company", 403);
    }

    await tx.$queryRaw`SELECT "id" FROM "OrderLeg" WHERE "id" = ${input.legId}::uuid AND "orderId" = ${input.orderId}::uuid FOR UPDATE`;
    const leg = await tx.orderLeg.findFirst({
      where: { id: input.legId, orderId: input.orderId },
      include: {
        order: {
          include: {
            parcels: true,
            customer: { select: { id: true, name: true, email: true } },
          },
        },
      },
    });
    if (leg?.planningSource === "internal_trip") throw orderError("Internal trip legs cannot use carrier booking",409);
    if (!leg) throw orderError("Order leg not found for this order", 404);

    const order = leg.order;
    await requireActiveOrderOwnership(tx, order.id, input.actor.tenantId!, provider.companyId);
    const [ownerAllowed, assignedAllowed] = await Promise.all([
      isOrgInsideCompany(tx, order.ownerOrgId, provider.companyId),
      isOrgInsideCompany(tx, order.assignedOrgId, provider.companyId),
    ]);
    if (!ownerAllowed || !assignedAllowed) {
      throw orderError("Carrier provider is outside this order company scope", 403);
    }

    const shipmentInput = buildCarrierCreateShipmentInput(order, leg);
    const now = new Date();
    const idempotencyKey = `carrier:create-shipment:${leg.id}:${provider.id}`;
    const existing = await tx.integrationOutbox.findUnique({ where: {
      companyId_providerCode_idempotencyKey: { companyId: provider.companyId, providerCode: provider.providerCode, idempotencyKey },
    } });
    if (existing) {
      if (!existing.acceptedAt || existing.ownershipTenantId !== input.actor.tenantId ||
          existing.ownershipOrderId !== order.id || existing.providerId !== provider.id ||
          existing.operation !== "create_shipment" || existing.aggregateId !== leg.id) {
        throw orderError("Carrier idempotency record conflicts or is unaccepted", 409);
      }
      return { leg, outbox: { id: existing.id, status: existing.status, idempotencyKey,
        providerId: existing.providerId, providerCode: existing.providerCode } };
    }
    const envelope = {
      eventId: idempotencyKey,
      eventType: "shipment.assigned",
      occurredAt: now.toISOString(),
      companyId: provider.companyId,
      aggregateType: "shipment",
      aggregateId: leg.id,
      schemaVersion: 1,
      source: "orders-core",
      payload: {
        action: "create_shipment",
        input: shipmentInput,
      },
    };

    const updatedLeg = await tx.orderLeg.update({
      where: { id: leg.id },
      data: {
        carrierProviderId: provider.id,
        carrierCode: provider.providerCode,
        carrierBookingStatus: "requested",
        carrierBookingError: null,
      },
    });

    const outbox = await tx.integrationOutbox.upsert({
      where: {
        companyId_providerCode_idempotencyKey: {
          companyId: provider.companyId,
          providerCode: provider.providerCode,
          idempotencyKey,
        },
      },
      create: {
        ownershipTenantId: input.actor.tenantId,
        ownershipOrderId: order.id,
        acceptedAt: now,
        companyId: provider.companyId,
        providerId: provider.id,
        domain: "carrier",
        providerCode: provider.providerCode,
        environment: provider.environment,
        eventType: "shipment.assigned",
        aggregateType: "shipment",
        aggregateId: leg.id,
        operation: "create_shipment",
        status: "pending",
        maxAttempts: 10,
        attemptCount: 0,
        nextAttemptAt: now,
        lastError: null,
        idempotencyKey,
        payload: envelope,
      },
      update: {},
    });

    await enqueueCargoPilotDomainEventsTx(tx, [
      {
        type: "order_status_changed",
        tenantScope: resolveActorTenantScope(input.actor),
        entityId: order.id,
        payload: {
          source: "carrier_booking_requested",
          orderId: order.id,
          legId: leg.id,
          providerId: provider.id,
          providerCode: provider.providerCode,
          actorId: input.actor.id,
          actorRole: null,
        },
      },
    ]);

    return {
      leg: updatedLeg,
      outbox: {
        id: outbox.id,
        status: outbox.status,
        idempotencyKey: outbox.idempotencyKey,
        providerId: outbox.providerId,
        providerCode: outbox.providerCode,
      },
    };
  });
}

async function loadBookedCarrierLegOrThrow(tx: any, input: CarrierLegCommandInput) {
  const companyId = firstString(input.actor.companyId);
  if (!companyId) throw orderError("Active company membership is required", 403);

  await tx.$queryRaw`SELECT "id" FROM "OrderLeg" WHERE "id" = ${input.legId}::uuid AND "orderId" = ${input.orderId}::uuid FOR UPDATE`;
  const leg = await tx.orderLeg.findFirst({
    where: { id: input.legId, orderId: input.orderId },
    include: {
      order: { select: { id: true, ownerOrgId: true, assignedOrgId: true } },
      carrierProvider: {
        select: {
          id: true,
          companyId: true,
          providerCode: true,
          environment: true,
          status: true,
          domain: true,
        },
      },
    },
  });
  if (!leg) throw orderError("Order leg not found for this order", 404);
  if (!leg.carrierProvider) {
    throw orderError("Order leg has no carrier provider", 400);
  }
  if (leg.carrierProvider.companyId !== companyId) {
    throw orderError("Carrier provider is outside this active company scope", 403);
  }
  if (leg.carrierProvider.domain !== "carrier" || leg.carrierProvider.status !== "active") {
    throw orderError("Carrier provider is not active", 400);
  }

  const [ownerAllowed, assignedAllowed] = await Promise.all([
    isOrgInsideCompany(tx, leg.order.ownerOrgId, leg.carrierProvider.companyId),
    isOrgInsideCompany(tx, leg.order.assignedOrgId, leg.carrierProvider.companyId),
  ]);
  if (!ownerAllowed || !assignedAllowed) {
    throw orderError("Carrier provider is outside this order company scope", 403);
  }

  return leg;
}

function buildCarrierCommandEnvelope(args: {
  action: "track" | "cancel_shipment";
  idempotencyKey: string;
  companyId: string;
  leg: any;
  input: Record<string, unknown>;
}) {
  const now = new Date();
  return {
    eventId: args.idempotencyKey,
    eventType: "carrier.command.requested",
    occurredAt: now.toISOString(),
    companyId: args.companyId,
    aggregateType: "shipment",
    aggregateId: args.leg.id,
    schemaVersion: 1,
    source: "orders-core",
    payload: {
      action: args.action,
      input: {
        ...args.input,
        metadata: {
          orderId: args.leg.orderId,
          orderLegId: args.leg.id,
          legSequence: args.leg.sequence,
        },
      },
    },
  };
}

async function enqueueCarrierLegCommand(input: {
  tx: any;
  actor: Actor & { companyId?: string | null };
  leg: any;
  operation: "track" | "cancel_shipment";
  commandInput: Record<string, unknown>;
  idempotencyKey: string;
  requeueExisting?: boolean;
}) {
  const provider = input.leg.carrierProvider;
  await requireActiveOrderOwnership(input.tx, input.leg.orderId, input.actor.tenantId!, provider.companyId);
  const now = new Date();
  const envelope = buildCarrierCommandEnvelope({
    action: input.operation,
    idempotencyKey: input.idempotencyKey,
    companyId: provider.companyId,
    leg: input.leg,
    input: input.commandInput,
  });
  const uniqueWhere = {
    companyId_providerCode_idempotencyKey: {
      companyId: provider.companyId,
      providerCode: provider.providerCode,
      idempotencyKey: input.idempotencyKey,
    },
  };

  if (input.requeueExisting === false) {
    const existing = await input.tx.integrationOutbox.findUnique({
      where: uniqueWhere,
      select: {
        id: true,
        status: true,
        idempotencyKey: true,
        acceptedAt: true,
        ownershipTenantId: true,
        ownershipOrderId: true,
        operation: true,
        aggregateId: true,
        providerId: true,
        providerCode: true,
      },
    });
    if (existing) {
      if (!existing.acceptedAt || existing.ownershipTenantId !== input.actor.tenantId ||
          existing.ownershipOrderId !== input.leg.orderId || existing.providerId !== provider.id ||
          existing.operation !== input.operation || existing.aggregateId !== input.leg.id) {
        throw orderError("Carrier idempotency record conflicts or is unaccepted", 409);
      }
      return existing;
    }
  }

  const outbox = await input.tx.integrationOutbox.upsert({
    where: uniqueWhere,
    create: {
      ownershipTenantId: input.actor.tenantId,
      ownershipOrderId: input.leg.orderId,
      acceptedAt: now,
      companyId: provider.companyId,
      providerId: provider.id,
      domain: "carrier",
      providerCode: provider.providerCode,
      environment: provider.environment,
      eventType: "carrier.command.requested",
      aggregateType: "shipment",
      aggregateId: input.leg.id,
      operation: input.operation,
      status: "pending",
      maxAttempts: 10,
      attemptCount: 0,
      nextAttemptAt: now,
      lastError: null,
      idempotencyKey: input.idempotencyKey,
      payload: envelope,
    },
    update: {},
  });

  await enqueueCargoPilotDomainEventsTx(input.tx, [
    {
      type: "order_status_changed",
      tenantScope: resolveActorTenantScope(input.actor),
      entityId: input.leg.orderId,
      payload: {
        source: `carrier_${input.operation}`,
        orderId: input.leg.orderId,
        legId: input.leg.id,
        providerId: provider.id,
        providerCode: provider.providerCode,
        actorId: input.actor.id,
        actorRole: null,
      },
    },
  ]);

  return {
    id: outbox.id,
    status: outbox.status,
    idempotencyKey: outbox.idempotencyKey,
    providerId: outbox.providerId,
    providerCode: outbox.providerCode,
  };
}

export async function syncCarrierTrackingForOrderLeg(input: CarrierLegCommandInput) {
  await requireAuthorizedOrder(input.actor, input.orderId, "shipment.bookCarrier");
  return db.$transaction(async (tx: any) => {
    const leg = await loadBookedCarrierLegOrThrow(tx, input);
    if (!leg.carrierRef && !leg.carrierTrackingNumber) {
      throw orderError("Order leg has no carrier reference or tracking number to sync", 400);
    }

    const outbox = await enqueueCarrierLegCommand({
      tx,
      actor: input.actor,
      leg,
      operation: "track",
      commandInput: {
        partnerShipmentId: leg.carrierRef ?? undefined,
        trackingNumber: leg.carrierTrackingNumber ?? undefined,
      },
      idempotencyKey: `carrier:track:${leg.id}:${leg.carrierProvider.id}:${randomUUID()}`,
    });

    return { leg, outbox };
  });
}

export async function cancelCarrierForOrderLeg(input: CancelCarrierForOrderLegInput) {
  await requireAuthorizedOrder(input.actor, input.orderId, "shipment.bookCarrier");
  return db.$transaction(async (tx: any) => {
    const leg = await loadBookedCarrierLegOrThrow(tx, input);
    if (!leg.carrierRef) {
      throw orderError("Order leg has no carrier reference to cancel", 400);
    }
    if (leg.carrierBookingStatus === "cancelled" || leg.status === "cancelled") {
      throw orderError("Carrier booking is already cancelled", 400);
    }

    const outbox = await enqueueCarrierLegCommand({
      tx,
      actor: input.actor,
      leg,
      operation: "cancel_shipment",
      commandInput: {
        partnerShipmentId: leg.carrierRef,
        reason: firstString(input.reason) ?? "Cancelled from CargoPilot",
      },
      idempotencyKey: `carrier:cancel-shipment:${leg.id}:${leg.carrierProvider.id}:${leg.carrierRef}`,
      requeueExisting: false,
    });

    await tx.orderLeg.update({
      where: { id: leg.id },
      data: {
        carrierBookingError: null,
        carrierLastStatusAt: new Date(),
      },
    });

    return { leg, outbox };
  });
}

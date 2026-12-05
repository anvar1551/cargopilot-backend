import { collectChange } from '../../freshness-core/capture';
import {assertNoLegacyPackedMutation} from "../../warehouse-handling/guard";
import {assertHandlingExecution,handlingReceiptEvidence} from "../../warehouse-handling/execution-authority";
import {tripReporter,type TripReportContext} from "../../linehaul-core/reporting";
import { randomUUID } from "crypto";
import { Prisma } from "@prisma/client";
import { z } from "zod";
import prisma from "../../../config/prismaClient";
import { loadAccessSnapshot } from "../../identity-access/access-control";
import {
  authorizeCustodyRead,
  requireCustodyActor,
  requireCustodyReadActor,
  requireCustodyDriver,
  loadCustodySource,
  observeOutgoingCustody,
} from "../domain/custody-access";
import { orderError, type OrderActor } from "../shared";
import {
  canonicalHash,
  exactIds,
  uuid,
  requireExactSubset,
  receiptPartition,
} from "./policy";
import { receivingInstalled } from "./guard";
import { parcelLinehaulInstalled } from "../../linehaul-core/guard";
import { validateTripReceipt, confirmTripReceipt } from "../../linehaul-core/custody";

export type Session = {
  id: string;
  tenantId: string;
  companyId: string;
  orderId: string;
  sourceEventId: string;
  version: number;
  completed: boolean;
  linehaul?: boolean;
};
export type ParcelState = {
  parcelId: string;
  parcelCode: string;
  pieceNo: number;
  pieceTotal: number;
  holderMembershipId: string | null;
  warehouseId: string | null;
  pendingOfferId: string | null;
  targetWarehouseId: string | null;
  holderName: string | null;
};
export type Incident = {
  id: string;
  sessionId: string;
  tenantId: string;
  companyId: string;
  orderId: string;
  parcelId: string;
  warehouseId: string;
  kind: "shortage" | "damage";
  status: string;
  dispatchHold: boolean;
  description: string;
  ownerMembershipId: string;
  fallbackMembershipId: string;
  revision: number;
  authorizedRevision: number | null;
  followUpAt: Date;
  originalDueAt: Date;
  firstOverdueAt: Date | null;
  createdAt: Date;
};
export function incidentProjection(c: Incident) {
  return {
    id: c.id,
    orderId: c.orderId,
    parcelId: c.parcelId,
    warehouseId: c.warehouseId,
    kind: c.kind,
    status: c.status,
    dispatchHold: c.dispatchHold,
    description: c.description,
    revision: c.revision,
    authorizedRevision: c.authorizedRevision,
    followUpAt: c.followUpAt,
    originalDueAt: c.originalDueAt,
    firstOverdueAt: c.firstOverdueAt,
    createdAt: c.createdAt,
  };
}
const intent = z.object({
  operationId: uuid,
  expectedVersion: z.number().int().min(0),
  warehouseId: uuid,
});
const report = intent
  .extend({
    kind: z.enum(["damage","shortage"]),
    parcelId: uuid,
    description: z.string().trim().min(10).max(2000),
    ownerMembershipId: uuid,
    fallbackMembershipId: uuid,
    followUpAt: z.string().datetime(),
    evidenceIds: z.array(uuid).max(5),
  })
  .strict();
const check = intent
  .extend({ parcelIds: exactIds, method: z.enum(["scan", "physical-recheck"]) })
  .strict();
const receive = intent
  .extend({
    parcelIds: exactIds,
    physicalCheckId: uuid,
    reason: z.string().trim().min(10).max(500).optional(),
    outgoingDriverReason: z.string().trim().min(10).max(500).optional(),
    ownerMembershipId: uuid.optional(),
    fallbackMembershipId: uuid.optional(),
    followUpAt: z.string().datetime().optional(),
  })
  .strict();
const handlingReceive = receive.extend({physicalCheckId:z.null(),contract:z.literal("handling-receipt.v1"),handlingEvidenceId:uuid}).strict();
const shortageSetup = receive.pick({
  reason: true, ownerMembershipId: true, fallbackMembershipId: true, followUpAt: true,
}).required().strip();
const decision = intent
  .extend({
    incidentId: uuid,
    expectedRevision: z.number().int().positive(),
    decision: z.enum(["receipt-with-reservation", "hold"]),
    note: z.string().trim().min(10).max(500),
  })
  .strict();
const followUp = intent
  .extend({
    incidentId: uuid,
    expectedRevision: z.number().int().positive(),
    note: z.string().trim().min(10).max(500),
    ownerMembershipId: uuid,
    fallbackMembershipId: uuid,
    followUpAt: z.string().datetime(),
  })
  .strict();
const evidence = intent
  .extend({
    incidentId: uuid,
    expectedRevision: z.number().int().positive(),
    evidenceIds: z.array(uuid).min(1).max(5),
    note: z.string().trim().min(10).max(500),
  })
  .strict();
const cancel = z
  .object({
    operationId: uuid,
    expectedVersion: z.number().int().min(0),
    offerId: uuid,
    parcelIds: exactIds,
  })
  .strict();
const reoffer = cancel
  .omit({ offerId: true })
  .extend({ warehouseId: uuid })
  .strict();
export const schemas = {
  check,
  receive,
  report,
  decision,
  followUp,
  evidence,
  cancel,
  reoffer,
};
function scope(a: OrderActor, warehouseId: string) {
  if (
    !a.scopes?.some(
      (s) => s.scopeType === "warehouse" && s.scopeRefId === warehouseId,
    )
  )
    throw orderError("Exact receiving warehouse scope required", 403);
}
export async function requireParcelReader(requested: OrderActor, tx: Prisma.TransactionClient = prisma) {
  for (const p of [
    "warehouse.incident.report",
    "warehouse.incident.followUp",
    "warehouse.incident.review",
  ])
    try {
      return await requireCustodyActor(requested, p, tx);
    } catch (e) {
      if ((e as { statusCode?: number }).statusCode !== 403) throw e;
    }
  return requireCustodyReadActor(requested, tx);
}
export async function eligibleIncidentMember(
  tx: Prisma.TransactionClient,
  a: Pick<OrderActor, "tenantId" | "companyId">,
  membershipId: string,
  warehouseId: string,
  permission = "warehouse.incident.followUp",
) {
  const m = await tx.companyMembership.findFirst({
    where: { id: membershipId, tenantId: a.tenantId!, companyId: a.companyId! },
    select: {
      id: true,
      userId: true,
      tenantMembershipId: true,
      user: { select: { name: true } },
    },
  });
  if (!m) return null;
  const s = await loadAccessSnapshot({
    userId: m.userId,
    membershipId: m.id,
    companyMembershipId: m.id,
    companyId: a.companyId!,
    tenantId: a.tenantId!,
    tenantMembershipId: m.tenantMembershipId!,
    requireFresh: true,
    explicitScopesOnly: true,
  });
  if (
    !s?.permissionCodes.includes(permission) ||
    !s.scopes.some(
      (x) => x.scopeType === "warehouse" && x.scopeRefId === warehouseId,
    )
  )
    return null;
  return {
    id: m.id,
    userId: m.userId,
    name: m.user.name ?? "Warehouse case owner",
  };
}
async function owners(
  tx: Prisma.TransactionClient,
  a: OrderActor,
  input: {
    ownerMembershipId: string;
    fallbackMembershipId: string;
    warehouseId: string;
    followUpAt: string;
  },
) {
  if (input.ownerMembershipId === input.fallbackMembershipId)
    throw orderError(
      "Separate named owner and escalation fallback required",
      400,
    );
  if (
    !(await eligibleIncidentMember(
      tx,
      a,
      input.ownerMembershipId,
      input.warehouseId,
    )) ||
    !(await eligibleIncidentMember(
      tx,
      a,
      input.fallbackMembershipId,
      input.warehouseId,
    ))
  )
    throw orderError(
      "Eligible scoped case owner and escalation fallback required",
      403,
    );
  const due = new Date(input.followUpAt);
  if (due.getTime() <= Date.now() || due.getTime() > Date.now() + 30 * 86400000)
    throw orderError("Follow-up must be in the next 30 days", 400);
}
export async function sessionState(
  tx: Prisma.TransactionClient,
  a: OrderActor,
  orderId: string,
) {
  const sessions = await tx.$queryRaw<
    Session[]
  >`SELECT * FROM "WarehouseReceiptSession" WHERE "orderId"=${orderId}::uuid AND "tenantId"=${a.tenantId}::uuid AND "companyId"=${a.companyId}::uuid ORDER BY completed,"createdAt" DESC,id DESC LIMIT 1`;
  const s = sessions[0];
  if (!s) return null;
  const tripSchema = await parcelLinehaulInstalled(tx);
  const target = tripSchema ? Prisma.sql`CASE WHEN o.kind='warehouse' THEN o."warehouseId" ELSE NULL END` : Prisma.sql`o."warehouseId"`;
  const parcels = await tx.$queryRaw<
    ParcelState[]
  >`SELECT p."parcelId",l."parcelCode",l."pieceNo",l."pieceTotal",p."holderMembershipId",p."warehouseId",p."pendingOfferId",${target} AS "targetWarehouseId",COALESCE(w.name,u.name) AS "holderName" FROM "WarehouseParcelState" p JOIN "Parcel" l ON l.id=p."parcelId" AND l."orderId"=p."orderId" LEFT JOIN "WarehouseReceiptOffer" o ON o.id=p."pendingOfferId" LEFT JOIN "Warehouse" w ON w.id=p."warehouseId" LEFT JOIN "CompanyMembership" m ON m.id=p."holderMembershipId" LEFT JOIN "User" u ON u.id=m."userId" WHERE p."sessionId"=${s.id}::uuid ORDER BY l."pieceNo",l.id`;
  return { session: s, parcels };
}
export async function authorizeParcelRead(
  tx: Prisma.TransactionClient,
  a: OrderActor,
  source: Awaited<ReturnType<typeof loadCustodySource>>,
) {
  const state = await sessionState(tx, a, source.order.id);
  if (state && !state.session.completed) {
    const warehouseScope = (id: string | null) =>
      !!id &&
      a.scopes?.some((s) => s.scopeType === "warehouse" && s.scopeRefId === id);
    if (
      state.parcels.some((p) => p.holderMembershipId === a.companyMembershipId)
    ) {
      await requireCustodyDriver(
        tx,
        a,
        a.companyMembershipId!,
        state.session.linehaul || source.latest?.phase === "transport" ? "linehaul" : "local",
        state.session.linehaul || source.latest?.phase === "transport"
          ? "shipment.custody.transport-accept"
          : "shipment.custody.pickup-offer",
      );
      return;
    }
    if (
      a.permissionCodes?.some((p) =>
        [
          "shipment.view",
          "warehouse.incident.report",
          "warehouse.incident.followUp",
          "warehouse.incident.review",
        ].includes(p),
      ) &&
      state.parcels.some(
        (p) =>
          warehouseScope(p.warehouseId) || warehouseScope(p.targetWarehouseId),
      )
    )
      return;
  }
  if (
    state?.session.completed &&
    source.order.currentWarehouseId &&
    a.scopes?.some(
      (s) =>
        s.scopeType === "warehouse" &&
        s.scopeRefId === source.order.currentWarehouseId,
    ) &&
    a.permissionCodes?.some((p) => p.startsWith("warehouse.incident."))
  )
    return;
  await authorizeCustodyRead(tx, a, source);
}
/** Only after EVERY expected parcel is held at the same warehouse may the legacy aggregate advance.
 * This append-only aggregate snapshot is not a second parcel transfer; WarehouseParcelEvent is its authority.
 */
async function completeAggregate(
  tx: Prisma.TransactionClient,
  a: OrderActor,
  s: Session,
  source: Awaited<ReturnType<typeof loadCustodySource>>,
  operationId: string,
) {
  const state = (await sessionState(tx, a, s.orderId))!,
    first = state.parcels[0]?.warehouseId;
  if (
    !first ||
    state.parcels.some((p) => p.warehouseId !== first || p.holderMembershipId)
  )
    return;
  const previous = source.latest;
  if (!previous || previous.id !== s.sourceEventId)
    throw orderError("Canonical custody changed; reconciliation required", 409);
  if (previous.phase === "transport") {
    const count = await tx.orderLeg.updateMany({
      where: {
        id: previous.legId!,
        orderId: s.orderId,
        status: { in: ["departed", "in_transit", "arrived"] },
        carrierProviderId: null,
        carrierBookingStatus: "not_requested",
      },
      data: { status: "completed", actualArrivalAt: new Date() },
    });
    if (count.count !== 1)
      throw orderError("Expected transport leg changed", 409);
  }
  await tx.order.update({
    where: { id: s.orderId },
    data: {
      status: "at_warehouse",
      currentWarehouseId: first,
      assignedDriverId: null,
    },
  });
  const tracking = await tx.tracking.create({
    data: {
      orderId: s.orderId,
      actorId: a.id,
      actorRole: null,
      status: "at_warehouse",
      warehouseId: first,
      note: "All parcel receipts confirmed; incident holds remain independently authoritative",
    },
  });
  const eventId = randomUUID(),
    result = {
      eventId,
      orderId: s.orderId,
      operationId,
      phase: "warehouse",
      status: "at_warehouse",
      currentWarehouseId: first,
      trackingId: tracking.id,
    };
  await tx.orderCustodyAction.create({
    data: {
      id: eventId,
      tenantId: a.tenantId!,
      companyId: a.companyId!,
      orderId: s.orderId,
      operationId,
      sequence: previous.sequence + 1,
      action: s.linehaul || previous.phase === "transport" ? "receive" : "intake",
      phase: "warehouse",
      actorUserId: a.id,
      companyMembershipId: a.companyMembershipId!,
      tenantMembershipId: a.tenantMembershipId!,
      intentHash: canonicalHash({ sessionId: s.id, operationId }),
      intent: { contract: "parcel-receiving-v2", sessionId: s.id, operationId },
      previousEventId: previous.id,
      warehouseId: first,
      destinationWarehouseId: null,
      driverUserId: null,
      driverMembershipId: null,
      legId: s.linehaul ? null : previous.legId,
      trackingId: tracking.id,
      beforeState: { sourceEventId: previous.id, aggregateOnly: true },
      result,
    },
  });
  await tx.orderCustodyParcel.createMany({
    data: state.parcels.map((p) => ({
      actionId: eventId,
      parcelId: p.parcelId,
      orderId: s.orderId,
    })),
  });
  await tx.$executeRaw`UPDATE "WarehouseReceiptSession" SET completed=true WHERE id=${s.id}::uuid`;
}
async function initialize(
  tx: Prisma.TransactionClient,
  a: OrderActor,
  orderId: string,
) {
  const source = await loadCustodySource(tx, a, orderId);
  const existing = await sessionState(tx, a, orderId);
  if (
    existing &&
    (!existing.session.completed ||
      !["pickup-offered", "transport"].includes(source.latest?.phase ?? "") ||
      source.latest?.id === existing.session.sourceEventId)
  )
    return existing;
  await authorizeCustodyRead(tx, a, source);
  const p = source.latest;
  if (
    !p ||
    !["pickup-offered", "transport"].includes(p.phase) ||
    !p.destinationWarehouseId ||
    !p.driverMembershipId ||
    source.order.currentWarehouseId !== null ||
    (p.phase === "pickup-offered"
      ? source.order.status !== "picked_up" ||
        source.order.assignedDriverId !== p.driverUserId
      : source.order.status !== "in_transit")
  )
    throw orderError(
      "Current canonical incoming offer required; legacy custody cannot be adopted",
      409,
    );
  const parcels = await tx.parcel.findMany({
    where: { orderId },
    select: { id: true },
    take: 101,
  });
  if (!parcels.length || parcels.length > 100)
    throw orderError("Authoritative bounded parcel identities required", 409);
  const linked = await tx.orderCustodyParcel.findMany({
    where: { actionId: p.id, orderId },
    select: { parcelId: true },
  });
  if (
    linked
      .map((x) => x.parcelId)
      .sort()
      .join() !==
    parcels
      .map((x) => x.id)
      .sort()
      .join()
  )
    throw orderError(
      "Canonical offer does not identify the complete expected parcel set",
      409,
    );
  const id = randomUUID();
  await tx.$executeRaw`INSERT INTO "WarehouseReceiptSession"(id,"tenantId","companyId","orderId","sourceEventId") VALUES(${id}::uuid,${a.tenantId}::uuid,${a.companyId}::uuid,${orderId}::uuid,${p.id}::uuid)`;
  await tx.$executeRaw`INSERT INTO "WarehouseReceiptOffer"(id,"sessionId","tenantId","companyId","orderId","offeringMembershipId","warehouseId") VALUES(${p.id}::uuid,${id}::uuid,${a.tenantId}::uuid,${a.companyId}::uuid,${orderId}::uuid,${p.driverMembershipId}::uuid,${p.destinationWarehouseId}::uuid)`;
  for (const parcel of parcels) {
    await tx.$executeRaw`INSERT INTO "WarehouseParcelState"("sessionId","parcelId","orderId","holderMembershipId","pendingOfferId") VALUES(${id}::uuid,${parcel.id}::uuid,${orderId}::uuid,${p.driverMembershipId}::uuid,${p.id}::uuid)`;
    await tx.$executeRaw`INSERT INTO "WarehouseReceiptOfferParcel"("offerId","sessionId","parcelId") VALUES(${p.id}::uuid,${id}::uuid,${parcel.id}::uuid)`;
  }
  return (await sessionState(tx, a, orderId))!;
}
export async function incidentsFor(
  tx: Prisma.TransactionClient,
  a: OrderActor,
  orderId: string,
) {
  const rows = await tx.$queryRaw<
    Incident[]
  >`SELECT * FROM "WarehouseIncident" WHERE "orderId"=${orderId}::uuid AND "tenantId"=${a.tenantId}::uuid AND "companyId"=${a.companyId}::uuid ORDER BY (status='open') DESC,"createdAt" DESC,id DESC LIMIT 201`;
  if (rows.filter((r) => r.status === "open").length > 200)
    throw orderError(
      "Open incident limit requires investigation; receiving remains blocked",
      409,
    );
  return rows.slice(0, 200);
}
async function event(
  tx: Prisma.TransactionClient,
  incidentId: string,
  operationId: string,
  a: OrderActor,
  kind: string,
  content: unknown,
) {
  await tx.$executeRaw`INSERT INTO "WarehouseIncidentEvent"(id,"incidentId","operationId","actorMembershipId",kind,content) VALUES(${randomUUID()}::uuid,${incidentId}::uuid,${operationId}::uuid,${a.companyMembershipId}::uuid,${kind},${JSON.stringify(content)}::jsonb)`;
}
async function openIncident(
  tx: Prisma.TransactionClient,
  a: OrderActor,
  s: Session,
  input: {
    operationId: string;
    warehouseId: string;
    ownerMembershipId: string;
    fallbackMembershipId: string;
    followUpAt: string;
  },
  parcelId: string,
  kind: "shortage" | "damage",
  description: string,
) {
  const existing = await tx.$queryRaw<
    { id: string }[]
  >`SELECT id FROM "WarehouseIncident" WHERE "sessionId"=${s.id}::uuid AND "parcelId"=${parcelId}::uuid AND kind=${kind} AND status='open'`;
  if (existing.length) return existing[0].id;
  const id = randomUUID();
  await tx.$executeRaw`INSERT INTO "WarehouseIncident"(id,"sessionId","tenantId","companyId","orderId","parcelId","warehouseId",kind,description,"ownerMembershipId","fallbackMembershipId","reporterMembershipId","followUpAt","originalDueAt") VALUES(${id}::uuid,${s.id}::uuid,${a.tenantId}::uuid,${a.companyId}::uuid,${s.orderId}::uuid,${parcelId}::uuid,${input.warehouseId}::uuid,${kind},${description},${input.ownerMembershipId}::uuid,${input.fallbackMembershipId}::uuid,${a.companyMembershipId}::uuid,${new Date(input.followUpAt)},${new Date(input.followUpAt)})`;
  await event(tx, id, input.operationId, a, kind + "-opened", {
    description,
    parcelId,
    ownerMembershipId: input.ownerMembershipId,
    fallbackMembershipId: input.fallbackMembershipId,
    followUpAt: input.followUpAt,
  });
  return id;
}
/** Lock order before retry lookup, then reauthorize. Rejected operations roll back all projections/events. */
export async function receivingMutation(requested: OrderActor, orderId: string, kind: keyof typeof schemas, raw: unknown, tripContext?: TripReportContext) {
 return prisma.$transaction(tx=>receivingMutationInTransaction(tx,requested,orderId,kind,raw,tripContext),{maxWait:2000,timeout:15000});
}
export async function receivingMutationInTransaction(
  tx: Prisma.TransactionClient,
  requested: OrderActor,
  orderId: string,
  kind: keyof typeof schemas,
  raw: unknown,
  tripContext?: TripReportContext,
) {
  if (!uuid.safeParse(orderId).success)
    throw orderError("Valid order required", 400);
  const input = (kind === "receive" && raw && typeof raw === "object" && "contract" in raw ? handlingReceive : schemas[kind]).parse(raw),
    hash = canonicalHash({ kind, orderId, input, ...(tripContext?{tripContext}:{}) });
  const permission =
    kind === "report" || kind === "evidence"
      ? "warehouse.incident.report"
      : kind === "decision"
        ? "warehouse.incident.review"
        : kind === "followUp"
          ? "warehouse.incident.followUp"
          : null;
  if(tripContext&&kind!=="report")throw orderError("Trip reporting does not authorize other receiving actions",403);
  const reportAuth=async(tx:Prisma.TransactionClient)=>{const a=await tripReporter(tx,requested,orderId,tripContext!);if(!("warehouseId" in input)||a.scopes[0].scopeRefId!==input.warehouseId||!("parcelId" in input)||tripContext!.parcelId!==input.parcelId)throw orderError("Exact trip reporting warehouse and parcel required",403);return a;};
  let a:OrderActor = tripContext ? await reportAuth(prisma) : permission
    ? await requireCustodyActor(requested, permission)
    : await requireCustodyReadActor(requested);

      if (!(await receivingInstalled(tx)))
        throw orderError("Parcel receiving migration required", 503);
      await tx.$executeRawUnsafe("SET LOCAL lock_timeout = '2s'");
      await tx.$executeRawUnsafe("SET LOCAL statement_timeout = '5s'");
      await tx.$queryRaw`SELECT pg_advisory_xact_lock(hashtextextended(${`warehouse-receiving:${a.tenantId}:${input.operationId}`},0))::text`;
      const locked = await tx.$queryRaw<
        { id: string }[]
      >`SELECT id FROM "Order" WHERE id=${orderId}::uuid AND "tenantId"=${a.tenantId}::uuid AND "ownerOrgId"=${a.companyId}::uuid FOR UPDATE`;
      if (locked.length !== 1)
        throw orderError("Owned receiving order required", 403);
      a = tripContext ? await reportAuth(tx) : permission
        ? await requireCustodyActor(requested, permission)
        : await requireCustodyReadActor(requested);
      const source = await loadCustodySource(tx, a, orderId);
      await authorizeParcelRead(tx, a, source);
      if (kind === "check" || kind === "receive") {
        const prior = await sessionState(tx, a, orderId);
        const baseline = prior
          ? await tx.orderCustodyAction.findFirst({
              where: {
                id: prior.session.sourceEventId,
                orderId,
                tenantId: a.tenantId!,
                companyId: a.companyId!,
              },
              select: { phase: true },
            })
          : source.latest;
        await requireCustodyActor(
          requested,
          prior?.session.linehaul || baseline?.phase === "transport"
            ? "shipment.custody.receive"
            : "shipment.custody.intake",
        );
      }
      if (kind === "cancel" || kind === "reoffer") {
        if ((await sessionState(tx,a,orderId))?.session.linehaul) throw orderError("Use the exact trip pending-offer recovery action",409);
        const linehaul = source.latest?.phase === "transport";
        await requireCustodyDriver(
          tx,
          a,
          a.companyMembershipId!,
          linehaul ? "linehaul" : "local",
          linehaul
            ? "shipment.custody.transport-accept"
            : "shipment.custody.pickup-offer",
        );
      }
      if ("warehouseId" in input && kind !== "reoffer") {
        scope(a, input.warehouseId);
        if (
          !(await tx.warehouse.findFirst({
            where: { id: input.warehouseId, tenantId: a.tenantId! },
            select: { id: true },
          }))
        )
          throw orderError("Owned warehouse required", 403);
      }
      const retry = await tx.$queryRaw<
        {
          intentHash: string;
          result: Prisma.JsonValue;
          actorMembershipId: string;
        }[]
      >`SELECT "intentHash",result,"actorMembershipId" FROM "WarehouseOperation" WHERE "operationId"=${input.operationId}::uuid AND "tenantId"=${a.tenantId}::uuid AND "companyId"=${a.companyId}::uuid AND "orderId"=${orderId}::uuid`;
      if (retry.length) {
        if (
          retry[0].intentHash !== hash ||
          retry[0].actorMembershipId !== a.companyMembershipId
        )
          throw orderError("Operation identity conflict", 409);
        return retry[0].result;
      }
      if (["check","receive","cancel","reoffer"].includes(kind) && "parcelIds" in input &&
          !await assertHandlingExecution(tx,a,{operationId:input.operationId,orderId,kind,parcelIds:input.parcelIds}))
        await assertNoLegacyPackedMutation(tx,a,orderId,input.parcelIds);
      const current = await initialize(tx, a, orderId),
        s = current.session;
      if (
        !s.linehaul && ["check", "receive", "reoffer"].includes(kind) &&
        (!source.latest ||
          source.latest.id !== s.sourceEventId ||
          source.order.currentWarehouseId !== null ||
          (source.latest.phase === "pickup-offered"
            ? source.order.status !== "picked_up" ||
              source.order.assignedDriverId !== source.latest.driverUserId
            : source.latest.phase !== "transport" ||
              source.order.status !== "in_transit"))
      )
        throw orderError(
          "Incoming operational state changed; receipt or reoffer is blocked",
          409,
        );
      if (
        (s.completed &&
          ["check", "receive", "cancel", "reoffer"].includes(kind)) ||
        s.version !== input.expectedVersion
      )
        throw orderError(
          "Receiving state changed; refresh and recheck physical presence",
          409,
        );
      const cases = await incidentsFor(tx, a, orderId),
        open = cases.filter((c) => c.status === "open");
      let detail: unknown = {};
      if (kind === "check") {
        const x = check.parse(input);
        requireExactSubset(
          x.parcelIds,
          current.parcels
            .filter(
              (p) =>
                p.targetWarehouseId === x.warehouseId &&
                p.holderMembershipId !== null,
            )
            .map((p) => p.parcelId),
        );
        const action =
          s.linehaul || source.latest?.phase === "transport" ? "receive" : "intake";
        await requireCustodyActor(requested, `shipment.custody.${action}`);
        const id = randomUUID();
        await tx.$executeRaw`INSERT INTO "WarehousePhysicalCheck"(id,"tenantId","companyId","orderId","warehouseId","actorMembershipId","expectedVersion","parcelIds",method,"operationId") VALUES(${id}::uuid,${a.tenantId}::uuid,${a.companyId}::uuid,${orderId}::uuid,${x.warehouseId}::uuid,${a.companyMembershipId}::uuid,${s.version},${x.parcelIds}::uuid[],${x.method},${x.operationId}::uuid)`;
        detail = { physicalCheckId: id, expiresInSeconds: 300 };
      } else if (kind === "receive") {
        const x = ("contract" in input ? handlingReceive : receive).parse(input),
          action = s.linehaul || source.latest?.phase === "transport" ? "receive" : "intake";
        await requireCustodyActor(requested, `shipment.custody.${action}`);
        const batchEvidence = "handlingEvidenceId" in x ? await handlingReceiptEvidence(tx,a,{id:x.handlingEvidenceId,operationId:x.operationId,orderId,warehouseId:x.warehouseId,sessionVersion:s.version,parcelIds:x.parcelIds}) : null;
        const checks = batchEvidence ? [batchEvidence] : await tx.$queryRaw<
          { parcelIds: string[] }[]
        >`SELECT "parcelIds" FROM "WarehousePhysicalCheck" WHERE id=${x.physicalCheckId}::uuid AND "tenantId"=${a.tenantId}::uuid AND "companyId"=${a.companyId}::uuid AND "orderId"=${orderId}::uuid AND "warehouseId"=${x.warehouseId}::uuid AND "actorMembershipId"=${a.companyMembershipId}::uuid AND "expectedVersion"=${s.version} AND "consumedBy" IS NULL AND "createdAt">clock_timestamp()-interval '5 minutes' FOR UPDATE`;
        if (!checks.length)
          throw orderError(
            "Fresh physical recheck required; old scans do not prove presence",
            409,
          );
        const eligible = current.parcels.filter(
            (p) =>
              p.targetWarehouseId === x.warehouseId &&
              p.holderMembershipId !== null,
          ),
          damaged = open
            .filter((c) => c.kind === "damage")
            .map((c) => c.parcelId);
        const partition = receiptPartition(
          eligible.map((p) => p.parcelId),
          x.parcelIds,
          checks[0].parcelIds,
          damaged,
        );
        // A later receipt reuses existing shortage cases. Only a newly absent
        // exact parcel needs case setup; never reset prior deadlines/ownership.
        const newShortages = partition.missing.filter(id => !open.some(c =>
          c.kind === "shortage" && c.parcelId === id && c.warehouseId === x.warehouseId,
        ));
        const setup = newShortages.length ? shortageSetup.parse(x) : null;
        if (setup) await owners(tx, a, { ...setup, warehouseId: x.warehouseId });
        for (const id of x.parcelIds) {
          const damage = open.filter(
            (c) => c.parcelId === id && c.kind === "damage",
          );
          if (damage.some((c) => c.authorizedRevision !== c.revision))
            throw orderError(
              "Damage review authorization required before receipt",
              409,
            );
        }
        const tripReceipt = s.linehaul ? await validateTripReceipt(tx,a,s.id,x.warehouseId,x.parcelIds,x.outgoingDriverReason) : null;
        if (!s.linehaul) await observeOutgoingCustody(tx, a, source, x.outgoingDriverReason);
        if (tripReceipt) await confirmTripReceipt(tx,x.operationId,tripReceipt);
        if (setup) for (const id of newShortages)
          await openIncident(tx, a, s, { ...x, ...setup }, id, "shortage", setup.reason);
        for (const id of x.parcelIds) {
          const before = eligible.find((p) => p.parcelId === id)!;
          if (s.linehaul) await tx.$executeRaw`UPDATE "WarehouseParcelState" SET "currentLegId"=NULL,"currentManifestParcelId"=NULL WHERE "sessionId"=${s.id}::uuid AND "parcelId"=${id}::uuid`;
          await tx.$executeRaw`UPDATE "WarehouseParcelState" SET "holderMembershipId"=NULL,"warehouseId"=${x.warehouseId}::uuid,"pendingOfferId"=NULL WHERE "sessionId"=${s.id}::uuid AND "parcelId"=${id}::uuid`;
          await tx.$executeRaw`INSERT INTO "WarehouseParcelEvent"(id,"sessionId","parcelId","operationId",kind,"beforeState","afterState") VALUES(${randomUUID()}::uuid,${s.id}::uuid,${id}::uuid,${x.operationId}::uuid,'receipt',${JSON.stringify(before)}::jsonb,${JSON.stringify({ warehouseId: x.warehouseId, ...(batchEvidence?{handlingEvidenceId:(x as {handlingEvidenceId:string}).handlingEvidenceId,evidenceModes:batchEvidence.modes}:{physicalCheckId:x.physicalCheckId}) })}::jsonb)`;
          for (const c of open.filter(
            (c) => c.parcelId === id && c.kind === "shortage",
          )) {
            await tx.$executeRaw`UPDATE "WarehouseIncident" SET status='resolved',"dispatchHold"=false,"resolvedAt"=clock_timestamp(),revision=revision+1 WHERE id=${c.id}::uuid`;
            await event(
              tx,
              c.id,
              x.operationId,
              a,
              "shortage-resolved-by-receipt",
              { parcelId: id },
            );
          }
        }
        if ("handlingEvidenceId" in x) await tx.$executeRaw`UPDATE "HandlingReceiptEvidence" SET "consumedBy"=${x.operationId}::uuid WHERE id=${x.handlingEvidenceId}::uuid`;
        else await tx.$executeRaw`UPDATE "WarehousePhysicalCheck" SET "consumedBy"=${x.operationId}::uuid WHERE id=${x.physicalCheckId}::uuid`;
        detail = {
          acceptedParcelIds: x.parcelIds,
          missingParcelIds: partition.missing,
        };
      } else if (kind === "report") {
        const x = report.parse(input);
        if(x.kind==='shortage'&&!tripContext)throw orderError("Shortage reporting is through physical receipt or exact trip reporting",403);
        if (
          !current.parcels.some(
            (p) =>
              p.parcelId === x.parcelId &&
              ((tripContext && p.holderMembershipId===a.companyMembershipId) || p.targetWarehouseId === x.warehouseId ||
                p.warehouseId === x.warehouseId),
          )
        )
          throw orderError("Scoped receiving parcel required", 403);
        await owners(tx, a, x);
        if (open.some((c) => c.parcelId === x.parcelId && c.kind === x.kind))
          throw orderError("Add evidence to the existing damage case", 409);
        const id = await openIncident(
          tx,
          a,
          s,
          x,
          x.parcelId,
          x.kind,
          x.description,
        );
        for (const evidenceId of x.evidenceIds) {
          const n =
            await tx.$executeRaw`UPDATE "WarehouseEvidence" SET "incidentId"=${id}::uuid WHERE id=${evidenceId}::uuid AND "tenantId"=${a.tenantId}::uuid AND "companyId"=${a.companyId}::uuid AND "orderId"=${orderId}::uuid AND "parcelId"=${x.parcelId}::uuid AND "actorMembershipId"=${a.companyMembershipId}::uuid AND "incidentId" IS NULL`;
          if (n !== 1)
            throw orderError("Owned immutable evidence required", 403);
        }
        detail = { incidentId: id };
      } else if (
        kind === "decision" ||
        kind === "followUp" ||
        kind === "evidence"
      ) {
        const x =
            kind === "decision"
              ? decision.parse(input)
              : kind === "evidence"
                ? evidence.parse(input)
                : followUp.parse(input),
          c = open.find(
            (c) => c.id === x.incidentId && c.warehouseId === x.warehouseId,
          );
        if (!c || c.revision !== x.expectedRevision)
          throw orderError("Incident changed; review current evidence", 409);
        if (kind === "decision") {
          const d = decision.parse(x);
          if (c.kind !== "damage")
            throw orderError("Damage review required", 409);
          await tx.$executeRaw`UPDATE "WarehouseIncident" SET revision=revision+1,"authorizedRevision"=${d.decision === "receipt-with-reservation" ? c.revision + 1 : null} WHERE id=${c.id}::uuid`;
          const evidence = await tx.$queryRaw<
            { id: string; sha256: string }[]
          >`SELECT id,sha256 FROM "WarehouseEvidence" WHERE "incidentId"=${c.id}::uuid ORDER BY id`;
          await event(tx, c.id, x.operationId, a, "damage-review", {
            decision: d.decision,
            note: x.note,
            reviewedRevision: c.revision,
            description: c.description,
            evidence,
          });
        } else if (kind === "evidence") {
          const e = evidence.parse(x);
          if (c.kind !== "damage")
            throw orderError("Damage evidence case required", 409);
          const totals = await tx.$queryRaw<{count:bigint}[]>`SELECT count(*) AS count FROM "WarehouseEvidence" WHERE "incidentId"=${c.id}::uuid`;
          if (Number(totals[0]?.count ?? 0) + e.evidenceIds.length > 30) throw orderError("This case already has the maximum of 30 evidence photos",409);
          for (const id of e.evidenceIds) {
            const n =
              await tx.$executeRaw`UPDATE "WarehouseEvidence" SET "incidentId"=${c.id}::uuid WHERE id=${id}::uuid AND "tenantId"=${a.tenantId}::uuid AND "companyId"=${a.companyId}::uuid AND "orderId"=${orderId}::uuid AND "parcelId"=${c.parcelId}::uuid AND "actorMembershipId"=${a.companyMembershipId}::uuid AND "incidentId" IS NULL`;
            if (n !== 1) throw orderError("Owned evidence required", 403);
          }
          await tx.$executeRaw`UPDATE "WarehouseIncident" SET revision=revision+1,"authorizedRevision"=NULL WHERE id=${c.id}::uuid`;
          await event(tx, c.id, x.operationId, a, "evidence-added", {
            evidenceIds: e.evidenceIds,
            note: e.note,
          });
        } else {
          const f = followUp.parse(x);
          await owners(tx, a, f);
          await tx.$executeRaw`UPDATE "WarehouseIncident" SET "firstOverdueAt"=CASE WHEN LEAST("originalDueAt","followUpAt")<=clock_timestamp() THEN COALESCE("firstOverdueAt",LEAST("originalDueAt","followUpAt")) ELSE "firstOverdueAt" END,"ownerMembershipId"=${f.ownerMembershipId}::uuid,"fallbackMembershipId"=${f.fallbackMembershipId}::uuid,"followUpAt"=${new Date(f.followUpAt)},revision=revision+1,"authorizedRevision"=NULL WHERE id=${c.id}::uuid`;
          await event(tx, c.id, x.operationId, a, "follow-up", {
            note: f.note,
            ownerMembershipId: f.ownerMembershipId,
            fallbackMembershipId: f.fallbackMembershipId,
            previousDeadline: c.followUpAt,
            followUpAt: f.followUpAt,
          });
        }
        detail = { incidentId: c.id };
      } else {
        const x =
          kind === "cancel" ? cancel.parse(input) : reoffer.parse(input);
        requireExactSubset(
          x.parcelIds,
          current.parcels
            .filter((p) => p.holderMembershipId === a.companyMembershipId)
            .map((p) => p.parcelId),
        );
        if (kind === "cancel") {
          const c = cancel.parse(x);
          if (
            c.parcelIds.some(
              (id) =>
                current.parcels.find((p) => p.parcelId === id)
                  ?.pendingOfferId !== c.offerId,
            )
          )
            throw orderError(
              "Only the exact still-pending remainder may be cancelled",
              409,
            );
          for (const id of c.parcelIds)
            await tx.$executeRaw`UPDATE "WarehouseParcelState" SET "pendingOfferId"=NULL WHERE "sessionId"=${s.id}::uuid AND "parcelId"=${id}::uuid`;
        } else {
          const r = reoffer.parse(x);
          if (
            r.parcelIds.some(
              (id) =>
                current.parcels.find((p) => p.parcelId === id)?.pendingOfferId,
            )
          )
            throw orderError(
              "Cancel the pending remainder before a fresh offer",
              409,
            );
          if (
            source.latest?.phase === "transport" &&
            r.warehouseId !== source.latest.destinationWarehouseId
          )
            throw orderError(
              "Accepted linehaul routing cannot be changed through a remainder offer",
              409,
            );
          if (
            !(await tx.warehouse.findFirst({
              where: { id: r.warehouseId, tenantId: a.tenantId! },
              select: { id: true },
            }))
          )
            throw orderError("Eligible owned warehouse required", 403);
          const id = randomUUID();
          await tx.$executeRaw`INSERT INTO "WarehouseReceiptOffer"(id,"sessionId","tenantId","companyId","orderId","offeringMembershipId","warehouseId") VALUES(${id}::uuid,${s.id}::uuid,${a.tenantId}::uuid,${a.companyId}::uuid,${orderId}::uuid,${a.companyMembershipId}::uuid,${r.warehouseId}::uuid)`;
          for (const parcelId of r.parcelIds) {
            await tx.$executeRaw`UPDATE "WarehouseParcelState" SET "pendingOfferId"=${id}::uuid WHERE "sessionId"=${s.id}::uuid AND "parcelId"=${parcelId}::uuid`;
            await tx.$executeRaw`INSERT INTO "WarehouseReceiptOfferParcel"("offerId","sessionId","parcelId") VALUES(${id}::uuid,${s.id}::uuid,${parcelId}::uuid)`;
          }
          detail = { offerId: id };
        }
        for (const id of x.parcelIds)
          await tx.$executeRaw`INSERT INTO "WarehouseParcelEvent"(id,"sessionId","parcelId","operationId",kind,"beforeState","afterState") VALUES(${randomUUID()}::uuid,${s.id}::uuid,${id}::uuid,${x.operationId}::uuid,${kind},${JSON.stringify(current.parcels.find((p) => p.parcelId === id))}::jsonb,${JSON.stringify(detail)}::jsonb)`;
      }
      // Checks attest presence at this exact version but do not themselves change custody/version.
      if (kind !== "check") {
        await tx.$executeRaw`UPDATE "WarehouseReceiptSession" SET version=version+1 WHERE id=${s.id}::uuid`;
        await tx.order.update({
          where: { id: orderId },
          data: {
            updatedAt: new Date(
              Math.max(Date.now(), source.order.updatedAt.getTime() + 1),
            ),
          },
        });
        if (kind === "receive")
          await completeAggregate(tx, a, s, source, input.operationId);
      }
      const result = {
        eventId: input.operationId,
        operationId: input.operationId,
        orderId,
        kind,
        ...(tripContext?{tripId:tripContext.tripId,stopId:tripContext.stopId}:{}),
        version: s.version + (kind === "check" ? 0 : 1),
        ...(detail as object),
      };
      await tx.$executeRaw`INSERT INTO "WarehouseOperation"("operationId","tenantId","companyId","orderId","actorMembershipId","intentHash",intent,kind,result) VALUES(${input.operationId}::uuid,${a.tenantId}::uuid,${a.companyId}::uuid,${orderId}::uuid,${a.companyMembershipId}::uuid,${hash},${JSON.stringify(input)}::jsonb,${kind},${JSON.stringify(result)}::jsonb)`;
      collectChange(tx, { kind: 'warehouse', operationId: input.operationId });
      return result;

}

export async function readReceiving(
  requested: OrderActor,
  orderId: string,
  warehouseId?: string,
) {
  return readReceivingInTransaction(prisma, requested, orderId, warehouseId);
}

export async function receivingReadScope(
  tx: Prisma.TransactionClient,
  requested: OrderActor,
  orderId: string,
  warehouseId?: string,
) {
  uuid.parse(orderId);
  const a = await requireParcelReader(requested, tx);
  if (!(await receivingInstalled(tx))) return null;
  const source = await loadCustodySource(tx, a, orderId);
  await authorizeParcelRead(tx, a, source);
  if (warehouseId) scope(a, uuid.parse(warehouseId));
  return { a, source };
}

export async function readReceivingInTransaction(
  tx: Prisma.TransactionClient,
  requested: OrderActor,
  orderId: string,
  warehouseId?: string,
) {
  const resolved = await receivingReadScope(tx, requested, orderId, warehouseId);
  if (!resolved) return { available: false };
  const { a, source } = resolved;
  let state = await sessionState(tx, a, orderId);
  const cases = await incidentsFor(tx, a, orderId);
  if (
    state?.session.completed &&
    ["pickup-offered", "transport"].includes(source.latest?.phase ?? "") &&
    source.latest?.id !== state.session.sourceEventId
  )
    state = null;
  // Financial details are deliberately absent. Driver reads only their own parcel responsibility/case status.
  const driver = !warehouseId;
  const visibleCases = cases.filter((c) =>
    driver
      ? state?.parcels.some(
          (p) =>
            p.parcelId === c.parcelId &&
            p.holderMembershipId === a.companyMembershipId,
        )
      : c.warehouseId === warehouseId,
  );
  const incidents = await Promise.all(
    visibleCases.map(async (c) => {
      const owner = await eligibleIncidentMember(
          tx,
          a,
          c.ownerMembershipId,
          c.warehouseId,
        ),
        fallback = await eligibleIncidentMember(
          tx,
          a,
          c.fallbackMembershipId,
          c.warehouseId,
        );
      return {
        ...incidentProjection(c),
        ownerName: owner?.name ?? "Recorded owner unavailable",
        fallbackName: fallback?.name ?? "Escalation recipient unavailable",
        needsReassignment: !owner || !fallback,
      };
    }),
  );
  return {
    available: true,
    orderId,
    orderNumber: source.order.orderNumber,
    version: state?.session.version ?? 0,
    sourceEventId: state?.session.sourceEventId ?? source.latest?.id,
    completed: state?.session.completed ?? false,
    canCancelParcelIds:
      (state?.session.linehaul ? [] : state?.parcels)
        ?.filter(
          (p) =>
            p.holderMembershipId === a.companyMembershipId && p.pendingOfferId,
        )
        .map((p) => p.parcelId) ?? [],
    canReofferParcelIds:
      (state?.session.linehaul ? [] : state?.parcels)
        ?.filter(
          (p) =>
            p.holderMembershipId === a.companyMembershipId && !p.pendingOfferId,
        )
        .map((p) => p.parcelId) ?? [],
    parcels: state?.session.linehaul ? state.parcels.filter(p=>driver?p.holderMembershipId===a.companyMembershipId:p.warehouseId===warehouseId||p.targetWarehouseId===warehouseId) : state?.parcels ?? [],
    incidents,
    capabilities: {
      report: a.permissionCodes?.includes("warehouse.incident.report"),
      review: a.permissionCodes?.includes("warehouse.incident.review"),
      followUp: a.permissionCodes?.includes("warehouse.incident.followUp"),
      receive: a.permissionCodes?.some(
        (p) =>
          p === "shipment.custody.intake" || p === "shipment.custody.receive",
      ),
    },
    partial:
      !!state &&
      state.parcels.some((p) => p.warehouseId) &&
      state.parcels.some((p) => p.holderMembershipId),
    dispatchBlocked:
      (!!state && !state.session.completed) ||
      cases.some((c) => c.dispatchHold),
  };
}


/** Transaction-only inspection reporting. Opening a case never transfers custody. */
export async function applyHandlingInspectionCases(tx:Prisma.TransactionClient,requested:OrderActor,reviewId:string,orderId:string,operationId:string){
 const a=await requireCustodyActor(requested,'warehouse.incident.report');
 const rows=await tx.$queryRaw<{findings:unknown;caseSetup:unknown;warehouseId:string}[]>`SELECT r.findings,r."caseSetup",stop."warehouseId" FROM "HandlingInspectionReview" r JOIN "HandlingInspection" i ON i.id=r."inspectionId" AND i."tenantId"=r."tenantId" AND i."companyId"=r."companyId" JOIN "HandlingPreparation" p ON p.id=i."preparationId" JOIN "LinehaulTripStop" stop ON stop.id=p."stopId" AND stop."tripId"=p."tripId" WHERE r.id=${uuid.parse(reviewId)}::uuid AND r."tenantId"=${a.tenantId}::uuid AND r."companyId"=${a.companyId}::uuid AND r."actorMembershipId"=${a.companyMembershipId}::uuid AND r."creationTransaction"=pg_current_xact_id()`;
 if(!rows[0]||!a.scopes?.some(s=>s.scopeType==='warehouse'&&s.scopeRefId===rows[0].warehouseId))throw orderError('Exact current inspection/reporting scope required',403);
 return applyRecordedInspectionFindings(tx,requested,reviewId,orderId,operationId,rows[0].warehouseId,rows[0].findings,rows[0].caseSetup);
}
/** Current-warehouse opening reports use the same incident/owner/evidence machinery. */
export async function applyHandlingOpeningCases(tx:Prisma.TransactionClient,requested:OrderActor,observationId:string,orderId:string,operationId:string){
 const a=await requireCustodyActor(requested,'warehouse.incident.report');
 const rows=await tx.$queryRaw<{openingId:string;warehouseId:string;caseSetup:unknown;findings:unknown}[]>`SELECT p.id AS "openingId",p."warehouseId",o."caseSetup",jsonb_build_array(jsonb_build_object('parcelId',o."parcelId",'orderId',o."orderId",'found',o.found,'damaged',o.damaged,'placement',o.placement,'notes',o.notes,'evidenceIds',o."evidenceIds")) AS findings FROM "PackedLoadOpeningObservation" o JOIN "PackedLoadOpening" p ON p.id=o."openingId" AND p."tenantId"=o."tenantId" AND p."companyId"=o."companyId" WHERE o.id=${uuid.parse(observationId)}::uuid AND o."orderId"=${orderId}::uuid AND o."tenantId"=${a.tenantId}::uuid AND o."companyId"=${a.companyId}::uuid AND o."actorMembershipId"=${a.companyMembershipId}::uuid AND o."creationTransaction"=pg_current_xact_id()`;
 if(rows.length!==1)throw orderError('Exact just-recorded opening observation required',403);
 return applyRecordedInspectionFindings(tx,requested,observationId,orderId,operationId,rows[0].warehouseId,rows[0].findings,rows[0].caseSetup,rows[0].openingId);
}
/** Shared case machinery; callers prove a just-recorded scoped inspection first. */
async function applyRecordedInspectionFindings(tx:Prisma.TransactionClient,requested:OrderActor,reviewId:string,orderId:string,operationId:string,warehouseId:string,rawFindings:unknown,caseSetup:unknown,sharedOpeningId?:string){
 const a=await requireCustodyActor(requested,'warehouse.incident.report');
 if(!a.scopes?.some(s=>s.scopeType==='warehouse'&&s.scopeRefId===warehouseId))throw orderError('Exact current inspection/reporting scope required',403);
 const schema=z.array(z.object({parcelId:uuid,orderId:uuid,found:z.boolean(),damaged:z.boolean(),placement:z.string(),notes:z.string(),evidenceIds:z.array(uuid).max(5)}).passthrough()).min(1).max(250);
 const findings=schema.parse(rawFindings).filter(p=>p.orderId===orderId&&(!p.found||p.damaged));if(!findings.length)return;
 const source=await loadCustodySource(tx,a,orderId);await authorizeParcelRead(tx,a,source);
 const current=await sessionState(tx,a,orderId);if(!current)throw orderError('Canonical receipt session required for inspection findings',409);
 const existingCases=(await incidentsFor(tx,a,orderId)).filter(c=>c.sessionId===current.session.id&&c.warehouseId===warehouseId),needsSetup=findings.some(f=>!existingCases.some(c=>c.parcelId===f.parcelId&&c.kind===(f.found?'damage':'shortage')&&c.status==='open'));
 const setup=needsSetup?z.object({ownerMembershipId:uuid,fallbackMembershipId:uuid,followUpAt:z.string().datetime(),reason:z.string().trim().min(10).max(500)}).parse(caseSetup):null;
 if(setup)await owners(tx,a,{...setup,warehouseId});
 const result:{parcelId:string;incidentId:string;kind:string}[]=[];
 for(const f of findings){
  const state=current.parcels.find(p=>p.parcelId===f.parcelId);if(!state||(state.warehouseId!==warehouseId&&state.targetWarehouseId!==warehouseId))throw orderError('Inspection finding is outside this warehouse context',409);
  const kind=f.found?'damage':'shortage',open=existingCases.find(c=>c.parcelId===f.parcelId&&c.kind===kind&&c.status==='open');
  const incidentId=open?.id??await openIncident(tx,a,current.session,{operationId,warehouseId,...setup!},f.parcelId,kind,f.notes.length>=10?f.notes:setup!.reason);

  let addedEvidence=0;
  if(f.evidenceIds.length){
   if(kind!=='damage')throw orderError('Seal evidence remains separate from parcel-damage evidence',400);
   for(const id of f.evidenceIds){
    const photo=(await tx.$queryRaw<{incidentId:string|null}[]>`SELECT "incidentId" FROM "WarehouseEvidence" WHERE id=${id}::uuid AND "tenantId"=${a.tenantId}::uuid AND "companyId"=${a.companyId}::uuid AND "orderId"=${orderId}::uuid AND "parcelId"=${f.parcelId}::uuid AND ("actorMembershipId"=${a.companyMembershipId}::uuid OR ${sharedOpeningId?Prisma.sql`EXISTS(SELECT 1 FROM "PackedLoadOpeningObservation" prior WHERE prior."openingId"=${sharedOpeningId}::uuid AND prior.id<>${reviewId}::uuid AND prior."tenantId"=${a.tenantId}::uuid AND prior."companyId"=${a.companyId}::uuid AND prior."orderId"=${orderId}::uuid AND prior."parcelId"=${f.parcelId}::uuid AND ${id}::uuid=ANY(prior."evidenceIds"))`:Prisma.sql`false`})`)[0];
    if(!photo||photo.incidentId&&photo.incidentId!==incidentId)throw orderError('Owned private evidence for this exact parcel/case required',403);
    if(!photo.incidentId){await tx.$executeRaw`UPDATE "WarehouseEvidence" SET "incidentId"=${incidentId}::uuid WHERE id=${id}::uuid AND "incidentId" IS NULL`;addedEvidence++;}
   }
   const count=Number((await tx.$queryRaw<{n:bigint}[]>`SELECT count(*) AS n FROM "WarehouseEvidence" WHERE "incidentId"=${incidentId}::uuid`)[0]?.n??0);if(count>30)throw orderError('Damage evidence limit reached',409);
  }
  if(open&&kind==='damage'){
   const previous=(await tx.$queryRaw<{notes:string|null}[]>`SELECT content->>'notes' AS notes FROM "WarehouseIncidentEvent" WHERE "incidentId"=${incidentId}::uuid AND kind='container-inspection' ORDER BY "createdAt" DESC,id DESC LIMIT 1`)[0]?.notes??open.description;
   if(addedEvidence||previous!==f.notes)await tx.$executeRaw`UPDATE "WarehouseIncident" SET revision=revision+1,"authorizedRevision"=NULL WHERE id=${incidentId}::uuid`;
  }
  await event(tx,incidentId,operationId,a,'container-inspection',{reviewId,parcelId:f.parcelId,placement:f.placement,notes:f.notes,evidenceIds:f.evidenceIds});result.push({parcelId:f.parcelId,incidentId,kind});
 }
 await tx.$executeRaw`INSERT INTO "WarehouseOperation"("operationId","tenantId","companyId","orderId","actorMembershipId","intentHash",intent,kind,result) VALUES(${operationId}::uuid,${a.tenantId}::uuid,${a.companyId}::uuid,${orderId}::uuid,${a.companyMembershipId}::uuid,${canonicalHash({reviewId,orderId,operationId})},${JSON.stringify({reviewId,orderId,operationId,warehouseId})}::jsonb,'container-inspection',${JSON.stringify({findings:result})}::jsonb)`;
 await tx.$executeRaw`UPDATE "WarehouseReceiptSession" SET version=version+1 WHERE id=${current.session.id}::uuid`;
 collectChange(tx, { kind: 'warehouse', operationId });
 return result;
}

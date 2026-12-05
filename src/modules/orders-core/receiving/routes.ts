import type { FastifyPluginAsync } from "fastify";
import multipart from "@fastify/multipart";
import { fastifyAuth } from "../../identity-access/transport/fastify-auth";
import { emitMutationInvalidation } from "../transport/shared";
import {
  readReceiving,
  receivingMutation,
  schemas,
  requireParcelReader,
} from "./service";
import {
  incidentQueue,
  incidentOwners,
  incidentDetail,
  remainderDestinations,
} from "./discovery";
import { uploadIncidentEvidence, readIncidentEvidence } from "./evidence";
import {
  requireCustodyReadActor,
  requireCustodyDriver,
  loadCustodySource,
} from "../domain/custody-access";
import { authorizeParcelRead } from "./service";
import prisma from "../../../config/prismaClient";
import { receivingInstalled } from "./guard";
import { uuid } from "./policy";
import {receivingError} from "./errors";
const routes: FastifyPluginAsync = async (fastify) => {
  await fastify.register(multipart, {
    limits: { files: 1, fields: 0, parts: 1, fileSize: 6 * 1024 * 1024 },
  });
  const error = receivingError;
  fastify.get(
    "/receiving-warehouses",
    { preHandler: fastifyAuth() },
    async (req, reply) => {
      reply.header("Cache-Control", "no-store");
      try {
        const a = await requireParcelReader(req.user!);
        const ids =
          a.scopes
            ?.filter((s) => s.scopeType === "warehouse")
            .map((s) => s.scopeRefId) ?? [];
        return await prisma.warehouse.findMany({
          where: { tenantId: a.tenantId!, id: { in: ids } },
          select: { id: true, name: true },
          take: 100,
          orderBy: { id: "asc" },
        });
      } catch (e) {
        return error(reply, e);
      }
    },
  );
  fastify.get<{ Querystring: { warehouseId: string; after?: string } }>(
    "/receiving-owners",
    { preHandler: fastifyAuth() },
    async (req, reply) => {
      reply.header("Cache-Control", "no-store");
      try {
        return await incidentOwners(
          req.user!,
          req.query.warehouseId,
          req.query.after,
        );
      } catch (e) {
        return error(reply, e);
      }
    },
  );
  fastify.get(
    "/receiving-incidents",
    { preHandler: fastifyAuth() },
    async (req, reply) => {
      reply.header("Cache-Control", "no-store");
      try {
        return await incidentQueue(req.user!, req.query);
      } catch (e) {
        return error(reply, e);
      }
    },
  );
  fastify.get<{ Params: { id: string }; Querystring: { after?: string } }>(
    "/:id/receiving-destinations",
    { preHandler: fastifyAuth() },
    async (req, reply) => {
      reply.header("Cache-Control", "no-store");
      try {
        return await remainderDestinations(
          req.user!,
          req.params.id,
          req.query.after,
        );
      } catch (e) {
        return error(reply, e);
      }
    },
  );
  fastify.get<{
    Params: { id: string };
    Querystring: { warehouseId?: string };
  }>(
    "/:id/parcel-receiving",
    { preHandler: fastifyAuth() },
    async (req, reply) => {
      reply.header("Cache-Control", "no-store");
      try {
        return await readReceiving(
          req.user!,
          req.params.id,
          req.query.warehouseId,
        );
      } catch (e) {
        return error(reply, e);
      }
    },
  );
  fastify.get<{
    Params: { id: string; incidentId: string };
    Querystring: { warehouseId: string };
  }>(
    "/:id/receiving-incidents/:incidentId",
    { preHandler: fastifyAuth() },
    async (req, reply) => {
      reply.header("Cache-Control", "no-store");
      try {
        return await incidentDetail(
          req.user!,
          req.params.id,
          req.query.warehouseId,
          req.params.incidentId,
        );
      } catch (e) {
        return error(reply, e);
      }
    },
  );
  fastify.get<{ Params: { id: string; operationId: string } }>(
    "/:id/parcel-receiving/receipts/:operationId",
    { preHandler: fastifyAuth() },
    async (req, reply) => {
      reply.header("Cache-Control", "no-store");
      try {
        uuid.parse(req.params.operationId);
        const a = await requireParcelReader(req.user!);
        if (!(await receivingInstalled(prisma)))
          return reply
            .code(503)
            .send({ error: "Parcel receiving migration required" });
        const source = await loadCustodySource(
          prisma,
          a,
          uuid.parse(req.params.id),
        );
        const rows = await prisma.$queryRaw<
          { result: unknown; kind: string; intent: { warehouseId?: string } }[]
        >`SELECT result,kind,intent FROM "WarehouseOperation" WHERE "operationId"=${req.params.operationId}::uuid AND "orderId"=${req.params.id}::uuid AND "tenantId"=${a.tenantId}::uuid AND "companyId"=${a.companyId}::uuid AND "actorMembershipId"=${a.companyMembershipId}::uuid`;
        const receipt = rows[0];
        if (receipt) {
          const permission =
            receipt.kind === "decision"
              ? "warehouse.incident.review"
              : receipt.kind === "followUp"
                ? "warehouse.incident.followUp"
                : ["report", "evidence"].includes(receipt.kind)
                  ? "warehouse.incident.report"
                  : null;
          if (permission && !a.permissionCodes?.includes(permission))
            return reply
              .code(403)
              .send({ error: "Original operation authority required" });
          if (
            ["check", "receive"].includes(receipt.kind) &&
            !a.permissionCodes?.some(
              (p) =>
                p === "shipment.custody.intake" ||
                p === "shipment.custody.receive",
            )
          )
            return reply
              .code(403)
              .send({ error: "Original receipt authority required" });
          if (
            !["cancel", "reoffer"].includes(receipt.kind) &&
            receipt.intent.warehouseId &&
            !a.scopes?.some(
              (s) =>
                s.scopeType === "warehouse" &&
                s.scopeRefId === receipt.intent.warehouseId,
            )
          )
            return reply
              .code(403)
              .send({ error: "Original warehouse scope required" });
        }
        if (receipt && ["cancel", "reoffer"].includes(receipt.kind)) {
          const history = await prisma.$queryRaw<
            { phase: string }[]
          >`SELECT c.phase FROM "WarehouseParcelEvent" e JOIN "WarehouseReceiptSession" s ON s.id=e."sessionId" JOIN "OrderCustodyAction" c ON c.id=s."sourceEventId" AND c."orderId"=s."orderId" WHERE e."operationId"=${req.params.operationId}::uuid AND s."tenantId"=${a.tenantId}::uuid AND s."companyId"=${a.companyId}::uuid LIMIT 1`;
          const linehaul = history[0]?.phase === "transport";
          await requireCustodyDriver(
            prisma,
            a,
            a.companyMembershipId!,
            linehaul ? "linehaul" : "local",
            linehaul
              ? "shipment.custody.transport-accept"
              : "shipment.custody.pickup-offer",
          );
        }
        return { result: rows[0]?.result ?? null };
      } catch (e) {
        return error(reply, e);
      }
    },
  );
  fastify.post<{ Params: { id: string; kind: keyof typeof schemas } }>(
    "/:id/parcel-receiving/:kind",
    { preHandler: fastifyAuth() },
    async (req, reply) => {
      try {
        if (!Object.prototype.hasOwnProperty.call(schemas, req.params.kind))
          return reply.code(404).send({ error: "Unknown receiving operation" });
        const result = await receivingMutation(
          req.user!,
          req.params.id,
          req.params.kind,
          req.body,
        );
        await emitMutationInvalidation("order_mutation");
        return result;
      } catch (e) {
        return error(reply, e);
      }
    },
  );
  fastify.post<{
    Params: { id: string; parcelId: string; operationId: string };
  }>(
    "/:id/receiving-evidence/:parcelId/:operationId",
    { preHandler: fastifyAuth({ permission: "warehouse.incident.report" }) },
    async (req, reply) => {
      try {
        const a = await requireCustodyReadActor(req.user!),
          source = await loadCustodySource(
            prisma,
            a,
            uuid.parse(req.params.id),
          );
        if (!(await receivingInstalled(prisma)))
          return reply
            .code(503)
            .send({ error: "Parcel receiving migration required" });
        await authorizeParcelRead(prisma, a, source);
        const file = await req.file();
        if (!file) return reply.code(400).send({ error: "Photo required" });
        return await uploadIncidentEvidence(
          req.user!,
          req.params.id,
          req.params.parcelId,
          req.params.operationId,
          await file.toBuffer(),
        );
      } catch (e) {
        return error(reply, e);
      }
    },
  );
  fastify.get<{ Params: { id: string; evidenceId: string } }>(
    "/:id/receiving-evidence/:evidenceId",
    { preHandler: fastifyAuth() },
    async (req, reply) => {
      reply.header("Cache-Control", "no-store");
      try {
        const bytes = await readIncidentEvidence(
          req.user!,
          req.params.id,
          req.params.evidenceId,
        );
        reply.header("X-Content-Type-Options", "nosniff");
        return reply.type("image/png").send(bytes);
      } catch (e) {
        return error(reply, e);
      }
    },
  );
};
export default routes;

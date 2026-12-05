import {driverTripHistory} from './driver-history';
import { resolveTripScan } from "./scan";
import multipart from "@fastify/multipart";
import { tripReporter } from "./reporting";
import {
  receivingMutation,
  eligibleIncidentMember,
} from "../orders-core/receiving/service";
import { uploadIncidentEvidence } from "../orders-core/receiving/evidence";
import type { FastifyPluginAsync, FastifyReply } from "fastify";
import { ZodError } from "zod";
import prisma from "../../config/prismaClient";
import { fastifyAuth } from "../identity-access/transport/fastify-auth";
import {
  sendError,
  emitMutationInvalidation,
} from "../orders-core/transport/shared";
import {
  linehaulAccess,
  discoverLinehaul,
  saveLinehaulVehicle,
  readTripReceipt,
  readVehicleReceipt,
} from "./discovery";
import {
  saveTripDraft,
  publishTrip,
  tripDetail,
  mutateTripProgress,
} from "./service";
import { mutateTripCargo } from "./custody";
import { mutateLinehaulAccess } from "./provisioning";

export function linehaulError(reply: FastifyReply, e: unknown) {
  if (e instanceof ZodError)
    return reply.code(400).send({
      error: "Invalid linehaul request. Review the selected route and limits.",
      requestId: reply.request.id,
    });
  const status = (e as { statusCode?: number })?.statusCode;
  if (status && status >= 400 && status < 500) return sendError(reply, e);
  if ((e as { code?: string })?.code === "P2002")
    return reply.code(409).send({
      error:
        "This trip, parcel journey, driver or vehicle is already reserved. Refresh the current work.",
      requestId: reply.request.id,
    });
  return reply.code(503).send({
    error:
      "Linehaul is unavailable. Preserve the original request and refresh its outcome before trying another action.",
    requestId: reply.request.id,
  });
}
const routes: FastifyPluginAsync = async (app) => {
  await app.register(multipart, {
    limits: { files: 1, fields: 0, parts: 1, fileSize: 6 * 1024 * 1024 },
  });
  const options = { preHandler: fastifyAuth() };
  app.post<{
    Params: {
      tripId: string;
      stopId: string;
      orderId: string;
      parcelId: string;
      operationId: string;
    };
  }>(
    "/trips/:tripId/stops/:stopId/orders/:orderId/parcels/:parcelId/evidence/:operationId",
    options,
    async (req, reply) => {
      try {
        const p = req.params,
          photo = await req.file();
        if (!photo)
          return reply.code(400).send({ error: "One evidence photo required" });
        return await uploadIncidentEvidence(
          req.user!,
          p.orderId,
          p.parcelId,
          p.operationId,
          await photo.toBuffer(),
          p,
        );
      } catch (e) {
        return linehaulError(reply, e);
      }
    },
  );
  app.post<{
    Params: {
      tripId: string;
      stopId: string;
      orderId: string;
      parcelId: string;
    };
  }>(
    "/trips/:tripId/stops/:stopId/orders/:orderId/parcels/:parcelId/report",
    options,
    async (req, reply) => {
      try {
        const p = req.params,
          result = await receivingMutation(
            req.user!,
            p.orderId,
            "report",
            req.body,
            p,
          );
        await emitMutationInvalidation("order_mutation");
        return result;
      } catch (e) {
        return linehaulError(reply, e);
      }
    },
  );
  app.get<{
    Params: {
      tripId: string;
      stopId: string;
      orderId: string;
      parcelId: string;
    };
    Querystring: { after?: string };
  }>(
    "/trips/:tripId/stops/:stopId/orders/:orderId/parcels/:parcelId/owners",
    options,
    async (req, reply) => {
      reply.header("Cache-Control", "no-store");
      try {
        const p = req.params;
        return await prisma.$transaction(async (tx) => {
          const a = await tripReporter(tx, req.user!, p.orderId, p),
            ids = await tx.companyMembership.findMany({
              where: {
                tenantId: a.tenantId!,
                companyId: a.companyId!,
                status: "active",
                ...(req.query.after ? { id: { gt: req.query.after } } : {}),
              },
              select: { id: true },
              orderBy: { id: "asc" },
              take: 26,
            }),
            items = [];
          for (const m of ids.slice(0, 25)) {
            const eligible = await eligibleIncidentMember(
              tx,
              a,
              m.id,
              a.scopes[0].scopeRefId,
            );
            if (eligible) items.push({ id: m.id, name: eligible.name });
          }
          return { items, nextCursor: ids.length > 25 ? ids[24].id : null };
        });
      } catch (e) {
        return linehaulError(reply, e);
      }
    },
  );
  app.get('/driver-trips',options,async(req,reply)=>{reply.header('Cache-Control','no-store');try{return await driverTripHistory(req.user!,req.query);}catch(e){return linehaulError(reply,e);}});
  app.get("/access", options, async (req, reply) => {
    reply.header("Cache-Control", "no-store");
    try {
      return await linehaulAccess(req.user!);
    } catch (e) {
      return linehaulError(reply, e);
    }
  });
  for (const kind of ["trips", "drivers", "vehicles", "parcels"] as const)
    app.get("/" + kind, options, async (req, reply) => {
      reply.header("Cache-Control", "no-store");
      try {
        return await discoverLinehaul(req.user!, kind, req.query);
      } catch (e) {
        return linehaulError(reply, e);
      }
    });
  app.post("/access-actions", options, async (req, reply) => {
    try {
      return await mutateLinehaulAccess(prisma, req.user!, req.body);
    } catch (e) {
      return linehaulError(reply, e);
    }
  });
  app.get<{ Params: { vehicleId: string; operationId: string } }>(
    "/vehicles/:vehicleId/receipts/:operationId",
    options,
    async (req, reply) => {
      reply.header("Cache-Control", "no-store");
      try {
        return await readVehicleReceipt(
          req.user!,
          req.params.vehicleId,
          req.params.operationId,
        );
      } catch (e) {
        return linehaulError(reply, e);
      }
    },
  );
  app.post("/vehicles", options, async (req, reply) => {
    try {
      return await saveLinehaulVehicle(req.user!, req.body);
    } catch (e) {
      return linehaulError(reply, e);
    }
  });
  app.get<{ Params: { tripId: string } }>(
    "/trips/:tripId/scan",
    options,
    async (req, reply) => {
      reply.header("Cache-Control", "no-store");
      try {
        return await resolveTripScan(req.user!, req.params.tripId, req.query);
      } catch (e) {
        return linehaulError(reply, e);
      }
    },
  );
  app.get<{ Params: { tripId: string } }>(
    "/trips/:tripId",
    options,
    async (req, reply) => {
      reply.header("Cache-Control", "no-store");
      try {
        return await tripDetail(req.user!, req.params.tripId);
      } catch (e) {
        return linehaulError(reply, e);
      }
    },
  );
  app.get<{ Params: { tripId: string; operationId: string } }>(
    "/trips/:tripId/receipts/:operationId",
    options,
    async (req, reply) => {
      reply.header("Cache-Control", "no-store");
      try {
        return await readTripReceipt(
          req.user!,
          req.params.tripId,
          req.params.operationId,
        );
      } catch (e) {
        return linehaulError(reply, e);
      }
    },
  );
  for (const action of [
    "create",
    "draft",
    "publish",
    "accept",
    "arrive",
    "depart",
    "complete",
    "withdraw",
    "issue",
  ] as const)
    app.post<{ Params: { tripId: string } }>(
      "/trips/:tripId/" + action,
      options,
      async (req, reply) => {
        try {
          const id = req.params.tripId,
            result =
              action === "create" || action === "draft"
                ? await saveTripDraft(
                    req.user!,
                    id,
                    req.body,
                    action === "create",
                  )
                : action === "publish"
                  ? await publishTrip(req.user!, id, req.body)
                  : await mutateTripProgress(req.user!, id, action, req.body);
          await emitMutationInvalidation("order_mutation");
          return result;
        } catch (e) {
          return linehaulError(reply, e);
        }
      },
    );
  for (const action of [
    "offer-load",
    "accept-load",
    "offer-unload",
    "cancel",
  ] as const)
    app.post<{ Params: { tripId: string; stopId: string; orderId: string } }>(
      "/trips/:tripId/stops/:stopId/orders/:orderId/" + action,
      options,
      async (req, reply) => {
        try {
          const p = req.params,
            result = await mutateTripCargo(
              req.user!,
              p.tripId,
              p.stopId,
              p.orderId,
              action,
              req.body,
            );
          await emitMutationInvalidation("order_mutation");
          return result;
        } catch (e) {
          return linehaulError(reply, e);
        }
      },
    );
};
export default routes;

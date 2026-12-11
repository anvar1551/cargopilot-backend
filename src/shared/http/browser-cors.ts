import cors from "@fastify/cors";
import type { FastifyInstance } from "fastify";

export function permitsBrowserOrigin(origins: ReadonlySet<string>, origin?: string): boolean {
  // Native and server-side requests can omit Origin; their normal auth still applies.
  return origin === undefined || (origin !== "null" && origin !== "*" && origins.has(origin));
}

export async function registerBrowserCors(app: FastifyInstance, origins: readonly string[], maxAge: number) {
  const allowed = new Set(origins);
  app.addHook("onRequest", async (request, reply) => {
    if (!permitsBrowserOrigin(allowed, request.headers.origin)) {
      return reply.header("Vary", "Origin").header("Cache-Control", "no-store")
        .code(403).send({ error: "Origin rejected" });
    }
  });

  await app.register(cors, {
    origin: (origin, callback) => callback(null, origin !== undefined && permitsBrowserOrigin(allowed, origin)),
    credentials: true,
    methods: ["GET", "POST", "PUT", "PATCH", "DELETE", "OPTIONS"],
    allowedHeaders: [
      "Authorization", "Content-Type", "Accept", "Origin", "X-Requested-With",
      "Last-Event-ID", "Cache-Control", "Pragma",
    ],
    maxAge,
    strictPreflight: true,
  });
}

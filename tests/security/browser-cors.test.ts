import Fastify from "fastify";
import { loadAppEnv } from "../../src/config/env";
import { permitsBrowserOrigin, registerBrowserCors } from "../../src/shared/http/browser-cors";

const approved = "https://dashboard.example.invalid";
const foreign = "https://dashboard.example.invalid.other.test";

describe("browser origin admission", () => {
  it.each([undefined, approved])("allows the configured origin or an originless request (%s)", (origin) => {
    expect(permitsBrowserOrigin(new Set([approved]), origin)).toBe(true);
  });

  it.each([foreign, "null", "*"])("denies unapproved and opaque origins (%s)", (origin) => {
    expect(permitsBrowserOrigin(new Set([approved, "null", "*"]), origin)).toBe(false);
  });

  it.each([{}, { CORS_ORIGINS: approved }])("gates the actual HTTP request and preflight (%j)", async (env) => {
    const config = loadAppEnv({ NODE_ENV: "production", ...env });
    const app = Fastify();
    const handler = jest.fn(async () => ({ accepted: true }));
    try {
      await registerBrowserCors(app, config.allowedOrigins, config.CORS_MAX_AGE_SECONDS);
      app.post("/api/write", handler);
      const preflight = (origin: string) => app.inject({ method: "OPTIONS", url: "/api/write",
        headers: { origin, "access-control-request-method": "POST" } });
      for (const origin of env.CORS_ORIGINS ? [foreign, "null"] : [foreign, approved, "null"]) {
        for (const response of [await preflight(origin), await app.inject({
          method: "POST", url: "/api/write", headers: { origin, cookie: "fixture=1" },
        })]) {
          expect(response.statusCode).toBe(403);
          expect(response.headers["access-control-allow-origin"]).toBeUndefined();
          expect(response.headers["access-control-allow-credentials"]).toBeUndefined();
        }
      }
      expect(handler).not.toHaveBeenCalled();
      expect((await app.inject({ method: "POST", url: "/api/write" })).statusCode).toBe(200);
      if (env.CORS_ORIGINS) {
        const response = await preflight(approved);
        expect(response.statusCode).toBe(204);
        expect(response.headers["access-control-allow-origin"]).toBe(approved);
        expect(response.headers["access-control-allow-credentials"]).toBe("true");
        expect(response.headers.vary).toContain("Origin");
      }
    } finally { await app.close(); }
  });
});

import "dotenv/config";
import { readFileSync, writeFileSync, lstatSync } from "fs";
import { isAbsolute } from "path";
import { PrismaClient } from "@prisma/client";
import { PrismaPg } from "@prisma/adapter-pg";
import {
  normalizeLocationDelegationIntent,
  authorizeLocationDelegation,
} from "../modules/live-map-core/manager-provisioning";
/** Explicit owner tool. Review is read-only; apply requires the separately signed original permit. */
async function main() {
  const [command, ...args] = process.argv.slice(2),
    v: Record<string, string> = {};
  if (!["review", "apply"].includes(command))
    throw Error("Review or apply required");
  for (let i = 0; i < args.length; i += 2) {
    if (
      ![
        "--intent",
        "--out",
        "--permit",
        "--signature",
        "--expect-database",
        "--expect-port",
      ].includes(args[i]) ||
      !args[i + 1]
    )
      throw Error("Explicit file and target arguments required");
    v[args[i].slice(2)] = args[i + 1];
  }
  const read = (file: string) => {
    if (
      !file ||
      !isAbsolute(file) ||
      !lstatSync(file).isFile() ||
      lstatSync(file).isSymbolicLink() ||
      lstatSync(file).size > 64000
    )
      throw Error("Bounded absolute original file required");
    return JSON.parse(readFileSync(file, "utf8"));
  };
  const normalized = normalizeLocationDelegationIntent(read(v.intent)),
    u = new URL(process.env.DIRECT_URL ?? "");
  if (
    !["127.0.0.1", "localhost"].includes(u.hostname) ||
    u.pathname.slice(1) !== v["expect-database"] ||
    u.port !== v["expect-port"] ||
    !v.out ||
    !isAbsolute(v.out)
  )
    throw Error("Exact isolated local target and private output path required");
  const db = new PrismaClient({
    adapter: new PrismaPg({ connectionString: u.toString(), max: 2 }),
  });
  try {
    let result: unknown;
    if (command === "review")
      result = await db.$transaction(async (tx) => {
        await tx.$executeRawUnsafe("SET TRANSACTION READ ONLY");
        const i = normalized.intent,
          m = await tx.companyMembership.findFirst({
            where: {
              id: i.membershipId,
              tenantId: i.tenantId,
              companyId: i.companyId,
              userId: i.userId,
              tenantMembershipId: i.tenantMembershipId,
              status: "active",
            },
            select: { authorizationVersion: true },
          });
        if (
          m?.authorizationVersion !== i.expectedBaseAuthorizationVersion ||
          (i.enabled && (await tx.companyMembership.count({
            where: { tenantId: i.tenantId, companyId:i.companyId, status:"active", driverEligibility:{enabled:true}, id: { in: i.driverMembershipIds } },
          })) !== i.driverMembershipIds.length)
        )
          throw Error("Reviewed identity, scope or authority changed");
        const prior = await tx.$queryRaw<
          { id: string }[]
        >`SELECT id FROM "LocationDelegationCeiling" WHERE "tenantId"=${i.tenantId}::uuid AND "companyId"=${i.companyId}::uuid AND "membershipId"=${i.membershipId}::uuid ORDER BY revision DESC LIMIT 1`;
        if ((prior[0]?.id ?? null) !== i.expectedCeilingId)
          throw Error("Prior location authority changed");
        return {
          ...normalized,
          target: {
            host: u.hostname,
            port: u.port,
            database: u.pathname.slice(1),
          },
          checkedAt: new Date().toISOString(),
        };
      });
    else
      result = await authorizeLocationDelegation(db, {
        intent: normalized.intent,
        permit: read(v.permit),
        signature: readFileSync(v.signature, "utf8").trim(),
      });
    writeFileSync(v.out, JSON.stringify(result, null, 2), {
      flag: "wx",
      mode: 0o600,
    });
    console.log(
      command === "review"
        ? "Read-only normalized review saved. Nothing signed or applied."
        : "Original owner authorization receipt saved. No employee supplements accepted.",
    );
  } finally {
    await db.$disconnect();
  }
}
main().catch(() => {
  console.error(
    "Location owner operation not confirmed. Preserve original files for reconciliation; no secrets displayed.",
  );
  process.exitCode = 1;
});

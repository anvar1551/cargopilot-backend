import "dotenv/config";
import prisma from "../config/prismaClient";
import { seedSystemPermissions } from "../modules/identity-access/application/iam.service";
const LINEHAUL_PERMISSION_KEYS = [
  "linehaul.trip.view",
  "linehaul.trip.plan",
  "linehaul.trip.publish",
  "linehaul.trip.progress",
  "linehaul.vehicle.manage",
];

/** Explicit local catalog maintenance only. This never calls role/grant provisioning. */
async function main() {
  const args = process.argv.slice(2);
  if (
    args.length !== 4 ||
    args[0] !== "--expect-database" ||
    args[2] !== "--expect-port"
  )
    throw Error("Explicit expected local database and port required");
  const url = new URL(process.env.DATABASE_URL ?? "");
  if (
    !["127.0.0.1", "localhost"].includes(url.hostname) ||
    url.pathname.slice(1) !== args[1] ||
    url.port !== args[3]
  )
    throw Error("Catalog target mismatch");
  await seedSystemPermissions(LINEHAUL_PERMISSION_KEYS);
  console.log(
    "Registered only the five linehaul capability definitions; no roles or grants changed.",
  );
}
void main()
  .catch(() => {
    console.error(
      "Linehaul catalog maintenance failed; no credential details displayed.",
    );
    process.exitCode = 1;
  })
  .finally(() => prisma.$disconnect());
